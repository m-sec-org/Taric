import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import ts from "typescript";
import { coreSchema, operationContract } from "@taric/schemas";
import { compileSchema } from "@taric/core";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareToolExecution } from "./helpers/tool-effects.ts";

test("真实Scope与Action请求响应都满足严格公开schema并拒绝模型控制字段", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    const { requestId, requestDigest, effectId } = p.begin.permit;
    for (const [operation, request] of [
      ["eb.scope.validate", p.input],
      ["eb.action.begin", p.begin],
      ["eb.action.reject", { engagementId: p.engagementId, requestId, requestDigest, effectId }],
      ["eb.action.query", { engagementId: p.engagementId, requestId }],
    ] as const) {
      const contract = operationContract(operation)!;
      const validator = (name: string) => compileSchema({ ...coreSchema, $id: `https://taric.dev/工具合同/${operation}/${name}`, $ref: `#/$defs/${name}` });
      const requestSchema = validator(contract.request!), responseSchema = validator(contract.response!);
      expect(requestSchema(request), JSON.stringify(requestSchema.errors)).toBe(true);
      expect(requestSchema({ ...request, credentials: "不能由模型提供" })).toBe(false);
      const response = await f.dispatch(operation, p.host, request);
      expect(responseSchema(response), JSON.stringify(responseSchema.errors)).toBe(true);
    }
  });
});

test("公开类型提供完整工具合同且持久许可不包含进程本地budget或gate", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".tool-contract-"));
  try {
    const filename = join(directory, "consumer.ts");
    await writeFile(filename, `import type { EbScopePermitInput, EbScopeAdmission, EbActionBeginRequest, EbActionIdentity, EbActionWriteResult, EbToolEffectPermit } from "@taric/schemas";
type Assert<T extends true> = T;
type 无本地余额 = Assert<"budgetPermit" extends keyof EbToolEffectPermit ? false : true>;
type 无本地许可 = Assert<"gateRevision" extends keyof EbToolEffectPermit ? false : true>;
type 方法必填 = Assert<{} extends Pick<EbScopePermitInput, "method" | "requestDigest"> ? false : true>;
declare const response: EbActionWriteResult;
const created: boolean = response.created;
declare const rejected: Extract<EbActionWriteResult["entry"], { state: "rejected" }>;
const identity: EbActionIdentity = { engagementId: rejected.permit.scopeInput.engagementId, requestId: rejected.permit.requestId, requestDigest: rejected.permit.requestDigest, effectId: rejected.permit.effectId };
declare const input: EbActionBeginRequest;
const deadline: string = input.permit.reservation.deadlineAt;
declare const admission: EbScopeAdmission;
const attempt: string = admission.fence.attemptId;
void [created, identity, deadline, attempt];
`);
    const program = ts.createProgram([filename], { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022, strict: true, skipLibCheck: true, noEmit: true });
    expect(ts.getPreEmitDiagnostics(program).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual([]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
