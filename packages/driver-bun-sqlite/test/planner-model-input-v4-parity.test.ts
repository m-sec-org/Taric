import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createPrincipal, uuidv7, digest, serializeOrderedCompactPlannerPrompt, serializeOrderedPlannerPrompt, validateContract } from "../../core/dist/index.js";
import { withEbAuthority, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import { PLANNER_SYSTEM } from "./helpers/planner-decision.js";

// 冷折叠夹具（与 ez-buddy-state-fold.test.ts 同款）：已结案分派 + 冷资产看板 + 5 轮快照，使紧凑封板必须裁剪可选区。

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** 真实 Authority 快照：经 eb.planner.tick 排队后按冻结入口读回 header 与全部条目。 */
async function frozenSnapshot(f: any, count: number, assetCount: number) {
  const p = await preparePlannerWorkbench(f, count, 8, { assetCount });
  return frozenSnapshotOn(f, p);
}

async function frozenSnapshotOn(f: any, p: any) {
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const queued = await f.dispatch("eb.planner.tick", p.host, {
    version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: crypto.randomUUID(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation,
    executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest,
  });
  expect(queued.outcome).toBe("queued");
  const first = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 200 });
  const items = [...first.items];
  let cursor = first.nextCursor;
  while (cursor) {
    // 续页请求只带 cursor（limit 已编码在 cursor 中，合同禁止同时携带）
    const page = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, cursor });
    items.push(...page.items);
    cursor = page.nextCursor;
  }
  return { p, queued, header: first.header, items };
}

async function seedClosed(f: any, p: any, count: number) {
  const template = await createPlannerAssignment(f, p);
  const job = await f.driver.get("SELECT * FROM eb_jobs WHERE job_id=?", template.jobId);
  const assignment = await f.driver.get("SELECT * FROM eb_assignments WHERE job_id=?", template.jobId);
  const binding = await f.driver.get("SELECT * FROM eb_provider_job_bindings WHERE job_id=?", template.jobId);
  const account = await f.driver.get("SELECT * FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?", p.engagementId, `job:${template.jobId}`);
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const jobId = uuidv7(), assignmentId = uuidv7(), workItemId = uuidv7();
    await f.driver.run("INSERT INTO eb_jobs(job_id,engagement_id,work_item_id,kind,input_digest,input_body,active_run_ref,next_attempt_at,result_ref,budget_body,status) VALUES(?,?,?,?,?,?,NULL,NULL,NULL,?,'completed')", jobId, p.engagementId, workItemId, job.kind, job.input_digest, job.input_body, job.budget_body);
    await f.driver.run("INSERT INTO eb_assignments(assignment_id,job_id,engagement_id,scope_revision,deadline_at,task_manifest,control_revision,phase,revision) VALUES(?,?,?,?,?,?,?,'closed',1)", assignmentId, jobId, p.engagementId, assignment.scope_revision, assignment.deadline_at, assignment.task_manifest, assignment.control_revision);
    if (binding) await f.driver.run("INSERT INTO eb_provider_job_bindings(job_id,engagement_id,authorization_ref,plan_revision,approval_body,rates_body,deadline_at) VALUES(?,?,?,?,?,?,?)", jobId, p.engagementId, binding.authorization_ref, binding.plan_revision, binding.approval_body, binding.rates_body, binding.deadline_at);
    if (account) await f.driver.run("INSERT INTO eb_provider_budget_accounts(engagement_id,account_id,parent_id,currency,token_limit,byte_limit,cost_limit_micros,reserved_tokens,reserved_bytes,reserved_cost_micros,consumed_tokens,consumed_bytes,consumed_cost_micros,overdrawn,revision) VALUES(?,?,?,?,?,?,?,0,0,0,0,0,0,0,0)", p.engagementId, `job:${jobId}`, account.parent_id, account.currency, account.token_limit, account.byte_limit, account.cost_limit_micros);
    ids.push(assignmentId);
  }
  return { ids, template };
}

async function seedBoard(f: any, p: any, assetIds: string[], count: number) {
  const items = Array.from({ length: count }, (_, i) => ({ id: `obs-${i}`, kind: "observation", text: `历史观察 ${i}：` + "仅合成事实不构成结论".repeat(10), assetRefs: [assetIds[i % assetIds.length]], condition: "匿名", confidence: "unknown", sourceRefs: [{ ref: `artifact:obs-${i}`, hash: digest(`obs-${i}`), watermark: 1, visibility: "shared", assignmentId: null }], supersedes: [], visibility: "shared", assignmentId: null }));
  await f.driver.run("INSERT INTO eb_boards(engagement_id,scope_id,assignment_id,execution_generation,revision,processed_watermark,items,freshness,gap_refs,tokenizer_digest) VALUES(?,?,NULL,1,1,?,?,'current','[]',?)", p.engagementId, "折叠板", count, JSON.stringify(items), digest({ revision: "board/1", meter: "utf8-bytes" }));
}

async function rounds(f: any, p: any, n: number) {
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  let header: any;
  for (let i = 0; i < n; i++) header = (await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "create", requestId: uuidv7(), processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 200 })).header;
  return { auth, header };
}

async function foldProvider(f: any, p: any, execution: any, group: any) {
  const providerAttemptId = uuidv7();
  const approval = p.plan.plan.providerApproval;
  const requestDigest = digest({ fold: group.groupKey, sourceDigest: group.sourceDigest });
  const reserve = { tokens: 10, bytes: 100, costMicros: 1 };
  await f.dispatch("eb.provider.begin", p.host, { engagementId: p.engagementId, requestId: `provider:${providerAttemptId}`, providerAttemptId, jobId: execution.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest, modelDigest: approval.modelDigest, approvalRef: approval.approvalRef, rateVersion: approval.rateVersion, currency: approval.currency, deadlineAt: execution.input.deadlineAt, reserve, purpose: "state_fold" });
  const summaryText = `冷块摘要 ${group.groupKey}：${group.sourceNodeIds.length} 个合成源节点。`;
  const terminalDigest = digest({ summaryText });
  const usage = { tokens: 1, inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, bytes: 1, costMicros: 1, tokenSource: "provider", byteSource: "transport", costSource: "approved_rate", rateVersion: approval.rateVersion, currency: approval.currency };
  const session = `折叠用量-${providerAttemptId}`;
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: session, root: f.engagementSessionRoot(p.engagementId, session), mode: "host-session" });
  const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, session, JSON.stringify({ version: "eb.provider.usage/2", engagementId: p.engagementId, providerAttemptId, requestDigest, modelDigest: approval.modelDigest, fence: execution.fence, outcome: "completed", terminalDigest, usage }), p.host);
  await f.dispatch("eb.provider.settle", p.host, { engagementId: p.engagementId, requestId: `provider:settle:${providerAttemptId}`, providerAttemptId, expectedRevision: 0, usage: { ...usage, evidenceRef: artifact.content_ref }, outcome: "completed", terminalDigest });
  return { summaryId: uuidv7(), summaryText, recoveryEntries: [`eb.state.fold.expand ${group.groupKey}`], limitations: ["合成摘要"], providerAttemptId };
}

async function claimPlanner(f: any, p: any) {
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const queued = await f.dispatch("eb.planner.tick", p.host, { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest });
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: queued.jobId });
  return { queued, execution };
}

test("完整保序视图升为 eb.planner.model-input/4：dynamicState.advisoryBrief.content 投影为结构化对象", async () => {
  await withEbAuthority(async (f: any) => {
    const { header, items } = await frozenSnapshot(f, 2, 1);
    const brief = { hypotheses: [{ id: "H1", title: "SQL 注入" }], capec: ["CAPEC-66"], leads: [] };
    const content = JSON.stringify(brief);
    const withBrief = { ...header, advisoryBrief: { digest: sha256(content), maxBytes: 3072, content } };

    const full = JSON.parse(serializeOrderedPlannerPrompt({ header: withBrief, items }));
    expect(full.version).toBe("eb.planner.model-input/4");
    // /4 只展开结构化对象；其余 advisoryBrief 字段保持不变
    expect(full.dynamicState.advisoryBrief).toEqual({ digest: sha256(content), maxBytes: 3072, content: brief });
    // 顶层键序：version -> staticContext -> dynamicState；advisoryBrief 不再混入 headerMeta
    expect(Object.keys(full)).toEqual(["version", "staticContext", "dynamicState"]);
    expect(Object.keys(full.dynamicState)).toEqual(["coverage", "leads", "boards", "budgets", "advisoryBrief", "remainingDynamicItems", "headerMeta"]);
    expect(full.dynamicState.headerMeta).not.toHaveProperty("advisoryBrief");
    expect(full.staticContext.testItems.map((item: any) => item.domain)).toEqual(["test_item", "test_item"]);

    // 非 JSON 对象的 content 原样保留为字符串（不臆造结构）
    const raw = JSON.parse(serializeOrderedPlannerPrompt({ header: { ...header, advisoryBrief: { digest: sha256("裸文本"), maxBytes: 3072, content: "裸文本" } }, items }));
    expect(raw.dynamicState.advisoryBrief.content).toBe("裸文本");
  });
});

test("紧凑视图保持 eb.planner.model-input/3：snapshot.header.advisoryBrief.content 仍为 string 且通过 ebPlannerCompactModelInput 合同", async () => {
  await withEbAuthority(async (f: any) => {
    const { header, items } = await frozenSnapshot(f, 2, 1);
    const content = JSON.stringify({ hypotheses: [{ id: "H1" }], capec: ["CAPEC-66"] });
    const compact = {
      version: "eb.planner.model-input/3",
      snapshot: { header: { ...header, advisoryBrief: { digest: sha256(content), maxBytes: 3072, content } }, items },
      undigestedLeads: { total: 0, leadIds: [], topK: [], query: { operation: "eb.lead.query", engagementId: header.engagementId, limit: 100 } },
      resumeDelta: {}, foldSummaries: [],
      omissions: { omittedCount: 0, omittedRanges: [], expandableSummaryIds: [], declared: true },
    };
    expect(() => validateContract("ebPlannerCompactModelInput", compact)).not.toThrow();
    const serialized = JSON.parse(serializeOrderedCompactPlannerPrompt(compact));
    expect(serialized.version).toBe("eb.planner.model-input/3");
    expect(typeof serialized.snapshot.header.advisoryBrief.content).toBe("string");
    expect(serialized.snapshot.header.advisoryBrief.content).toBe(content);
    expect(Object.keys(serialized)).toEqual(["version", "snapshot", "foldSummaries", "undigestedLeads", "resumeDelta", "omissions"]);
  });
});

/** 冷折叠后封板：返回封板结果与快照中的测试项标识。 */
async function sealAfterFold(f: any, options: { assetCount: number; closed: number; boardItems: number }) {
  const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: options.assetCount, promptDigest: digest(PLANNER_SYSTEM) });
  p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
  const coldAssets = p.assets.assets.slice(2).map((a: any) => a.assetId);
  await seedClosed(f, p, options.closed);
  await seedBoard(f, p, coldAssets, options.boardItems);
  await rounds(f, p, 5);
  const { queued, execution } = await claimPlanner(f, p);
  const pending = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
  const groups: unknown[] = [];
  for (const group of pending.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
  if (groups.length) await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: pending.planningRound, mode: pending.mode, policyVersion: pending.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
  const testItemIds = (await f.driver.all("SELECT json_extract(body,'$.id') AS id FROM eb_planner_snapshot_items WHERE snapshot_id=? AND json_extract(body,'$.domain')='test_item'", queued.snapshotId)).map((row: any) => row.id);
  const sealed = await f.dispatch("eb.state.fold.seal", p.host, { version: "eb.state.fold.seal/1", engagementId: p.engagementId, requestId: uuidv7(), snapshotId: queued.snapshotId });
  return { sealed, testItemIds };
}

test("紧凑折叠把 test_item 列为必留：预算吃紧时裁剪花名册/看板/非行动覆盖，绝不裁剪测试项", async () => {
  await withEbAuthority(async (f: any) => {
    // 30 个资产：必留区（含测试项）仍在 48KiB 内，紧凑视图封板成功
    const { sealed, testItemIds } = await sealAfterFold(f, { assetCount: 30, closed: 30, boardItems: 200 });
    expect(testItemIds).toHaveLength(2);
    expect(sealed.status).toBe("sealed");
    expect(bytes(sealed.prompt)).toBeLessThanOrEqual(48 * 1024);
    const compact = JSON.parse(sealed.prompt);
    const keptIds = new Set(compact.snapshot.items.filter((item: any) => item.domain === "test_item").map((item: any) => item.id));
    // 全部测试项必留；省略声明中不得出现 test_item 域
    expect(testItemIds.every((id: string) => keptIds.has(id))).toBe(true);
    expect(compact.omissions.omittedRanges.some((range: any) => range.domain === "test_item")).toBe(false);
  });
});

test("必留区连同测试项超过 48KiB 时回退完整视图，而不是封板一份缺测试项的紧凑输入", async () => {
  await withEbAuthority(async (f: any) => {
    // 200 条冷资产看板把必留区推到 46KiB；两份 2.6K 字符的测试项入必留区后超过 48KiB
    const { sealed } = await sealAfterFold(f, { assetCount: 60, closed: 60, boardItems: 200 });
    expect(sealed.status).toBe("full_view_fallback");
    expect(sealed.prompt).toBeNull();
    expect(sealed.mandatoryByteLength).toBeGreaterThan(48 * 1024);
    expect(sealed.byteLength).toBeLessThanOrEqual(256 * 1024);
  });
});
