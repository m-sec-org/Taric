import { createHash } from "node:crypto";
import type { JsonValue } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";

export function assertJsonValue(value: unknown): asserts value is JsonValue {
  validate(value, new Set<object>());
}
function validate(value: unknown, ancestors: Set<object>): void {
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object" || value === null) throw new DomainError("invalid_input", "输入必须是有限 JSON 值");
  const array = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (!array && prototype !== Object.prototype && prototype !== null) throw new DomainError("invalid_input", "JSON 对象必须是普通对象");
  if (ancestors.has(value)) throw new DomainError("invalid_input", "JSON 值不能包含循环引用");
  ancestors.add(value);
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) throw new DomainError("invalid_input", "JSON 数组不能包含空槽或额外属性");
  let index = 0;
  for (const key of keys) {
    if (array && key === "length") continue;
    if (array && key !== String(index++)) throw new DomainError("invalid_input", "JSON 数组不能包含空槽或额外属性");
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !descriptor?.enumerable || !("value" in descriptor)) throw new DomainError("invalid_input", "JSON 属性必须是可枚举的字符串数据属性");
    validate(descriptor.value, ancestors);
  }
  ancestors.delete(value);
}
function serialize(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let index = 0; index < value.length; index += 1) items.push(serialize(value[index]!));
    return `[${items.join(",")}]`;
  }
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${serialize(value[key]!)}`).join(",")}}`;
}
export function canonicalJson(value: JsonValue): string {
  assertJsonValue(value);
  return serialize(value);
}
export function digest(value: JsonValue): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

export function providerRequestDigest(modelDigest: string, messages: JsonValue[], maxOutputTokens: number): string {
  return digest({ modelDigest, transcript: messages, options: { reasoning: "high", maxTokens: maxOutputTokens } });
}
