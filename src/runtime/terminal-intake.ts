import { assertDeliveryEnvelope, type DeliveryEnvelope, type Spool, type SpoolReceipt } from "./spool.js";
import type { AdmissionGate, DispatchPermit } from "./admission-gate.js";
import type { StopCoordinator } from "./stop-coordinator.js";
import type { JsonObject } from "../types/json.js";
import { assertJsonValue } from "../types/delivery.js";

export type ToolCall = { name: string; arguments: unknown };
export type TerminalDeliver = (envelope: DeliveryEnvelope) => Promise<JsonObject>;
export type TerminalGap = { runId: string; envelopeId: string; payloadHash: string; error: unknown };

export type TerminalIntakeOptions = {
  gate: AdmissionGate;
  spool: Pick<Spool, "put">;
  stop: Pick<StopCoordinator, "request">;
  deliver: TerminalDeliver;
  /** 可选的既有发送许可；提供后交付必须经过同一发送屏障。 */
  permit?: DispatchPermit;
  /** 诊断写入是独立 gap，不能改变停止顺序；回调不得阻塞 accept。 */
  onGap?: (gap: TerminalGap) => void | Promise<void>;
};

function isJsonValue(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object" || ancestors.has(value)) return false;
  if (Array.isArray(value)) {
    ancestors.add(value);
    const keys = Reflect.ownKeys(value);
    const valid = keys.length === value.length + 1 && keys.every((key) => key === "length" || (typeof key === "string" && /^\d+$/.test(key) && Number(key) < value.length && key === String(Number(key)))) && value.every((item) => isJsonValue(item, ancestors));
    ancestors.delete(value);
    return valid;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  ancestors.add(value);
  const keys = Reflect.ownKeys(value);
  const valid = keys.every((key) => {
    if (typeof key !== "string") return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return Boolean(descriptor?.enumerable && descriptor && "value" in descriptor && isJsonValue(descriptor.value, ancestors));
  });
  ancestors.delete(value);
  return valid;
}

function validateCall(call: unknown): asserts call is ToolCall {
  if (!call || typeof call !== "object" || Array.isArray(call)) throw new Error("工具调用必须是普通对象");
  const object = call as Record<string, unknown>;
  const keys = Reflect.ownKeys(object);
  if (!("name" in object)) throw new Error("工具调用缺少 name");
  if (!("arguments" in object)) throw new Error("工具调用缺少 arguments");
  if (keys.length !== 2 || keys.some((key) => typeof key !== "string" || (key !== "name" && key !== "arguments"))) throw new Error("工具调用含未知字段");
  if (typeof object.name !== "string" || object.name.length === 0) throw new Error("工具名必须是非空字符串");
  if (!object.arguments || typeof object.arguments !== "object" || Array.isArray(object.arguments) || !isJsonValue(object.arguments)) throw new Error("工具 arguments 必须是严格 JSON 对象");
  try { assertJsonValue(object.arguments, "工具 arguments"); } catch { throw new Error("工具 arguments 必须是严格 JSON 对象"); }
  const allowed = new Set(["bash", "record_assignment_progress", "submit_assignment_final"]);
  if (!allowed.has(object.name)) throw new Error("工具名不在允许集合");
  const args = object.arguments as Record<string, unknown>;
  if (Object.keys(args).length === 0) throw new Error(`${object.name} arguments 不能为空`);
}

export function validateFinalBatch(calls: readonly ToolCall[]): "normal" | "final" {
  if (!Array.isArray(calls)) throw new Error("工具批次必须是数组");
  const rawHasFinal = calls.some((call) => !!call && typeof call === "object" && !Array.isArray(call) && (call as Record<string, unknown>).name === "submit_assignment_final");
  if (rawHasFinal && calls.length !== 1) throw new Error("最终提交必须独占工具批次");
  calls.forEach(validateCall);
  const finalCount = calls.filter((call) => call.name === "submit_assignment_final").length;
  if (finalCount === 0) return "normal";
  if (finalCount !== 1 || calls.length !== 1) throw new Error("最终提交必须独占工具批次");
  return "final";
}

const AUTHORITY_UNAVAILABLE_CODES = new Set(["authority_unavailable", "manager_disconnect", "connection_refused", "request_timeout"]);

/** 只将明确的断连/超时映射为待提交，业务拒绝保持原错误。 */
export function isAuthorityUnavailable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; source?: unknown; name?: unknown; message?: unknown };
  if (candidate.source === "authority_transport" && typeof candidate.code === "string" && AUTHORITY_UNAVAILABLE_CODES.has(candidate.code)) return true;
  if ((candidate.name === "TimeoutError" || candidate.name === "ConnectTimeoutError") && candidate.source === "authority_transport") return true;
  if (typeof candidate.message === "string" && /(?:authority|manager|transport|连接|传输).*(?:timeout|timed out|超时|断连|不可用)|(?:timeout|timed out|超时|断连|不可用).*(?:authority|manager|transport|连接|传输)/i.test(candidate.message)) return true;
  return false;
}

function reportGap(options: TerminalIntakeOptions, envelope: DeliveryEnvelope, error: unknown): void {
  if (!options.onGap) return;
  try {
    void Promise.resolve(options.onGap({ runId: envelope.runId, envelopeId: envelope.id, payloadHash: envelope.payloadHash, error })).catch(() => undefined);
  } catch {
    // 诊断记录失败不能覆盖原始 spool 错误，也不能阻塞停止协调。
  }
}

export function createTerminalIntake(options: TerminalIntakeOptions): { accept(envelope: DeliveryEnvelope): Promise<JsonObject> } {
  if (!options?.gate || !options?.spool || !options?.stop || typeof options.deliver !== "function") throw new Error("Terminal Intake 依赖不完整");

  return {
    async accept(envelope) {
      assertDeliveryEnvelope(envelope);
      if (envelope.body.submissionKind !== "final") throw new Error("Terminal Intake 只接受 final 报告");

      // close 与 request 在同一同步调用点完成，后续 I/O 不得延迟 hard stop。
      const closure = options.gate.close(envelope.runId, envelope.payloadHash);
      options.stop.request(envelope.runId, closure);

      const spoolPromise = Promise.resolve().then(() => options.spool.put(envelope));
      const deliverPromise = options.permit
        ? options.gate.dispatch(options.permit, () => options.deliver(envelope)).then((result) => result.status === "receipt" ? result.receipt as JsonObject : Promise.reject(result.error ?? new Error("交付结果未知")))
        : Promise.resolve().then(() => options.deliver(envelope));
      const [spoolResult, deliverResult] = await Promise.allSettled([spoolPromise, deliverPromise]);

      if (spoolResult.status === "rejected") {
        reportGap(options, envelope, spoolResult.reason);
        throw spoolResult.reason;
      }
      const local = spoolResult.value as SpoolReceipt;
      if (!local || local.id !== envelope.id || local.payloadHash !== envelope.payloadHash || local.state !== "pending_commit") {
        const error = new Error("spool 回执必须是匹配 envelope 的 pending_commit");
        reportGap(options, envelope, error);
        throw error;
      }
      if (deliverResult.status === "fulfilled") return deliverResult.value;
      if (!isAuthorityUnavailable(deliverResult.reason)) throw deliverResult.reason;
      return { status: "PENDING_COMMIT", receiptId: local.id, runStatus: "stopping" };
    },
  };
}
