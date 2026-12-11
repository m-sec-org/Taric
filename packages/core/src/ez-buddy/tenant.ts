import type { AuthoritySqlDriver } from "../sql-driver.js";
import { ContractValidationError as DomainError } from "../validation.js";

/** 本地单租户 SQLite 模式的缺省租户；企业模式必须显式绑定。 */
export const EZ_DEFAULT_TENANT_ID = "local-single-tenant";

/** 租户标识必须为非空字符串且不含首尾空白。 */
export function isValidTenantId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

/** engagement→tenant 绑定是唯一事实源：缺绑定或绑定不符一律 fail-closed。 */
export async function assertTenantBinding(sql: AuthoritySqlDriver, engagementId: string, tenantId?: string): Promise<string> {
  const binding = await sql.get<{ tenant_id: string }>("SELECT tenant_id FROM eb_engagement_tenants WHERE engagement_id=?", engagementId);
  if (!binding) throw new DomainError("authorization_error", "Engagement 缺少租户绑定");
  if ((tenantId ?? EZ_DEFAULT_TENANT_ID) !== binding.tenant_id) throw new DomainError("authorization_error", "租户绑定不符");
  return binding.tenant_id;
}
