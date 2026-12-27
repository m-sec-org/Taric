import { AsyncLocalStorage } from "node:async_hooks";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import { EZ_DEFAULT_TENANT_ID, PG_TENANT_SESSION_SETTING } from "../sql-schema.js";
import { ContractValidationError as DomainError } from "../validation.js";

export { EZ_DEFAULT_TENANT_ID };

/** 租户标识必须为非空字符串且不含首尾空白。 */
export function isValidTenantId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

const tenantContext = new AsyncLocalStorage<string>();
/** 当前请求携带的租户上下文；PostgreSQL 驱动在每个事务开始时据此 SET LOCAL app.tenant_id，使 RLS 覆盖事务内全部读写（含非 eb. 路由与 bootstrap）。 */
export function currentTenantContext(): string | undefined {
  return tenantContext.getStore();
}
/** 以主体租户运行一段权威操作；无租户的主体（本地单租户 SQLite 模式）原样执行。 */
export function withTenantContext<T>(tenantId: string | undefined, body: () => T): T {
  return isValidTenantId(tenantId) ? tenantContext.run(tenantId, body) : body();
}
/** PostgreSQL：在当前事务内绑定会话租户（RLS 策略据此过滤）；本地 SQLite 无会话概念，直接返回。 */
export async function bindTenantSession(sql: AuthoritySqlDriver, tenantId: string): Promise<void> {
  if (sql.backend === "postgresql") await sql.run(`SELECT set_config('${PG_TENANT_SESSION_SETTING}',?,true)`, tenantId);
}

/** engagement→tenant 绑定是唯一事实源：缺绑定或绑定不符一律 fail-closed。
 * 企业 PostgreSQL 模式必须显式携带租户上下文（缺失直接拒绝，不回落缺省租户），并把会话租户绑定到当前事务供 RLS 过滤；本地单租户 SQLite 模式回落缺省租户。 */
export async function assertTenantBinding(sql: AuthoritySqlDriver, engagementId: string, tenantId?: string): Promise<string> {
  if (sql.backend === "postgresql" && !isValidTenantId(tenantId)) throw new DomainError("authorization_error", "缺少租户上下文");
  if (tenantId !== undefined) await bindTenantSession(sql, tenantId);
  // 注册表受 FORCE RLS 保护：PG 经 SECURITY DEFINER 解析绑定（迁移角色 BYPASSRLS），受限运行时角色不得直接读注册表。
  const binding = await sql.get<{ tenant_id: string }>(sql.backend === "postgresql" ? "SELECT taric_engagement_tenant(?) AS tenant_id" : "SELECT tenant_id FROM eb_engagement_tenants WHERE engagement_id=?", engagementId);
  if (typeof binding?.tenant_id !== "string") throw new DomainError("authorization_error", "Engagement 缺少租户绑定");
  if ((tenantId ?? EZ_DEFAULT_TENANT_ID) !== binding.tenant_id) throw new DomainError("authorization_error", "租户绑定不符");
  return binding.tenant_id;
}
