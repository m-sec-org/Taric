import { createPrincipal, uuidv7, digest, providerRequestDigest } from "../../core/dist/index.js";
import { test, expect } from "bun:test";
import { withEbAuthority, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench, createPlannerAssignment, collectPlannerPages } from "./helpers/planner.js";
import { prepareQueuedDecision, prepareDecision, PLANNER_SYSTEM } from "./helpers/planner-decision.js";
import { join } from "node:path";
import { createHash } from "node:crypto";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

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

test("冷度门控与冷却：不足轮次不折叠，冷却期内plan返回cooldown_active", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 20 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    await seedClosed(f, p, 15);
    await rounds(f, p, 3);
    const early = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    expect(early.status).toBe("idle");
    expect(early.pendingGroups).toEqual([]);
    expect(early.coldNodeCount).toBe(0);
    await rounds(f, p, 2);
    const { execution } = await claimPlanner(f, p);
    const pending = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    expect(pending.status).toBe("pending");
    expect(pending.pendingGroups.length).toBeGreaterThan(0);
    const groups = [];
    for (const group of pending.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    const committed = await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: pending.planningRound, mode: pending.mode, policyVersion: pending.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    expect(committed.committedSummaryIds.length).toBe(groups.length);
    const cooldown = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    expect(cooldown.status).toBe("cooldown_active");
    expect(cooldown.cooldownRemainingMs).toBeGreaterThan(0);
    expect(cooldown.pendingGroups).toEqual([]);
  });
});

test("折叠提交展开复活：源节点变化自动复活且旧摘要superseded_partial", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 20 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const coldAssets = p.assets.assets.slice(2).map((a: any) => a.assetId);
    await seedBoard(f, p, coldAssets, 40);
    await rounds(f, p, 5);
    const { execution } = await claimPlanner(f, p);
    const pending = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    expect(pending.status).toBe("pending");
    const groups = [];
    for (const group of pending.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: pending.planningRound, mode: pending.mode, policyVersion: pending.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    const query = await f.dispatch("eb.state.fold.query", p.host, { version: "eb.state.fold.query/1", engagementId: p.engagementId });
    expect(query.foldedNodeIds.length).toBeGreaterThan(0);
    const foldedAssetNode = query.foldedNodeIds.find((id: string) => id.startsWith("asset:"));
    const summaryId = (await f.driver.get("SELECT folded_summary_id FROM eb_state_fold_nodes WHERE engagement_id=? AND node_id=?", p.engagementId, foldedAssetNode)).folded_summary_id;
    const expanded = await f.dispatch("eb.state.fold.expand", p.host, { version: "eb.state.fold.expand/1", engagementId: p.engagementId, summaryId });
    expect(expanded.summary.summaryId).toBe(summaryId);
    expect(expanded.nodes.length).toBeGreaterThan(0);
    // 新证据命中已折叠资产 → 下一份快照自动复活。
    const assetId = foldedAssetNode.slice("asset:".length);
    const board = await f.driver.get("SELECT items FROM eb_boards WHERE engagement_id=?", p.engagementId);
    const items = JSON.parse(board.items);
    items.push({ id: "obs-new", kind: "observation", text: "新证据命中折叠资产", assetRefs: [assetId], condition: "匿名", confidence: "unknown", sourceRefs: [{ ref: "artifact:obs-new", hash: digest("new"), watermark: 1, visibility: "shared", assignmentId: null }], supersedes: [], visibility: "shared", assignmentId: null });
    await f.driver.run("UPDATE eb_boards SET items=?,revision=revision+1 WHERE engagement_id=?", JSON.stringify(items), p.engagementId);
    await rounds(f, p, 1);
    const after = await f.dispatch("eb.state.fold.query", p.host, { version: "eb.state.fold.query/1", engagementId: p.engagementId });
    expect(after.resurrectedNodeIds).toContain(foldedAssetNode);
    expect(after.foldedNodeIds).not.toContain(foldedAssetNode);
    const oldSummary = after.summaries.find((s: any) => s.summaryId === summaryId);
    expect(oldSummary.state).toBe("superseded_partial");
    // 显式复活操作。
    const another = after.foldedNodeIds.find((id: string) => id.startsWith("asset:"));
    const resurrect = await f.dispatch("eb.state.fold.resurrect", p.host, { version: "eb.state.fold.resurrect/1", engagementId: p.engagementId, requestId: uuidv7(), nodeIds: [another], reason: "Planner 显式展开" });
    expect(resurrect.resurrectedNodeIds).toContain(another);
  });
});

test("整体整理复用：未变化分组按source_digest复用，仅变化分组生成", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 16 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const coldAssets = p.assets.assets.slice(2).map((a: any) => a.assetId);
    await seedBoard(f, p, coldAssets, 30);
    await rounds(f, p, 5);
    const { execution } = await claimPlanner(f, p);
    const first = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    const groups = [];
    for (const group of first.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: first.planningRound, mode: first.mode, policyVersion: first.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    const firstCount = groups.length;
    expect(firstCount).toBeGreaterThanOrEqual(12);
    // 改变一个资产并推进轮次使其重新冷确。
    const changed = coldAssets[0];
    const board = await f.driver.get("SELECT items FROM eb_boards WHERE engagement_id=?", p.engagementId);
    const items = JSON.parse(board.items);
    items.push({ id: "obs-changed", kind: "observation", text: "变化分组新观察", assetRefs: [changed], condition: "匿名", confidence: "unknown", sourceRefs: [{ ref: "artifact:changed", hash: digest("changed"), watermark: 1, visibility: "shared", assignmentId: null }], supersedes: [], visibility: "shared", assignmentId: null });
    await f.driver.run("UPDATE eb_boards SET items=?,revision=revision+1 WHERE engagement_id=?", JSON.stringify(items), p.engagementId);
    await rounds(f, p, 5);
    await expireCooldownSql(f, p.engagementId);
    const second = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    expect(second.mode).toBe("full");
    expect(second.reusableSummaryIds.length).toBeGreaterThanOrEqual(12);
    expect(second.pendingGroups.length).toBe(1);
  });
});

test("紧凑封板≤48KiB且Taric规划提交接受eb.planner.model-input/3", async () => {
  await withEbAuthority(async (f: any) => {
    // test_item 自 SP-5 起列入必留区（携带全部适用资产标识）：54 个资产使必留区仍低于 48 KiB，保持紧凑封板路径。
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 54, promptDigest: digest(PLANNER_SYSTEM) });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const coldAssets = p.assets.assets.slice(2).map((a: any) => a.assetId);
    await seedClosed(f, p, 54);
    await seedBoard(f, p, coldAssets, 200);
    await rounds(f, p, 5);
    const { queued, execution } = await claimPlanner(f, p);
    const pending = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    const groups = [];
    for (const group of pending.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: pending.planningRound, mode: pending.mode, policyVersion: pending.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    const first = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 2 });
    const frozen = await collectPlannerPages(f, p, first);
    const fullPrompt = JSON.stringify({ version: "eb.planner.model-input/1", snapshot: { header: first.header, items: frozen.items } });
    expect(fullPrompt.length).toBeGreaterThan(65536);
    // 注入一条非终态线索：紧凑视图必须携带其 ID（不可折叠/消失）。
    const leadId = uuidv7();
    await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: "折叠线索证据", root: f.engagementSessionRoot(p.engagementId, "折叠线索证据"), mode: "host-session" });
    const leadArtifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, "折叠线索证据", "折叠线索证据原文", p.host, { history_content_class: "execution_history", category: "tool-output" });
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await f.dispatch("eb.lead.intake", p.host, { engagementId: p.engagementId, requestId: uuidv7(), executionGeneration: control.executionGeneration, leadId, kind: "anomaly", priority: 9, assetId: p.assets.assets[0].assetId, statement: "折叠保护线索", evidenceRefs: [{ ref: leadArtifact.content_ref, hash: `sha256:${createHash("sha256").update("折叠线索证据原文").digest("hex")}`, watermark: leadArtifact.version, visibility: "shared", assignmentId: null }], limitations: ["尚未复验"], recoveryEntry: "回读证据复验", originAssignmentId: null, originRunId: null, originObservationId: null, originCandidateId: null });
    const sealed = await f.dispatch("eb.state.fold.seal", p.host, { version: "eb.state.fold.seal/1", engagementId: p.engagementId, requestId: uuidv7(), snapshotId: queued.snapshotId });
    expect(sealed.status).toBe("sealed");
    expect(bytes(sealed.prompt)).toBeLessThanOrEqual(48 * 1024);
    const compact = JSON.parse(sealed.prompt);
    expect(compact.version).toBe("eb.planner.model-input/3");
    expect(compact.omissions.declared).toBe(true);
    expect(compact.undigestedLeads.total).toBe(1);
    expect(compact.undigestedLeads.leadIds).toEqual([leadId]);
    expect(compact.undigestedLeads.topK[0]).toMatchObject({ leadId, status: "undigested", priority: 9 });
    expect(compact.undigestedLeads.query).toEqual({ operation: "eb.lead.query", engagementId: p.engagementId, limit: 100 });
    // 幂等：同一快照再次封板返回相同结果。
    const again = await f.dispatch("eb.state.fold.seal", p.host, { version: "eb.state.fold.seal/1", engagementId: p.engagementId, requestId: uuidv7(), snapshotId: queued.snapshotId });
    expect(again.promptDigest).toBe(sealed.promptDigest);
  });
});

test("紧凑视图规划决定全链路提交 accepted（frozenPlannerInput 接受封板 prompt）", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, request } = await prepareDecision(f, "hold", {
      concurrencyLimit: 8,
      assetCount: 54,
      compact: true,
      afterClaim: async (f: any, p: any, execution: any) => {
        const pending = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
        const groups = [];
        for (const group of pending.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
        await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: pending.planningRound, mode: pending.mode, policyVersion: pending.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
      },
      beforeTick: async (f: any, p: any) => {
        const coldAssets = p.assets.assets.slice(2).map((a: any) => a.assetId);
        await seedClosed(f, p, 54);
        await seedBoard(f, p, coldAssets, 200);
        await rounds(f, p, 5);
      },
    });
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.kind).toBe("hold");
    expect(receipt.decisionId).toBeString();
  });
});

// ---- Fix round 1 covering tests ----

/** 在两个快照水位之间注入合成 record_versions（及一条抬升水位的 event），用于 resume_delta 测试。 */
async function injectRecordChanges(f: any, engagementId: string, count: number) {
  // 在当前权威水位处注入合成 record_versions（不触碰 events 审计链），供 resume_delta 读取。
  const seq = Number((await f.driver.get("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events")).seq);
  for (let i = 0; i < count; i++) {
    const id = uuidv7();
    const body = JSON.stringify({ id, engagement_id: engagementId, kind: "observation", trust_level: "L2", status: "active", version: 1, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    await f.driver.run("INSERT INTO record_versions(id,commit_seq,engagement_id,trust_level,body) VALUES(?,?,?,?,?)", id, seq, engagementId, "L2", body);
  }
  return seq;
}

/** 以 SQL 把上次折叠时间拨到冷却期之外，避免移动时钟导致 WorkRun 租约过期。 */
async function expireCooldownSql(f: any, engagementId: string) {
  await f.driver.run("UPDATE eb_state_fold_state SET last_folded_at=? WHERE engagement_id=?", new Date(Date.now() - 130000).toISOString(), engagementId);
}

test("整体整理合并多成员分组：旧碎片摘要淘汰且节点指针重新指向合并摘要", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 16 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    // 同一目标资产上的多成员 assignment 分组（模板 coverageCellRefs 指向目标资产）。
    await seedClosed(f, p, 3);
    await rounds(f, p, 5);
    const { execution } = await claimPlanner(f, p);
    const first = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    const groups = [];
    for (const group of first.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: first.planningRound, mode: first.mode, policyVersion: first.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    const assignmentGroupKey = groups.map((g: any) => g.groupKey).find((k: string) => k.startsWith("assignment:") && k !== "assignment:none");
    expect(assignmentGroupKey).toBeString();
    const oldSummary = await f.driver.get("SELECT summary_id,source_node_ids FROM eb_state_fold_summaries WHERE engagement_id=? AND group_key=? AND state='active'", p.engagementId, assignmentGroupKey);
    const oldMembers = JSON.parse(oldSummary.source_node_ids);
    expect(oldMembers.length).toBeGreaterThanOrEqual(3);
    // 再增加一个同资产结案分派，推进轮次使其冷确，触发整体整理。
    await seedClosed(f, p, 1);
    await rounds(f, p, 5);
    await expireCooldownSql(f, p.engagementId);
    const second = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    expect(second.mode).toBe("full");
    const merged = second.pendingGroups.find((g: any) => g.groupKey === assignmentGroupKey);
    expect(merged.sourceNodeIds.length).toBe(oldMembers.length + 1);
    const groups2 = [];
    for (const group of second.pendingGroups) groups2.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    const committed = await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: second.planningRound, mode: second.mode, policyVersion: second.policy.version, jobId: execution.jobId, fence: execution.fence, groups: groups2 });
    expect(committed.retiredSummaryIds).toContain(oldSummary.summary_id);
    const oldAfter = await f.driver.get("SELECT state FROM eb_state_fold_summaries WHERE engagement_id=? AND summary_id=?", p.engagementId, oldSummary.summary_id);
    expect(oldAfter.state).toBe("retired");
    const newSummary = await f.driver.get("SELECT summary_id FROM eb_state_fold_summaries WHERE engagement_id=? AND group_key=? AND state='active'", p.engagementId, assignmentGroupKey);
    for (const nodeId of merged.sourceNodeIds) {
      const node = await f.driver.get("SELECT folded_summary_id FROM eb_state_fold_nodes WHERE engagement_id=? AND node_id=?", p.engagementId, nodeId);
      expect(node.folded_summary_id).toBe(newSummary.summary_id);
    }
    const activeForGroup = await f.driver.all("SELECT summary_id FROM eb_state_fold_summaries WHERE engagement_id=? AND group_key=? AND state='active'", p.engagementId, assignmentGroupKey);
    expect(activeForGroup.length).toBe(1);
  });
});

test("折叠提交拒绝缺少purpose的Provider记录", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 16 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    await seedClosed(f, p, 14);
    await rounds(f, p, 5);
    const { execution } = await claimPlanner(f, p);
    const plan = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    const group = plan.pendingGroups[0];
    const gen = await foldProvider(f, p, execution, group);
    // 抹去 purpose，使其成为缺少 purpose 的记录。
    await f.driver.run("UPDATE eb_provider_requests SET body=json_remove(body,'$.request.purpose') WHERE provider_attempt_id=?", gen.providerAttemptId);
    await expect(f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: plan.planningRound, mode: plan.mode, policyVersion: plan.policy.version, jobId: execution.jobId, fence: execution.fence, groups: [{ ...group, ...gen }] })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("折叠提交拒绝同一请求内重复providerAttemptId", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 16 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    await seedClosed(f, p, 14);
    await rounds(f, p, 5);
    const { execution } = await claimPlanner(f, p);
    const plan = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    expect(plan.pendingGroups.length).toBeGreaterThanOrEqual(2);
    const g0 = plan.pendingGroups[0], g1 = plan.pendingGroups[1];
    const gen0 = await foldProvider(f, p, execution, g0);
    const gen1 = await foldProvider(f, p, execution, g1);
    const groups = [{ ...g0, ...gen0 }, { ...g1, ...gen1, providerAttemptId: gen0.providerAttemptId }];
    await expect(f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: plan.planningRound, mode: plan.mode, policyVersion: plan.policy.version, jobId: execution.jobId, fence: execution.fence, groups })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("折叠提交拒绝跨提交复用已消费providerAttemptId", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 16 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    await seedClosed(f, p, 14);
    await rounds(f, p, 5);
    const { execution } = await claimPlanner(f, p);
    const plan = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    const groups = [];
    for (const group of plan.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    const consumedAttempt = groups[0].providerAttemptId;
    await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: plan.planningRound, mode: plan.mode, policyVersion: plan.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    // 推进轮次产生新的待生成分组，尝试复用已消费的 attempt。
    await seedClosed(f, p, 1);
    await rounds(f, p, 5);
    await expireCooldownSql(f, p.engagementId);
    const plan2 = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    expect(plan2.pendingGroups.length).toBeGreaterThan(0);
    const groups2 = [];
    for (const group of plan2.pendingGroups) groups2.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    groups2[0].providerAttemptId = consumedAttempt;
    await expect(f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: plan2.planningRound, mode: plan2.mode, policyVersion: plan2.policy.version, jobId: execution.jobId, fence: execution.fence, groups: groups2 })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("resume_delta降级显式声明：build失败时带degraded标记并在省略区声明", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 54 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const coldAssets = p.assets.assets.slice(2).map((a: any) => a.assetId);
    await seedBoard(f, p, coldAssets, 200);
    await rounds(f, p, 5);
    await injectRecordChanges(f, p.engagementId, 550);
    const { queued, execution } = await claimPlanner(f, p);
    const plan = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    const groups = [];
    for (const group of plan.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: plan.planningRound, mode: plan.mode, policyVersion: plan.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    const sealed = await f.dispatch("eb.state.fold.seal", p.host, { version: "eb.state.fold.seal/1", engagementId: p.engagementId, requestId: uuidv7(), snapshotId: queued.snapshotId });
    expect(sealed.status).toBe("sealed");
    const compact = JSON.parse(sealed.prompt);
    expect(compact.resumeDelta.degraded).toBe(true);
    expect(compact.resumeDelta.truncated).toBe(true);
    expect(compact.resumeDelta.reasons).toContain("resume_delta_build_failed");
    expect(compact.omissions.omittedRanges.some((r: any) => r.domain === "resume_delta")).toBe(true);
  });
});

test("resume_delta上限裁剪显式声明：超过50条ID被截断时带truncated标记并在省略区声明", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 54 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const coldAssets = p.assets.assets.slice(2).map((a: any) => a.assetId);
    await seedBoard(f, p, coldAssets, 200);
    await rounds(f, p, 5);
    await injectRecordChanges(f, p.engagementId, 60);
    const { queued, execution } = await claimPlanner(f, p);
    const plan = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    const groups = [];
    for (const group of plan.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: plan.planningRound, mode: plan.mode, policyVersion: plan.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    const sealed = await f.dispatch("eb.state.fold.seal", p.host, { version: "eb.state.fold.seal/1", engagementId: p.engagementId, requestId: uuidv7(), snapshotId: queued.snapshotId });
    expect(sealed.status).toBe("sealed");
    const compact = JSON.parse(sealed.prompt);
    expect(compact.resumeDelta.truncated).toBe(true);
    expect((compact.resumeDelta.added_ids as string[]).length).toBeLessThanOrEqual(50);
    expect(compact.omissions.omittedRanges.some((r: any) => r.domain === "resume_delta")).toBe(true);
  });
});

test("resume_delta整体裁剪显式声明：必留区逼近上限时trim路径带budget_trimmed标记", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 20 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const target = p.assets.assets[0].assetId;
    await seedClosed(f, p, 1);
    // 聚合摘要条目（action/history/provider_summary）计入必留区后必留区上移约 300 B；test_item 必留后再上移约 1.8 KiB：
    // 看板 35 条使必留区仍逼近但不超过 48 KiB。
    await seedBoard(f, p, [target], 35);
    const boardRow = await f.driver.get("SELECT items FROM eb_boards WHERE engagement_id=? AND scope_id=?", p.engagementId, "折叠板");
    const boardItems = JSON.parse(boardRow.items);
    boardItems[boardItems.length - 1].text += "x".repeat(650);
    await f.driver.run("UPDATE eb_boards SET items=? WHERE engagement_id=? AND scope_id=?", JSON.stringify(boardItems), p.engagementId, "折叠板");
    await rounds(f, p, 5);
    await injectRecordChanges(f, p.engagementId, 40);
    const { queued, execution } = await claimPlanner(f, p);
    const plan = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    const groups = [];
    for (const group of plan.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: plan.planningRound, mode: plan.mode, policyVersion: plan.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    const sealed = await f.dispatch("eb.state.fold.seal", p.host, { version: "eb.state.fold.seal/1", engagementId: p.engagementId, requestId: uuidv7(), snapshotId: queued.snapshotId });
    expect(sealed.status).toBe("sealed");
    expect(sealed.mandatoryByteLength).toBeLessThanOrEqual(48 * 1024);
    const compact = JSON.parse(sealed.prompt);
    expect(compact.resumeDelta.degraded).toBe(true);
    expect(compact.resumeDelta.truncated).toBe(true);
    expect(compact.resumeDelta.reasons).toContain("resume_delta_budget_trimmed");
    expect(compact.omissions.omittedRanges.some((r: any) => r.domain === "resume_delta")).toBe(true);
  });
});



test("封板最终字节复核：必留区≤48KiB 但 final prompt 超限时不得 sealed", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 20 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const target = p.assets.assets[0].assetId;
    await seedClosed(f, p, 1);
    // test_item 必留后必留区上移约 1.8 KiB：看板 36 条维持“必留区 ≤48 KiB 而最终 prompt 超限”的边界意图。
    await seedBoard(f, p, [target], 36);
    await rounds(f, p, 5);
    // 聚合摘要条目计入必留区后，注入 80 条记录变化使必留区仍 ≤48 KiB 而最终裁剪后 prompt 仍超限，维持“最终字节复核不得 sealed”的边界意图。
    await injectRecordChanges(f, p.engagementId, 80);
    const { queued, execution } = await claimPlanner(f, p);
    const plan = await f.dispatch("eb.state.fold.plan", p.host, { version: "eb.state.fold.plan/1", engagementId: p.engagementId, requestId: uuidv7() });
    const groups = [];
    for (const group of plan.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
    await f.dispatch("eb.state.fold.commit", p.host, { version: "eb.state.fold.commit/1", engagementId: p.engagementId, requestId: uuidv7(), planningRound: plan.planningRound, mode: plan.mode, policyVersion: plan.policy.version, jobId: execution.jobId, fence: execution.fence, groups });
    const sealed = await f.dispatch("eb.state.fold.seal", p.host, { version: "eb.state.fold.seal/1", engagementId: p.engagementId, requestId: uuidv7(), snapshotId: queued.snapshotId });
    expect(sealed.mandatoryByteLength).toBeLessThanOrEqual(48 * 1024);
    expect(sealed.byteLength).toBeGreaterThan(48 * 1024);
    expect(sealed.status).not.toBe("sealed");
    expect(sealed.prompt).toBeNull();
  });
});

test("Swarm 中等规模快照（>48KiB）受控裁剪旧协同留言与已结案 Observer 看板并封板至 ≤48KiB", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 16 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const { ids: closedAssignmentIds } = await seedClosed(f, p, 6);
    const activeAssetId = p.assets.assets[0].assetId;
    // 为已结案分派写入较长的 Observer 历史看板条目，确保总快照突破 48KiB 但不依赖冷资产折叠也能受控裁剪。
    for (const [idx, closedId] of closedAssignmentIds.entries()) {
      const obsItems = Array.from({ length: 12 }, (_, k) => ({
        id: `closed-obs-${idx}-${k}`,
        kind: "observation",
        text: `已结案分派 ${idx} 观察 ${k}：` + "历史只读测绘记录摘要".repeat(16),
        assetRefs: [activeAssetId],
        condition: "已认证",
        confidence: "unknown",
        sourceRefs: [{ ref: `artifact:closed-${idx}-${k}`, hash: digest(`closed-${idx}-${k}`), watermark: 1, visibility: "shared", assignmentId: closedId }],
        supersedes: [],
        visibility: "shared",
        assignmentId: closedId,
      }));
      await f.driver.run(
        "INSERT INTO eb_boards(engagement_id,scope_id,assignment_id,execution_generation,revision,processed_watermark,items,freshness,gap_refs,tokenizer_digest) VALUES(?,?,?,1,1,?,?,'current','[]',?)",
        p.engagementId, `observer:${closedId}`, closedId, obsItems.length, JSON.stringify(obsItems), digest({ revision: "board/1", meter: "utf8-bytes" }),
      );
    }
    // 写入 18 条协同留言（含超长摘要与混合紧急度），验证快照裁剪 240 字与紧凑封板保留最新紧急消息。
    let latestUrgentId = "";
    for (let i = 0; i < 18; i++) {
      const msgId = uuidv7();
      const urgent = i >= 12;
      if (i === 17) latestUrgentId = msgId;
      await f.dispatch("eb.collab.board.append", p.host, {
        engagementId: p.engagementId,
        requestId: uuidv7(),
        messageId: msgId,
        kind: urgent ? "stall_triage" : "review_verdict",
        authorMember: urgent ? "watchdog" : "reviewer",
        mentions: urgent ? ["planner"] : [],
        workGroupId: "wg-web",
        assignmentId: null,
        sourceRefs: [digest(`collab-${i}`)],
        trustTier: "authority_system",
        confidence: "system",
        summary: `协同消息#${i}：` + "长摘要内容用于验证单条上限裁剪。".repeat(25),
        correlationId: `corr-${i}`,
        hopCount: 0,
        payloadDigest: digest(`collab-payload-${i}`),
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
      });
    }
    const { queued } = await claimPlanner(f, p);
    const firstPage = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 200 });
    const { items: fullItems } = await collectPlannerPages(f, p, firstPage);
    const fullCollab = fullItems.filter((item: any) => item.domain === "collab_board");
    expect(fullCollab.length).toBeLessThanOrEqual(16);
    expect(fullCollab.every((item: any) => String(item.value.summary).length <= 240)).toBe(true);
    const sealed = await f.dispatch("eb.state.fold.seal", p.host, { version: "eb.state.fold.seal/1", engagementId: p.engagementId, requestId: uuidv7(), snapshotId: queued.snapshotId });
    expect(sealed.status).toBe("sealed");
    expect(bytes(sealed.prompt)).toBeLessThanOrEqual(48 * 1024);
    const compact = JSON.parse(sealed.prompt);
    expect(compact.version).toBe("eb.planner.model-input/3");
    expect(compact.snapshot.items.some((item: any) => item.domain === "collab_board" && item.id === latestUrgentId)).toBe(true);
    expect(compact.omissions.declared).toBe(true);
    expect(compact.omissions.omittedRanges.some((r: any) => r.domain === "board_item")).toBe(true);
  });
});
