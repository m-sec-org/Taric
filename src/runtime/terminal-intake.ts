import { assertDeliveryEnvelope, type DeliveryEnvelope, type Spool, type SpoolReceipt } from "./spool.js";
import type { AdmissionGate } from "./admission-gate.js";
import type { StopCoordinator } from "./stop-coordinator.js";
import type { JsonObject } from "../types/json.js";

export type ToolCall = { name: string; arguments: unknown };
export type TerminalDeliver = (envelope: DeliveryEnvelope) => Promise<JsonObject>;
export type TerminalGap = { runId: string; envelopeId: string; payloadHash: string; error: unknown };

export type TerminalIntakeOptions = {
  gate: AdmissionGate;
  spool: Pick<Spool, "put">;
  stop: Pick<StopCoordinator, "request">;
  deliver: TerminalDeliver;
  /** 诊断写入是独立 gap，不能改变停止顺序；回调不得阻塞 accept。 */
  onGap?: (gap: TerminalGap) => void | Promise<void>;
};

export function validateFinalBatch(calls: readonly ToolCall[]): "normal" | "final" {
  const finalCount = calls.filter((call) => call && call.name === "submit_assignment_final").length;
  if (finalCount === 0) return "normal";
  if (finalCount !== 1 || calls.length !== 1) throw new Error("最终提交必须独占工具批次");
  return "final";
}

const AUTHORITY_UNAVAILABLE_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "EPIPE", "ENOTCONN", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT",
  "timeout", "timed_out", "connect_timeout", "authority_unavailable", "transport_unavailable",
]);

/** 只将明确的断连/超时映射为待提交，业务拒绝保持原错误。 */
export function isAuthorityUnavailable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; name?: unknown; message?: unknown };
  if (typeof candidate.code === "string" && AUTHORITY_UNAVAILABLE_CODES.has(candidate.code)) return true;
  if (candidate.name === "TimeoutError" || candidate.name === "ConnectTimeoutError") return true;
  if (typeof candidate.message === "string" && /(?:authority|manager|连接|传输).*(?:timeout|timed out|超时|断连|不可用)|(?:timeout|timed out|超时|断连|不可用).*(?:authority|manager|连接|传输)/i.test(candidate.message)) return true;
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
      const deliverPromise = Promise.resolve().then(() => options.deliver(envelope));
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
