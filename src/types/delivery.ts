import { createHash } from "node:crypto";
import type { EbReportContent } from "@taric/schemas";
import type { JsonObject, JsonValue } from "./json.js";

export type DeliveryEnvelope = {
  id: string;
  runId: string;
  payloadHash: string;
  body: EbReportContent;
  supervisorIncarnation: string;
  createdAt: string;
};

export type SpoolReceipt = { id: string; payloadHash: string; state: "pending_commit" };

export class SpoolError extends Error {
  readonly name = "SpoolError";
  constructor(readonly code: string, message: string, readonly details: JsonObject = {}) {
    super(message);
  }
}

const envelopeKeys = ["id", "runId", "payloadHash", "body", "supervisorIncarnation", "createdAt"] as const;
const hashPattern = /^sha256:[0-9a-f]{64}$/;

export function assertJsonValue(value: unknown, path = "值", ancestors = new Set<object>()): asserts value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object" || value === null) throw new SpoolError("invalid_input", `${path} 不是严格 JSON 值`);
  if (ancestors.has(value)) throw new SpoolError("invalid_input", `${path} 不能包含循环引用`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null && !Array.isArray(value)) throw new SpoolError("invalid_input", `${path} 必须是普通对象`);
  ancestors.add(value);
  const keys = Reflect.ownKeys(value);
  if (Array.isArray(value)) {
    if (keys.length !== value.length + 1 || keys.some((key) => key !== "length" && key !== String(Number(key)))) throw new SpoolError("invalid_input", `${path} 数组含空槽或额外属性`);
    for (let i = 0; i < value.length; i += 1) assertJsonValue(value[i], `${path}[${i}]`, ancestors);
  } else {
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !descriptor?.enumerable || !("value" in descriptor)) throw new SpoolError("invalid_input", `${path} 含不可序列化属性`);
      assertJsonValue(descriptor.value, `${path}.${key}`, ancestors);
    }
  }
  ancestors.delete(value);
}

function serialize(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => serialize(item)).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${serialize(value[key]!)}`).join(",")}}`;
}

export function canonicalJson(value: JsonValue): string {
  assertJsonValue(value);
  return serialize(value);
}

export function digest(value: JsonValue): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")}`;
}

export function assertDeliveryEnvelope(value: unknown): asserts value is DeliveryEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SpoolError("invalid_input", "收件 envelope 必须是对象");
  const candidate = value as Record<string, unknown>;
  const ownKeys = Reflect.ownKeys(candidate);
  if (ownKeys.length !== envelopeKeys.length || ownKeys.some((key) => typeof key !== "string" || !envelopeKeys.includes(key as (typeof envelopeKeys)[number])) || envelopeKeys.some((key) => !Object.prototype.hasOwnProperty.call(candidate, key))) throw new SpoolError("invalid_input", "收件 envelope 字段必须严格为六项");
  for (const key of ["id", "runId", "supervisorIncarnation"] as const) if (typeof candidate[key] !== "string" || candidate[key].length === 0) throw new SpoolError("invalid_input", `${key} 必须是非空字符串`);
  if (typeof candidate.payloadHash !== "string" || !hashPattern.test(candidate.payloadHash)) throw new SpoolError("invalid_input", "payloadHash 必须是 sha256 摘要");
  if (!isStrictUtc(candidate.createdAt)) throw new SpoolError("invalid_input", "createdAt 必须是规范 UTC 时间");
  assertEbReportContent(candidate.body);
  if (digest(candidate.body) !== candidate.payloadHash) throw new SpoolError("payload_hash_mismatch", "payloadHash 与明文正文不一致");
}

const uuidV7Pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256Pattern = /^sha256:[0-9a-f]{64}$/;
const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;

function isStrictUtc(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString() === value || (value.endsWith("Z") && value.endsWith("Z") && parsed.toISOString().replace(".000Z", "Z") === value);
}

function exactObject(value: unknown, keys: readonly string[], name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SpoolError("invalid_input", `${name} 必须是对象`);
  const object = value as Record<string, unknown>;
  if (Reflect.ownKeys(object).length !== keys.length || Object.keys(object).some((key) => !keys.includes(key)) || keys.some((key) => !Object.prototype.hasOwnProperty.call(object, key))) throw new SpoolError("invalid_input", `${name} 含未知或缺失字段`);
  return object;
}

function nonEmpty(value: unknown, name: string): asserts value is string { if (typeof value !== "string" || value.length === 0) throw new SpoolError("invalid_input", `${name} 必须是非空字符串`); }
function safeInteger(value: unknown, name: string): asserts value is number { if (!Number.isSafeInteger(value) || (value as number) < 0) throw new SpoolError("invalid_input", `${name} 必须是非负安全整数`); }

export function assertEbReportContent(value: unknown): asserts value is EbReportContent {
  const body = exactObject(value, ["engagementId", "requestId", "expectedRevision", "assignmentId", "fence", "reportId", "submissionKind", "reportBytesBase64", "checklistResults", "evidenceRefs", "historyWatermark"], "body");
  for (const key of ["engagementId", "assignmentId", "reportId"]) if (typeof body[key] !== "string" || !uuidV7Pattern.test(body[key])) throw new SpoolError("invalid_input", `${key} 必须是 UUIDv7`);
  nonEmpty(body.requestId, "requestId"); safeInteger(body.expectedRevision, "expectedRevision");
  const fence = exactObject(body.fence, ["workItemId", "runId", "attemptId", "generation", "owner", "managerEpoch"], "fence");
  for (const key of ["workItemId", "runId", "attemptId"]) if (typeof fence[key] !== "string" || !uuidV7Pattern.test(fence[key])) throw new SpoolError("invalid_input", `fence.${key} 必须是 UUIDv7`);
  safeInteger(fence.generation, "fence.generation"); nonEmpty(fence.owner, "fence.owner"); safeInteger(fence.managerEpoch, "fence.managerEpoch");
  if (body.submissionKind !== "incremental" && body.submissionKind !== "final") throw new SpoolError("invalid_input", "submissionKind 无效");
  if (typeof body.reportBytesBase64 !== "string" || !base64Pattern.test(body.reportBytesBase64)) throw new SpoolError("invalid_input", "reportBytesBase64 必须是规范 base64");
  if (!Array.isArray(body.checklistResults)) throw new SpoolError("invalid_input", "checklistResults 必须是数组");
  for (const [index, item] of body.checklistResults.entries()) {
    const checklist = exactObject(item, ["itemId", "conclusion", "evidenceRefs"], `checklistResults[${index}]`); nonEmpty(checklist.itemId, "itemId"); nonEmpty(checklist.conclusion, "conclusion");
    if (!Array.isArray(checklist.evidenceRefs) || new Set(checklist.evidenceRefs).size !== checklist.evidenceRefs.length || checklist.evidenceRefs.some((ref) => typeof ref !== "string" || !ref)) throw new SpoolError("invalid_input", "checklist evidenceRefs 无效");
  }
  if (!Array.isArray(body.evidenceRefs)) throw new SpoolError("invalid_input", "evidenceRefs 必须是数组");
  for (const [index, item] of body.evidenceRefs.entries()) { const evidence = exactObject(item, ["ref", "hash"], `evidenceRefs[${index}]`); nonEmpty(evidence.ref, "evidence.ref"); if (evidence.hash !== null && (typeof evidence.hash !== "string" || !sha256Pattern.test(evidence.hash))) throw new SpoolError("invalid_input", "evidence.hash 无效"); }
  const watermark = exactObject(body.historyWatermark, ["sessionId", "branchId", "throughSequence"], "historyWatermark"); nonEmpty(watermark.sessionId, "historyWatermark.sessionId"); if (watermark.branchId !== "main") throw new SpoolError("invalid_input", "historyWatermark.branchId 必须为 main"); safeInteger(watermark.throughSequence, "historyWatermark.throughSequence");
}

export function assertJsonObject(value: unknown, name = "对象"): asserts value is JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SpoolError("invalid_input", `${name} 必须是 JSON 对象`);
  assertJsonValue(value, name);
}
