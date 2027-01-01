import { resolve } from "node:path";
import { ContractValidationError } from "./validation.js";

/**
 * 租户 id -> 目录段：只保留 [A-Za-z0-9_.-]，其余 UTF-16 码元按 %xx 百分号编码（字面 % 也被编码，因此映射单射）。
 * "." 与 ".." 不会被原样保留，<contentRoot>/<tenant>/ 不可能逃逸或折叠。EZ-Buddy 的 resolveTenantSessionRoot 使用同一个函数。
 */
export function safeTenantSegment(tenantId: string): string {
  if (typeof tenantId !== "string" || !tenantId.trim()) throw new ContractValidationError("validation_error", "tenant id is required for a tenant directory segment");
  const encoded = tenantId.replace(/[^A-Za-z0-9_.-]/g, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
  // 只含点的租户 id 会成为 "." / ".." 目录段：把点也编码掉
  return encoded === "." || encoded === ".." ? encoded.replace(/\./g, "%2e") : encoded;
}

/** Artifact 会话根前缀：<contentRoot>/<safeTenant>/<engagementId>；segments 追加在其下（session id、executions/<attemptId> 等）。 */
export function tenantSessionRoot(contentRoot: string, tenantId: string, engagementId: string, ...segments: string[]): string {
  return resolve(contentRoot, safeTenantSegment(tenantId), engagementId, ...segments);
}
