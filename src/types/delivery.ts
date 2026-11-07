import { createHash } from "node:crypto";
import type { JsonObject, JsonValue } from "./json.js";

export type DeliveryEnvelope = {
  id: string;
  runId: string;
  payloadHash: string;
  body: JsonObject;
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
  if (typeof candidate.createdAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(candidate.createdAt) || Number.isNaN(Date.parse(candidate.createdAt))) throw new SpoolError("invalid_input", "createdAt 必须是规范 UTC 时间");
  if (!candidate.body || typeof candidate.body !== "object" || Array.isArray(candidate.body)) throw new SpoolError("invalid_input", "body 必须是 JSON 对象");
  assertJsonValue(candidate.body, "body");
  if (digest(candidate.body as JsonObject) !== candidate.payloadHash) throw new SpoolError("payload_hash_mismatch", "payloadHash 与明文正文不一致");
}

export function assertJsonObject(value: unknown, name = "对象"): asserts value is JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SpoolError("invalid_input", `${name} 必须是 JSON 对象`);
  assertJsonValue(value, name);
}
