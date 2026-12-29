import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateContract } from "../../core/dist/validation.js";
import { EZ_BUDDY_WORKBENCH_VERSION, operationContract } from "@taric/schemas";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { BunSqliteAuthorityDriver } from "../src/index.js";

test("工作台命令严格校验 CAS、身份和额外字段", () => {
  const command = { operation: "eb.test.command", requestId: "请求一", expectedRevision: 0, engagementId: "019a0000-0000-7000-8000-000000000001", body: {} };
  expect(() => validateContract("ebApplicationCommand", command)).not.toThrow();
  for (const patch of [{ expectedRevision: -1 }, { expectedRevision: 0.5 }, { expectedRevision: Number.MAX_SAFE_INTEGER + 1 }, { engagementId: "其他项目" }, { operation: "" }, { requestId: "" }, { body: [] }, { principal: { role: "host" } }]) {
    expect(() => validateContract("ebApplicationCommand", { ...command, ...patch })).toThrow();
  }
  for (const role of ["planner", "observer", "qa"]) expect(() => validateContract("ebPrincipal", { role, id: "身份一", engagementId: command.engagementId })).toThrow();
});

test("系统任务种类与角色绑定严格受限而声明不授予 claim 权限", async () => {
  const input = { kind: "planner.tick", engagementId: "019a0000-0000-7000-8000-000000000001", input: {}, inputDigest: `sha256:${"a".repeat(64)}`, processingAuthorizationRef: "019a0000-0000-7000-8000-000000000002", budget: {}, roleBinding: "host_proxy" };
  expect(() => validateContract("ebSystemJobInput", input)).not.toThrow();
  for (const patch of [{ kind: "qa.direct-authority-write" }, { roleBinding: "planner" }, { role: "qa" }]) expect(() => validateContract("ebSystemJobInput", { ...input, ...patch })).toThrow();
  expect(operationContract("eb.job.claim")?.roles).toEqual(["host"]);
  expect(operationContract("eb.job.claim")?.extension_contract_version).toBe(EZ_BUDDY_WORKBENCH_VERSION);
  expect(operationContract("eb.test.command")).toBeUndefined();
  await withEbAuthority(async (f) => {
    const result = await f.dispatch("eb.job.claim", f.operator, { engagementId: f.engagementId, jobId: input.processingAuthorizationRef }).then(() => "错误通过", (error: { code: string }) => error.code);
    expect(result).toBe("authorization_error");
  });
});

test("工作台终态投影合同拒绝尚未清空的活动执行", () => {
  expect(() => validateContract("ebAssignmentStateProjection", { product: "verified", authorityPhase: "verified_complete", activeRunRef: null })).not.toThrow();
  for (const value of [
    { product: "verified", authorityPhase: "verified_complete", activeRunRef: "run-1" },
    { product: "running", authorityPhase: "verified_complete", activeRunRef: null },
    { product: "verified", authorityPhase: "executing", activeRunRef: null },
  ]) expect(() => validateContract("ebAssignmentStateProjection", value)).toThrow();
});

test("真实 SQLite 拒绝旧存储版本而不会升级伪装为新工作台", async () => {
  const root = await mkdtemp(join(tmpdir(), "taric-工作台旧格式-"));
  const path = join(root, "authority.sqlite");
  const database = new Database(path);
  database.exec("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  database.run("INSERT INTO metadata (key,value) VALUES (?,?)", ["schema_version", "1.0.0"]);
  database.run("INSERT INTO metadata (key,value) VALUES (?,?)", ["storage_format", "authority-sql/5+ez-buddy-lifecycle/5"]);
  const driver = new BunSqliteAuthorityDriver(path);
  try {
    await expect(driver.ready).rejects.toMatchObject({ code: "unsupported_schema_version" });
    expect(database.query<{ value: string }, []>("SELECT value FROM metadata WHERE key='storage_format'").get()?.value).toBe("authority-sql/5+ez-buddy-lifecycle/5");
  } finally {
    await driver.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("扩展注册表声明并真实返回未批准构建拒绝", async () => {
  const contract = operationContract("eb.job.claim")!;
  expect(contract.errors).toContain("unapproved_build");
  await withEbAuthority(async (f) => {
    const version = contract.extension_contract_version;
    try {
      delete contract.extension_contract_version;
      await expect(f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: "019a0000-0000-7000-8000-000000000002" })).rejects.toMatchObject({ code: "unapproved_build" });
    } finally {
      contract.extension_contract_version = version;
    }
  });
});
