import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import ts from "typescript";
import { coreSchema } from "@taric/schemas";
import { compileSchema, createPrincipal, uuidv7 } from "@taric/core";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareWorkbench } from "./ez-buddy-engagement-coverage.test.ts";

test("真实计划提交和查询响应符合公开合同且冻结费率不可由调用方提交", async () => {
  await withEbAuthority(async f => {
    const p = await prepareWorkbench(f);
    const query = await p.call("eb.plan.query", {});
    for (const [contract, result] of [["ebPlanCommitResult", p.plan], ["ebPlanQueryResult", query]] as const) {
      const validate = compileSchema({ ...coreSchema, $id: `https://taric.dev/test/${contract}`, $ref: `#/$defs/${contract}` });
      expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
      expect(result.plan.providerRates).toEqual(f.configuration.approvedProviders[0].rates);
    }
    const { planRevision, scopeRevision, assetVersions, testItemVersions, ...revision } = p.plan.plan;
    await expect(p.call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: p.plan.revision, revision })).rejects.toMatchObject({ code: "validation_error" });
  });
});

test("公开类型允许精确Provider权限和读取冻结费率且提交输入不包含费率", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".provider-contract-"));
  try {
    const filename = join(directory, "consumer.ts");
    await writeFile(filename, `import { createPrincipal, type PrincipalCapability } from "@taric/core";
import type { CommitTestPlanInput, TestPlanRevision, EbApplicationCommand } from "@taric/schemas";
const grants: PrincipalCapability[] = ["provider_request", "provider_settle", "provider_read"];
createPrincipal("host", "测试宿主", "测试项目", grants);
const rates: TestPlanRevision["providerRates"] = { inputMicrosPerMillion: 1, outputMicrosPerMillion: 2, cacheReadMicrosPerMillion: 1, cacheWriteMicrosPerMillion: 1 };
type Assert<T extends true> = T;
type 无调用方费率 = Assert<"providerRates" extends keyof CommitTestPlanInput["revision"] ? false : true>;
type 无泛化权限 = Assert<"provider" extends PrincipalCapability ? false : true>;
void rates;
// @ts-expect-error 全局创建命令禁止携带项目身份
const invalidCreate: EbApplicationCommand = { operation: "eb.engagement.create", engagementId: "伪造项目", requestId: "请求", expectedRevision: 0, body: {} };
`);
    const program = ts.createProgram([filename], { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022, strict: true, skipLibCheck: true, noEmit: true, types: [] });
    const diagnostics = ts.getPreEmitDiagnostics(program).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    expect(diagnostics).toEqual([]);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 15000);

test("公开工厂的精确Provider权限保持宿主专属", async () => {
  await withEbAuthority(async f => {
    const request = { engagementId: f.engagementId, providerAttemptId: uuidv7() };
    const grants = ["provider_request", "provider_settle", "provider_read"] as const;
    const host = createPrincipal("host", f.host.id, f.engagementId, grants);
    expect(await f.dispatch("eb.provider.query", host, request)).toMatchObject({ found: false });
    await expect(f.dispatch("eb.provider.query", createPrincipal("host", f.host.id, f.engagementId), request)).rejects.toMatchObject({ code: "authorization_error" });
    for (const role of ["model", "operator", "reviewer"] as const) {
      await expect(f.dispatch("eb.provider.query", createPrincipal(role, "其他主体", f.engagementId, grants), request)).rejects.toMatchObject({ code: "authorization_error" });
    }
  });
});
