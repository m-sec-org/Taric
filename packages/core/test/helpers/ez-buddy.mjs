import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, createHash } from "node:crypto";
import { AuthorityStore, createCoreService, createPrincipal } from "../../dist/index.js";

export const approvedBuildDigest = "sha256:dcc87e5dbd822de845876e7f096548e2aecd538a971c881af172b64cad7cca28";
const receiptKey = Buffer.from("测试监管密钥仅用于受控夹具三十二字节");
const canonical = (value) => value === null || typeof value !== "object" ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
export function signedReceipt(context, overrides = {}) {
  const receipt = { supervisorIncarnation: "主机一:启动一:监管一", inventoryDigest: `sha256:${createHash("sha256").update("[]").digest("hex")}`, observedAt: new Date().toISOString(), unresolvedIds: [], ...overrides };
  const payload = { protocol: "ez-buddy-lifecycle/1", operation: "eb.authority.ready", engagementId: context.engagementId, managerEpoch: context.managerEpoch, expectedRevision: context.expectedRevision, receipt };
  return { ...receipt, signature: createHmac("sha256", receiptKey).update(canonical(payload)).digest("hex") };
}
export async function withEbAuthority(callback, configOverrides = {}) {
  const { BunSqliteAuthorityDriver } = await import("../../../driver-bun-sqlite/dist/index.js");
  const directory = await mkdtemp(join(tmpdir(), "taric-eb-"));
  const filename = join(directory, "authority.sqlite");
  const config = { approvedBuildDigests: [approvedBuildDigest], reconciliationKey: receiptKey, approvalVersion: "测试批准一", ...configOverrides };
  const services = [];
  const open = async () => {
    const driver = new BunSqliteAuthorityDriver(filename);
    const store = new AuthorityStore(driver);
    const service = await createCoreService(store, join(directory, "content"), config);
    services.push(service);
    return { service, store, driver };
  };
  let current = await open();
  const operator = createPrincipal("operator", "测试操作员");
  const initialized = await current.service.dispatch("engagement.init", operator, { scope: { allowed_targets: ["https://example.invalid"], excluded_targets: [], rules_of_engagement_ref: "roe:测试授权" } });
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  const engagementId = initialized.data.id;
  const host = createPrincipal("host", "主机一", engagementId);
  const invoke = async (service, operation, principal, request) => {
    const response = await service.dispatch(operation, principal, request);
    if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.data;
  };
  const f = { engagementId, operator, host, configuration: config, contentRoot: join(directory, "content"), get store() { return current.store; }, get driver() { return current.driver; },
    dispatch: (operation, principal, request) => invoke(current.service, operation, principal, request),
    async closeAndReopen() { await current.service.close(); services.splice(services.indexOf(current.service), 1); current = await open(); },
    async secondConnection() { const second = await open(); return { ...second, dispatch: (operation, principal, request) => invoke(second.service, operation, principal, request) }; },
    activation: (overrides = {}) => ({ engagementId, requestId: "激活一", expectedRevision: 0, supervisorIncarnation: "主机一:启动一:监管一", recoveryIncarnation: "恢复一", approvedBuildDigest, ...overrides }),
  };
  try { return await callback(f); }
  finally { for (const service of services.reverse()) await service.close(); await rm(directory, { recursive: true, force: true }); }
}
