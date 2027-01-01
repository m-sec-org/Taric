import { createPrincipal, plannerSnapshotDigests, uuidv7, digest } from "../../core/dist/index.js";
import { test, expect } from "bun:test";
import { withEbAuthority, prepareEbReport } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench, createPlannerAssignment, collectPlannerPages } from "./helpers/planner.js";

test("显式Planner策略在没有Solver任务时仍能独立获得批准", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const authorized = await p.call("eb.processing.authorize", p.authorizationInput);
    expect(authorized.processingAuthorizationRef).toBeString();
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=?", p.engagementId)).toEqual({ count: 0 });
    expect(await p.call("eb.processing.authorize", p.authorizationInput)).toEqual(authorized);
  });
});

test("批准host创建的快照收齐超过单页的真实Coverage并持久幂等", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 105);
    const authorized = await p.call("eb.processing.authorize", p.authorizationInput);
    const firstAssignment = await createPlannerAssignment(f, p);
    const a = await prepareEbReport({ ...f, engagementId: p.engagementId, host: p.host }, { assignment: firstAssignment });
    const accepted = await f.dispatch("eb.report.accept", a.host, a.acceptRequest);
    const queued = await createPlannerAssignment(f, p, 104);
    const request = { engagementId: p.engagementId, mode: "create", requestId: "固定Planner请求", processingAuthorizationRef: authorized.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 20 };
    const page = await f.dispatch("eb.planner.snapshot", p.host, request);
    expect(page.header.totals.coverage).toBe(105);
    expect(page.header.coverageProof).toMatchObject({ expectedCount: 105, domainCount: 105, returnedCount: 105, complete: true, truncated: false, manifestBindingVerified: true, missingComplete: true, missingCount: 0 });
    expect(page.items).toHaveLength(20);
    expect(page.complete).toBe(false);
    expect(await f.dispatch("eb.planner.snapshot", p.host, request)).toEqual(page);
    const original = await collectPlannerPages(f, p, page);
    expect(original.items.filter(item => item.domain === "coverage")).toHaveLength(105);
    expect(original.items.filter(item => item.domain === "assignment").map(item => item.id)).toContain(queued.assignmentId);
    expect(original.items.find(item => item.domain === "review")?.id).toBe(accepted.reviewCaseId);
    expect(original.pages.at(-1).complete).toBe(true);
    const second = await f.secondConnection();
    const binding = p.projected.bindings[104], cell = await f.store.get(binding.cellId);
    await second.dispatch("coverage.record", p.actor, { engagement_id: p.engagementId, resource_ref: cell.resource_ref, test_category: cell.test_category, operation: cell.operation, conditions: cell.conditions, scope_revision_ref: cell.scope_revision_ref, policy_digest: cell.policy_digest, status: "blocked", limitations: ["真实控制变化"], expected_version: cell.version, cell_id: cell.id, idempotency_key: uuidv7() });
    expect((await collectPlannerPages(second, p, page)).items).toEqual(original.items);
    await f.closeAndReopen();
    expect(await f.dispatch("eb.planner.snapshot", p.host, request)).toEqual(page);
    expect((await collectPlannerPages(f, p, page)).items).toEqual(original.items);
    const changed = await f.dispatch("eb.planner.snapshot", p.host, { ...request, requestId: uuidv7() });
    expect(changed.header.semanticDigest).not.toBe(page.header.semanticDigest);
    expect(changed.header.snapshotDigest).not.toBe(page.header.snapshotDigest);
  });
});

test("同内容新快照只改变证据摘要，权限和策略负例不改变任务", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const req = { engagementId: p.engagementId, mode: "create", requestId: uuidv7(), processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 2 };
    const first = await f.dispatch("eb.planner.snapshot", p.host, req);
    const second = await f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() });
    expect(second.header.semanticDigest).toBe(first.header.semanticDigest);
    expect(second.header.snapshotDigest).not.toBe(first.header.snapshotDigest);
    for (const role of ["operator", "model", "reviewer", "writer"]) await expect(f.dispatch("eb.planner.snapshot", createPrincipal(role, "其他身份", p.engagementId), req)).rejects.toBeDefined();
    await expect(f.dispatch("eb.planner.snapshot", createPrincipal("host", "其他主机", p.engagementId), req)).rejects.toBeDefined();
    await expect(f.dispatch("eb.planner.snapshot", p.host, { ...req, limit: 3 })).rejects.toMatchObject({ code: "idempotency_conflict" });
    const { plannerSnapshotPolicy: _, ...ordinary } = p.authorizationInput;
    const plain = await p.call("eb.processing.authorize", { ...ordinary, requestId: uuidv7() });
    await expect(f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7(), processingAuthorizationRef: plain.processingAuthorizationRef })).rejects.toMatchObject({ code: "authorization_error" });
    for (const field of ["scopeRevision", "planRevision", "promptDigest", "modelRef", "solverProcessingAuthorizationRef"]) {
      const policy = { ...p.policy, [field]: field.endsWith("Digest") || field === "modelRef" ? `sha256:${"f".repeat(64)}` : uuidv7() };
      await expect(p.call("eb.processing.authorize", { ...p.authorizationInput, requestId: uuidv7(), plannerSnapshotPolicy: policy, policyDigest: digest(policy) })).rejects.toBeDefined();
    }
    await expect(p.call("eb.processing.authorize", { ...p.authorizationInput, requestId: uuidv7(), plannerSnapshotPolicy: { ...p.policy, sourceSelector: "任意正文" } })).rejects.toBeDefined();
    const frozen = await collectPlannerPages(f, p, first);
    const serialized = JSON.stringify(frozen);
    expect(serialized).not.toContain(f.contentRoot);
    expect(serialized).not.toContain("credentialUseRule");
    expect(serialized).not.toContain(p.bytes);
    await expect(f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: first.header.snapshotId, snapshotDigest: first.header.snapshotDigest, cursor: first.nextCursor + "损坏" })).rejects.toBeDefined();
    f.setClock(new Date(Date.parse(p.authorizationInput.expiresAt) + 1).toISOString());
    expect(await f.dispatch("eb.planner.snapshot", p.host, req)).toEqual(first);
    expect((await collectPlannerPages(f, p, first)).items).toEqual(frozen.items);
    await expect(f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() })).rejects.toBeDefined();
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=?", p.engagementId)).toEqual({ count: 0 });
  });
});

test("唯一决定合同接受四类内容且唯一解析器拒绝重复业务目标", async () => {
  const { validateContract } = await import("../../core/dist/index.js");
  const { plannerContentFromAssistant } = await import("../../core/dist/ez-buddy/planner-decision.js");
  const base = { version: 1, requestId: "决定一", engagementId: uuidv7(), expectedRevision: 0, snapshotDigest: digest({}), scopeRevision: uuidv7(), planRevision: uuidv7(), policyDigest: digest({}), reason: "等待真实前提" };
  const assetId = uuidv7(), testItemId = uuidv7();
  for (const kind of ["dispatch", "hold", "pause_project", "seal_ready"]) {
    const targets = kind === "dispatch" ? [{ assetId, testItemIds: [testItemId] }] : [];
    expect(() => validateContract("plannerDecision", { ...base, kind, targets })).not.toThrow();
  }
  for (const kind of ["continue", "stop"]) expect(() => validateContract("plannerDecision", { ...base, kind, targets: [] })).toThrow();
  const content = { kind: "dispatch", reason: base.reason, targets: [{ assetId, testItemIds: [testItemId] }, { assetId, testItemIds: [uuidv7()] }] };
  expect(() => plannerContentFromAssistant({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(content) }] })).toThrow();
});

test("Planner 自身惰性预算与使用量不自触发，真实超支和未知状态仍可见", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const req = { engagementId: p.engagementId, mode: "create", processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 100 };
    const snapshot = () => f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() });
    const first = await snapshot();
    const input = { purpose: "仅验证Planner自身不改变调度输入" };
    await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: uuidv7(), kind: "planner", input, inputDigest: digest(input), processingAuthorizationRef: auth.processingAuthorizationRef, budget: p.budget });
    const initialized = await snapshot();
    expect(initialized.header.semanticDigest).toBe(first.header.semanticDigest);
    expect(initialized.header.snapshotDigest).not.toBe(first.header.snapshotDigest);
    await f.driver.run("UPDATE eb_provider_budget_accounts SET consumed_tokens=10,reserved_tokens=5,revision=revision+1 WHERE engagement_id=?", p.engagementId);
    expect((await snapshot()).header.semanticDigest).toBe(first.header.semanticDigest);
    await f.driver.run("UPDATE eb_provider_budget_accounts SET overdrawn=1 WHERE account_id=?", p.engagementId);
    expect((await snapshot()).header.semanticDigest).not.toBe(first.header.semanticDigest);
    await f.driver.run("UPDATE eb_provider_budget_accounts SET parent_id='丢失祖先' WHERE account_id=?", `authorization:${auth.processingAuthorizationRef}`);
    await expect(snapshot()).rejects.toMatchObject({ code: "conflict" });
  });
});

test("范围与计划真实换版后旧快照可重开读取而新快照拒绝旧批准", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const req = { engagementId: p.engagementId, mode: "create", requestId: uuidv7(), processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 2 };
    const first = await f.dispatch("eb.planner.snapshot", p.host, req), frozen = await collectPlannerPages(f, p, first);
    const current = await p.query();
    const { planRevision: _, scopeRevision: __, assetVersions: ___, testItemVersions: ____, providerRates: _____, ...revision } = p.plan.plan;
    await p.call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: current.revision, revision: { ...revision, concurrencyLimit: 2 } });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.planner.snapshot", p.host, req)).toEqual(first);
    expect((await collectPlannerPages(f, p, first)).items).toEqual(frozen.items);
    await expect(f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() })).rejects.toBeDefined();
  });
});

test("Planner已有任务账户必须完整保存，缺失祖先不能伪装惰性初始化", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const input = { purpose: "固定账户证据" };
    const job = await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: uuidv7(), kind: "planner", input, inputDigest: digest(input), processingAuthorizationRef: auth.processingAuthorizationRef, budget: p.budget });
    const req = { engagementId: p.engagementId, mode: "create", processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 100 };
    const first = await f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() });
    expect(first.items.find(item => item.domain === "budget" && item.id === `job:${job.jobId}`)).toBeDefined();
    await f.driver.run("DELETE FROM eb_provider_budget_accounts WHERE account_id=?", `authorization:${auth.processingAuthorizationRef}`);
    await expect(f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("Artifact来源批准继续逐ref校验，凭据与错误策略不能取得动态读取", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const ordinary = await p.call("eb.processing.authorize", { requestId: uuidv7(), roles: ["planner"], sourceRefs: [p.artifact.content_ref], expiresAt: p.authorizationInput.expiresAt, budget: p.budget, policyDigest: digest({ purpose: "逐来源批准" }), approvalRef: "测试批准模型" });
    expect(ordinary.processingAuthorizationRef).toBeString();
    for (const patch of [{ policyDigest: digest({ other: true }) }, { roles: ["solver"] }, { approvalRef: "其他模型" }, { budget: { ...p.budget, currency: "CNY" } }, { budget: { ...p.budget, tokens: 10001 } }, { sourceRefs: ["缺失来源"] }]) await expect(p.call("eb.processing.authorize", { ...p.authorizationInput, ...patch, requestId: uuidv7() })).rejects.toBeDefined();
    const credential = { ...p.artifact, category: "task_credential" };
    await f.driver.run("UPDATE artifact_catalog SET body=? WHERE content_ref=?", JSON.stringify(credential), p.artifact.content_ref);
    await expect(p.call("eb.processing.authorize", { ...p.authorizationInput, requestId: uuidv7(), sourceRefs: [p.artifact.content_ref] })).rejects.toBeDefined();
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments WHERE engagement_id=?", p.engagementId)).toEqual({ count: 0 });
  });
});

test("换Plan后旧排队分派保持历史计划绑定且不阻断新快照", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const old = await createPlannerAssignment(f, p);
    const current = await p.query();
    const { planRevision: _, scopeRevision: __, assetVersions: ___, testItemVersions: ____, providerRates: _____, ...revision } = p.plan.plan;
    const next = await p.call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: current.revision, revision: { ...revision, concurrencyLimit: 2 } });
    await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: next.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: next.plan.planRevision });
    const policy = { ...p.policy, planRevision: next.plan.planRevision };
    const auth = await p.call("eb.processing.authorize", { ...p.authorizationInput, requestId: uuidv7(), plannerSnapshotPolicy: policy, policyDigest: digest(policy) });
    const page = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "create", requestId: uuidv7(), processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: digest(policy), limit: 100 });
    expect(page.items.find(item => item.domain === "assignment" && item.id === old.assignmentId)).toBeDefined();
    expect(page.items.find(item => item.domain === "job" && item.id === old.jobId)?.value.planRevision).toBe(p.plan.plan.planRevision);
  });
});

test("正常Planner claim和Provider结算不自触发，未知Provider与未解决停止进入语义", async () => {
  await withEbAuthority(async f => {
    const { uploadEbArtifact } = await import("../../core/test/helpers/ez-buddy.mjs");
    const p = await preparePlannerWorkbench(f);
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["provider_request", "provider_settle", "provider_read"]);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const req = { engagementId: p.engagementId, mode: "create", processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 100 };
    const snapshot = () => f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() });
    const first = await snapshot();
    const input = { purpose: "正常调度输入" };
    const job = await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: uuidv7(), kind: "planner", input, inputDigest: digest(input), processingAuthorizationRef: auth.processingAuthorizationRef, budget: p.budget });
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: job.jobId });
    const claimed = await snapshot();
    expect(claimed.header.semanticDigest).toBe(first.header.semanticDigest);
    expect(claimed.items.some(item => item.domain === "run" && item.id === execution.fence.runId)).toBe(true);
    expect(claimed.items.some(item => item.domain === "effect" && item.value.kind === "launch")).toBe(true);
    const sessionId = "Planner真实历史";
    await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: sessionId, root: `${f.engagementSessionRoot(p.engagementId)}/planner-history`, mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: p.host.id });
    await f.dispatch("eb.history.append", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, branchId: "main", sequence: 1, previousHash: null, event: { text: "合成Planner历史正文不得进入快照" } });
    const historyPage = await snapshot();
    expect(historyPage.header.semanticDigest).toBe(first.header.semanticDigest);
    // 冻结快照不再逐条输出 history 会话头；规划器自身会话头亦不计入 history_summary，因此摘要前后一致且会话标识不进入快照。
    expect(historyPage.items.some(item => item.domain === "history")).toBe(false);
    expect(historyPage.items.find(item => item.domain === "history_summary")?.value).toEqual(first.items.find(item => item.domain === "history_summary")?.value);
    expect(JSON.stringify(historyPage)).not.toContain(sessionId);
    expect(JSON.stringify(historyPage)).not.toContain("合成Planner历史正文不得进入快照");
    const begin = { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: uuidv7(), jobId: job.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest: digest(input), modelDigest: p.policy.modelRef, approvalRef: "测试批准模型", rateVersion: "测试费率一", currency: "USD", deadlineAt: p.authorizationInput.expiresAt, reserve: { tokens: 100, bytes: 100, costMicros: 100 } };
    await f.dispatch("eb.provider.begin", p.host, begin);
    expect((await snapshot()).header.semanticDigest).toBe(first.header.semanticDigest);
    const terminalDigest = digest({ role: "assistant", content: [{ type: "text", text: "合成终态" }], stopReason: "stop", timestamp: 1 });
    const usage = { tokens: 2, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, bytes: 10, costMicros: 3, tokenSource: "provider", byteSource: "transport", costSource: "approved_rate", rateVersion: "测试费率一", currency: "USD" };
    const evidence = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, "范围约束正文", JSON.stringify({ version: "eb.provider.usage/2", engagementId: p.engagementId, providerAttemptId: begin.providerAttemptId, requestDigest: begin.requestDigest, modelDigest: begin.modelDigest, fence: execution.fence, outcome: "completed", terminalDigest, usage }), p.host);
    await f.dispatch("eb.provider.settle", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: begin.providerAttemptId, expectedRevision: 0, usage: { ...usage, evidenceRef: evidence.content_ref }, outcome: "completed", terminalDigest });
    expect((await snapshot()).header.semanticDigest).toBe(first.header.semanticDigest);
    const unknown = { ...begin, requestId: uuidv7(), providerAttemptId: uuidv7() };
    await f.dispatch("eb.provider.begin", p.host, unknown);
    await f.dispatch("eb.provider.unknown", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: unknown.providerAttemptId, expectedRevision: 0, reason: "测试中断" });
    const unknownPage = await snapshot();
    expect(unknownPage.header.semanticDigest).not.toBe(first.header.semanticDigest);
    const stop = await f.dispatch("eb.effect.request", p.host, { engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: execution.fence.managerEpoch, recoveryIncarnation: "恢复一", effectId: uuidv7(), runId: execution.fence.runId, fence: execution.fence, kind: "stop", mode: "ensure", physicalIdentity: { state: "unbound" } });
    const stopping = await snapshot();
    expect(stopping.items.some(item => item.domain === "effect" && item.id === stop.effectId)).toBe(true);
    expect(stopping.header.semanticDigest).not.toBe(unknownPage.header.semanticDigest);
  });
});

for (const fault of ["根缺失", "授权缺失", "任务缺失", "父链错误", "币种错误", "额度错误"]) test(`Planner预算损坏拒绝：${fault}`, async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const job = await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: uuidv7(), kind: "planner", input: {}, inputDigest: digest({}), processingAuthorizationRef: auth.processingAuthorizationRef, budget: p.budget });
    if (fault.endsWith("缺失")) await f.driver.run("DELETE FROM eb_provider_budget_accounts WHERE account_id=?", fault === "根缺失" ? p.engagementId : fault === "授权缺失" ? `authorization:${auth.processingAuthorizationRef}` : `job:${job.jobId}`);
    if (fault === "父链错误") await f.driver.run("UPDATE eb_provider_budget_accounts SET parent_id='错误祖先' WHERE account_id=?", `job:${job.jobId}`);
    if (fault === "币种错误") await f.driver.run("UPDATE eb_provider_budget_accounts SET currency='CNY' WHERE account_id=?", `job:${job.jobId}`);
    if (fault === "额度错误") await f.driver.run("UPDATE eb_provider_budget_accounts SET token_limit=1001 WHERE account_id=?", `job:${job.jobId}`);
    await expect(f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "create", requestId: uuidv7(), processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 100 })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("当前计划标签附加条件仍属于unexpected而不能被计划域过滤隐藏", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const { createCoverageCell } = await import("../../core/dist/index.js");
    await createCoverageCell(f.store, { engagement_id: p.engagementId, resource_ref: p.assets.assets[0].assetId, test_category: "读取", operation: p.items.testItems[0].testItemId, conditions: [`plan:${p.plan.plan.planRevision}`, "额外条件"], scope_revision_ref: p.scope.scope.scopeRevision, policy_digest: p.scope.scope.digest, status: "not_tested", limitations: [] });
    await expect(f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "create", requestId: uuidv7(), processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 100 })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("Scope换版后保留旧范围未决分派与Review，旧分页仍是不可变证据", async () => {
  await withEbAuthority(async f => {
    const { buildScopeArtifact } = await import("../../core/dist/index.js");
    const { uploadEbArtifact } = await import("../../core/test/helpers/ez-buddy.mjs");
    const p = await preparePlannerWorkbench(f, 2);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const a = await createPlannerAssignment(f, p);
    const report = await prepareEbReport({ ...f, engagementId: p.engagementId, host: p.host }, { assignment: a });
    const accepted = await f.dispatch("eb.report.accept", report.host, report.acceptRequest);
    const queued = await createPlannerAssignment(f, p, 1);
    const req = { engagementId: p.engagementId, mode: "create", requestId: uuidv7(), processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 2 };
    const original = await f.dispatch("eb.planner.snapshot", p.host, req), frozen = await collectPlannerPages(f, p, original);
    const current = await p.query();
    const scopeInput = { ...p.request, requestId: uuidv7(), expectedRevision: current.revision };
    const bytes = buildScopeArtifact(current, p.assets.assets, scopeInput, p.actor.id);
    const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, "范围约束正文", bytes, p.host);
    const scope = await p.call("eb.scope.commit", { ...scopeInput, artifactRef: artifact.content_ref, artifactVersion: artifact.version });
    const { planRevision: _, scopeRevision: __, assetVersions: ___, testItemVersions: ____, providerRates: _____, ...revision } = p.plan.plan;
    const plan = await p.call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: scope.revision, revision });
    await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: plan.revision, scopeRevision: scope.scope.scopeRevision, planRevision: plan.plan.planRevision });
    const policy = { ...p.policy, scopeRevision: scope.scope.scopeRevision, planRevision: plan.plan.planRevision };
    const authorization = await p.call("eb.processing.authorize", { ...p.authorizationInput, requestId: uuidv7(), plannerSnapshotPolicy: policy, policyDigest: digest(policy) });
    await f.closeAndReopen();
    expect((await collectPlannerPages(f, p, original)).items).toEqual(frozen.items);
    const next = await f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7(), processingAuthorizationRef: authorization.processingAuthorizationRef, policyDigest: digest(policy), limit: 100 });
    expect(next.items.find(item => item.domain === "assignment" && item.id === queued.assignmentId)?.value.scopeRevision).toBe(p.scope.scope.scopeRevision);
    expect(next.items.find(item => item.domain === "review" && item.id === accepted.reviewCaseId)).toBeDefined();
    expect(next.items.some(item => item.domain === "effect" && item.value.runId === report.execution.fence.runId)).toBe(true);
  });
});

test("其他项目事件只改变完整水位，独立Solver授权到期拒绝新输入", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const expiresAt = new Date(Date.now() + 5000).toISOString();
    const solver = await p.call("eb.processing.authorize", { requestId: uuidv7(), roles: ["solver"], sourceRefs: [], expiresAt, budget: p.budget, policyDigest: digest({ purpose: "短期Solver" }), approvalRef: "测试批准模型" });
    const policy = { ...p.policy, solverProcessingAuthorizationRef: solver.processingAuthorizationRef };
    const auth = await p.call("eb.processing.authorize", { ...p.authorizationInput, requestId: uuidv7(), plannerSnapshotPolicy: policy, policyDigest: digest(policy) });
    const req = { engagementId: p.engagementId, mode: "create", processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: digest(policy), limit: 100 };
    const first = await f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() });
    await f.dispatch("engagement.init", f.operator, { scope: { allowed_targets: ["https://other.invalid"], excluded_targets: [], rules_of_engagement_ref: "其他项目合成授权" } });
    const other = await f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() });
    expect(other.header.authoritySeq).toBeGreaterThan(first.header.authoritySeq);
    expect(other.header.semanticDigest).toBe(first.header.semanticDigest);
    f.setClock(new Date(Date.parse(expiresAt) + 1).toISOString());
    await expect(f.dispatch("eb.planner.snapshot", p.host, { ...req, requestId: uuidv7() })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("冻结时有在途 model_audit 作业的快照把摘要隔离集合写进 header：回读方不传隔离集合也能复算出相同摘要", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1);
    const authorized = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const auditAuth = await p.call("eb.processing.authorize", {
      engagementId: p.engagementId, requestId: uuidv7(), roles: ["board"], sourceRefs: [], expiresAt: new Date(Date.now() + 600_000).toISOString(),
      budget: { tokens: 1000, bytes: 10_000, costMicros: 1000, currency: "USD" }, policyDigest: digest({ lane: "snapshot-isolation" }), subjectPrincipal: p.host.id,
    });
    const board = await f.dispatch("eb.board.open", p.host, { engagementId: p.engagementId, scopeId: "observer-audit:engagement", assignmentId: null, executionGeneration: control.executionGeneration });
    const auditInput = {
      engagementId: p.engagementId, scopeId: "observer-audit:engagement", assignmentId: null, executionGeneration: control.executionGeneration,
      baseRevision: board.revision, assignmentRevision: 1, eventFrom: 1, eventThrough: 1,
      sourceRefs: [{ ref: "domain-event:1", hash: digest("ev-1"), watermark: 1, visibility: "shared", assignmentId: null }],
      policyRevision: "board/1", board, observation: { phase: "model_audit", scopeRevision: p.scope.scope.scopeRevision },
      processingAuthorizationRef: auditAuth.processingAuthorizationRef, budget: { tokens: 1000, bytes: 10_000, costMicros: 1000, currency: "USD" },
    };
    // 只入队、不领取：冻结时这条 model_audit 作业处于 queued，属于语义摘要要隔离的噪声
    await f.dispatch("eb.job.enqueue", p.host, {
      engagementId: p.engagementId, requestId: `model-audit:${control.executionGeneration}:1:queued`, kind: "board", input: auditInput, inputDigest: digest(auditInput),
      processingAuthorizationRef: auditAuth.processingAuthorizationRef, budget: { tokens: 1000, bytes: 10_000, costMicros: 1000, currency: "USD" },
    });
    const page = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "create", requestId: "固定Planner请求:隔离集合", processingAuthorizationRef: authorized.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 200 });
    const collected = await collectPlannerPages(f, p, page);
    const { snapshotDigest, semanticDigest, ...body } = page.header as { snapshotDigest: string; semanticDigest: string } & Record<string, unknown>;
    const auditJobId = (collected.items.find(item => item.domain === "job" && item.value.kind === "board") as { id: string } | undefined)?.id;
    expect(auditJobId).toBeString();
    // 该作业没有 Provider 绑定，因此没有需要隔离的授权账户；作业本身被记录
    expect(body.digestIsolation).toEqual({ modelAuditJobIds: [auditJobId], modelAuditAuthAccountIds: [] });
    // 宿主回读只能拿到 header 与条目：不传第三个参数也必须复算出 Authority 冻结时写入的摘要
    const recalculated = plannerSnapshotDigests(body as never, collected.items);
    expect(recalculated.snapshotDigest).toBe(snapshotDigest);
    expect(recalculated.semanticDigest).toBe(semanticDigest);
  });
});
