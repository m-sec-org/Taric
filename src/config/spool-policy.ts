import { SpoolError } from "../types/delivery.js";

export type SpoolPolicy = {
  maxBytes: number;
  maxEnvelopeBytes: number;
  terminalReserveBytes: number;
  retentionMs: number;
};

export const DEFAULT_SPOOL_POLICY: SpoolPolicy = {
  maxBytes: 256 * 1024 * 1024,
  maxEnvelopeBytes: 8 * 1024 * 1024,
  terminalReserveBytes: 32 * 1024 * 1024,
  retentionMs: 7 * 24 * 60 * 60 * 1000,
};

export function assertSpoolPolicy(value: unknown): asserts value is SpoolPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SpoolError("invalid_policy", "spool policy 必须是对象");
  const candidate = value as Record<string, unknown>;
  const keys = ["maxBytes", "maxEnvelopeBytes", "terminalReserveBytes", "retentionMs"];
  if (Object.keys(candidate).length !== keys.length || keys.some((key) => typeof candidate[key] !== "number")) throw new SpoolError("invalid_policy", "spool policy 字段必须严格完整");
  for (const key of keys) if (!Number.isSafeInteger(candidate[key]) || (candidate[key] as number) < 0) throw new SpoolError("invalid_policy", `${key} 必须是非负安全整数`);
  if (candidate.maxBytes === 0 || candidate.maxEnvelopeBytes === 0 || candidate.retentionMs === 0) throw new SpoolError("invalid_policy", "maxBytes、maxEnvelopeBytes、retentionMs 必须大于零");
  const maxBytes = candidate.maxBytes as number;
  const maxEnvelopeBytes = candidate.maxEnvelopeBytes as number;
  const terminalReserveBytes = candidate.terminalReserveBytes as number;
  if (maxEnvelopeBytes > maxBytes || terminalReserveBytes >= maxBytes) throw new SpoolError("invalid_policy", "spool 配额与终态预留不相容");
}
