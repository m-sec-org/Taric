import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Principal as CorePrincipal, PrincipalRole as CorePrincipalRole, CoreService, CanonicalRecord } from "@taric/core";
import type { JsonObject, JsonValue } from "../../types/json.js";
import type { Principal, PrincipalRole } from "../../types/identity.js";
import { DomainError } from "../../types/errors.js";
import { observeCompatibility, readBuildManifest, verifyCompatibility } from "./compatibility.js";
import type { BuildManifest } from "./manifest-types.js";

type CoreTrustedOptions = NonNullable<Parameters<typeof import("@taric/core").createCoreService>[2]>;
export type AuthorityOptions = {
  databasePath: string;
  contentRoot: string;
  cursorKeyPath: string;
  approvedManifestPath: string;
  reconciliationKey: CoreTrustedOptions["reconciliationKey"];
  identities: readonly Omit<CorePrincipal, "transport_verified">[];
};
export type BootstrapContext = {
  readonly contentRoot: string;
  readonly engagementId: string;
  readonly scopeId: string;
  readonly approvedBuildDigest: string;
  readonly approvalVersion: string;
  readonly operator: Principal;
  readonly host: Principal;
  readonly reviewer: Principal;
  readonly writer: Principal;
};
export type AuthorityPort = {
  dispatch(operation: string, principal: Principal, request: JsonObject): Promise<JsonObject>;
  close(): Promise<void>;
  readonly bootstrap: BootstrapContext;
  readonly manifest: BuildManifest;
};
export type TestAuthorityContext = { readonly reconciliationKey: Uint8Array; createRecord(record: Omit<CanonicalRecord, "id"> & { id?: never }, trustLevel?: "L1" | "L2"): Promise<JsonObject> };

function requireJsonValue(value: unknown, ancestors = new Set<object>()): asserts value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object") throw new DomainError("invalid_input", "Core 返回值不是严格 JSON");
  if (ancestors.has(value)) throw new DomainError("invalid_input", "Core 返回值包含循环引用");
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) throw new DomainError("invalid_input", "Core 返回值必须是普通 JSON 对象");
  ancestors.add(value);
  if (Array.isArray(value)) {
    if (Reflect.ownKeys(value).some((key) => key !== "length" && typeof key !== "string" || typeof key === "string" && key !== "length" && !/^\d+$/.test(key))) throw new DomainError("invalid_input", "Core 返回数组包含额外属性");
    for (let index = 0; index < value.length; index += 1) if (!Object.prototype.hasOwnProperty.call(value, index)) throw new DomainError("invalid_input", "Core 返回数组包含空槽"); else requireJsonValue(value[index], ancestors);
  } else {
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !descriptor?.enumerable || !("value" in descriptor)) throw new DomainError("invalid_input", "Core 返回属性不是数据属性");
      requireJsonValue(descriptor.value, ancestors);
    }
  }
  ancestors.delete(value);
}
export function requireJsonObject(value: unknown): JsonObject {
  requireJsonValue(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DomainError("invalid_input", "Core 返回值必须是 JSON 对象");
  return value as JsonObject;
}
async function loadRuntime(): Promise<{ AuthorityStore: typeof import("@taric/core").AuthorityStore; createCoreService: typeof import("@taric/core").createCoreService; registerTransportPrincipal: typeof import("@taric/core").registerTransportPrincipal; BunSqliteAuthorityDriver: typeof import("@taric/driver-bun-sqlite").BunSqliteAuthorityDriver }> {
  const runtimeRoot = process.env.EZ_BUDDY_TARIC_RUNTIME_ROOT;
  if (!runtimeRoot) return { ...(await import("@taric/core")), BunSqliteAuthorityDriver: (await import("@taric/driver-bun-sqlite")).BunSqliteAuthorityDriver };
  const core = await import(pathToFileURL(join(resolve(runtimeRoot), "node_modules/@taric/core/dist/index.js")).href) as typeof import("@taric/core");
  const driver = await import(pathToFileURL(join(resolve(runtimeRoot), "node_modules/@taric/driver-bun-sqlite/dist/index.js")).href) as typeof import("@taric/driver-bun-sqlite");
  return { ...core, BunSqliteAuthorityDriver: driver.BunSqliteAuthorityDriver };
}

function scopedPrincipal(binding: Omit<CorePrincipal, "transport_verified">, engagementId: string): Principal {
  if (binding.engagement_id !== undefined && binding.engagement_id !== engagementId) throw new DomainError("authorization_error", "调用身份没有可信绑定");
  return { role: binding.role, id: binding.id, engagementId };
}

async function createAuthority(options: AuthorityOptions): Promise<{ authority: AuthorityPort; test: TestAuthorityContext }> {
  const runtime = await loadRuntime();
  const contentRoot = resolve(options.contentRoot);
  const cursorKeyPath = resolve(options.cursorKeyPath);
  if (cursorKeyPath !== join(contentRoot, ".taric-context-cursor-key.v1")) throw new DomainError("validation_error", "cursorKeyPath 必须是 contentRoot 下的固定游标密钥路径");
  await mkdir(contentRoot, { recursive: true });
  const expected = await readBuildManifest(options.approvedManifestPath);
  const observed = await observeCompatibility(expected, options.approvedManifestPath, process.env.EZ_BUDDY_TARIC_RUNTIME_ROOT);
  verifyCompatibility(expected, observed);
  const store = new runtime.AuthorityStore(new runtime.BunSqliteAuthorityDriver(options.databasePath));
  let core: CoreService | undefined;
  try {
    core = await runtime.createCoreService(store, contentRoot, { approvedBuildDigests: [expected.approvedBuildDigest], approvalVersion: expected.approvalVersion, reconciliationKey: Uint8Array.from(options.reconciliationKey) });
    const configured = options.identities;
    const globalOperator = configured.find((item) => item.role === "operator" && item.engagement_id === undefined);
    const scopedIds = [...new Set(configured.map((item) => item.engagement_id).filter((item): item is string => typeof item === "string" && item.length > 0))];
    let engagementId = scopedIds[0];
    let scopeId: string | undefined;
    if (scopedIds.length > 1) throw new DomainError("authorization_error", "批准身份不能跨多个 Engagement");
    if (engagementId && !(await store.get(engagementId))) throw new DomainError("authorization_error", "批准身份绑定的 Engagement 不存在");
    if (!engagementId) {
      if (!globalOperator) throw new DomainError("authorization_error", "新建 Engagement 必须提供全局 operator 绑定");
      const operatorBinding = runtime.registerTransportPrincipal({ ...globalOperator, transport_verified: true as const });
      const initialized = await core.dispatch("engagement.init", operatorBinding, { name: "EZ-Buddy 生命周期", scope: { allowed_targets: ["127.0.0.1"], excluded_targets: [], rules_of_engagement_ref: "roe:ez-buddy-local" } });
      if (!initialized.ok) throw new DomainError(initialized.error.code, "Engagement 初始化被拒绝");
      const result = requireJsonObject(initialized.data);
      engagementId = String(result.id);
      scopeId = String(result.scope_ref);
    } else {
      const engagement = await store.get(engagementId);
      scopeId = String(engagement?.scope_ref ?? "");
      if (!scopeId) throw new DomainError("authorization_error", "现有 Engagement 缺少可信 Scope");
    }
    const bindings = configured.filter((item) => item.role !== "operator").map((item) => ({ ...item, engagement_id: engagementId! }));
    const allBindings = [...configured.filter((item) => item.role === "operator"), ...bindings];
    const byRole = (role: CorePrincipalRole): Omit<CorePrincipal, "transport_verified"> => {
      const binding = allBindings.find((item) => item.role === role && (item.engagement_id === engagementId || (role === "operator" && item.engagement_id === undefined)));
      if (!binding) throw new DomainError("authorization_error", `缺少批准的 ${role} 身份绑定`);
      return binding;
    };
    const operator = scopedPrincipal(byRole("operator"), engagementId);
    const host = scopedPrincipal(byRole("host"), engagementId);
    const reviewer = scopedPrincipal(byRole("reviewer"), engagementId);
    const writer = scopedPrincipal(byRole("writer"), engagementId);
    const bootstrap: BootstrapContext = { contentRoot, engagementId, scopeId, approvedBuildDigest: expected.approvedBuildDigest, approvalVersion: expected.approvalVersion, operator, host, reviewer, writer };
    const createTrusted = (principal: Principal): CorePrincipal => {
      const binding = allBindings.find((item) => item.role === principal.role && item.id === principal.id && (item.engagement_id === principal.engagementId || item.engagement_id === undefined && principal.role === "operator"));
      if (!binding) throw new DomainError("authorization_error", "调用身份没有可信绑定");
      return runtime.registerTransportPrincipal({ ...binding, engagement_id: principal.engagementId, transport_verified: true as const });
    };
    const authority: AuthorityPort = {
      bootstrap,
      manifest: expected,
      async dispatch(operation, principal, request) {
        const trusted = createTrusted(principal);
        const response = await core!.dispatch(operation, trusted, request as Record<string, unknown>);
        if (!response.ok) throw new DomainError(response.error.code, `权威操作被拒绝: ${response.error.message}`, { operation });
        try {
          return requireJsonObject(response.data);
        } catch (error) {
          if (error instanceof DomainError) throw new DomainError(error.code, error.message, { operation });
          throw error;
        }
      },
      async close() { await core!.close(); },
    };
    const test: TestAuthorityContext = { reconciliationKey: Uint8Array.from(options.reconciliationKey), async createRecord(record, trustLevel = "L1") { return requireJsonObject(await store.createRecord(record, trustLevel)); } };
    return { authority, test };
  } catch (error) {
    if (core) await core.close(); else await store.close();
    throw error;
  }
}

export async function openAuthority(options: AuthorityOptions): Promise<AuthorityPort> {
  return (await createAuthority(options)).authority;
}
export async function openAuthorityForTests(options: AuthorityOptions): Promise<{ authority: AuthorityPort; test: TestAuthorityContext }> {
  return createAuthority(options);
}
