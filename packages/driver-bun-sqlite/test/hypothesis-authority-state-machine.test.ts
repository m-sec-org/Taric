import { expect, test } from "bun:test";
import { digest, uuidv7 } from "@taric/core";
import { createEbAssignment, readyEbAuthority, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment } from "./helpers/planner.js";
import { prepareDecisionFor, prepareQueuedDecision } from "./helpers/planner-decision.js";
import { applyStopDecision, readyReview, type ReviewVerdictKind } from "./helpers/reviewer.js";

type F = Parameters<Parameters<typeof withEbAuthority>[0]>[0];

const SQLI = { nodeId: "tree-tamper-sqli-extract", strideCategory: "Tampering", title: "SQL 注入提取数据" };
const SSRF = { nodeId: "tree-info-leak-ssrf-probe", strideCategory: "Information Disclosure", title: "SSRF 探测内网" };
const candidates = [SQLI, SSRF];
const CRITERIA = ["验证 SQL 注入可提取数据", "验证 SSRF 可回源"];

const syncRequest = (f: F, host: F["host"], overrides: Record<string, unknown> = {}) => ({
  engagementId: f.engagementId, requestId: uuidv7(), scopeRevision: "scope-1", candidateDigest: digest(candidates), candidates, ...overrides,
});
const hypothesis = async (f: F, nodeId: string) => (await f.dispatch("eb.hypothesis.query", f.host, { engagementId: f.engagementId, nodeId })).items[0];
/** 写放大观测点：审计事件、outbox 与幂等请求回执三张表的行数。 */
const writeAmplification = (f: F) => f.driver.get<{ events: number; outbox: number; requests: number }>(
  "SELECT (SELECT COUNT(*) FROM events) AS events,(SELECT COUNT(*) FROM outbox) AS outbox,(SELECT COUNT(*) FROM eb_authority_requests WHERE engagement_id=?) AS requests", f.engagementId,
);
const controlRevision = async (f: F) => Number((await f.driver.get<{ revision: number }>("SELECT revision FROM eb_engagement_control WHERE engagement_id=?", f.engagementId)).revision);
const hypothesisBinding = { hypothesisNodeIds: [SQLI.nodeId, SSRF.nodeId], hypothesisCriterionItemIds: ["criterion:1", "criterion:2"] };
/** sync 按 nodeId 规范序写入与返回。 */
const SORTED_NODE_IDS = [...candidates].sort((a, b) => a.nodeId.localeCompare(b.nodeId)).map(candidate => candidate.nodeId);

test("eb.hypothesis.sync 首次插入 untested；相同候选集重复同步零写放大", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    const firstRequest = syncRequest(f, f.host);
    const first = await f.dispatch("eb.hypothesis.sync", f.host, firstRequest);
    expect(first).toMatchObject({ mutated: true, insertedNodeIds: SORTED_NODE_IDS, updatedNodeIds: [], reopenedNodeIds: [], releasedNodeIds: [] });
    const page = await f.dispatch("eb.hypothesis.query", f.host, { engagementId: f.engagementId });
    expect(page.items.map((item: { nodeId: string; status: string; revision: number; activeAssignmentIds: unknown }) => [item.nodeId, item.status, item.revision, item.activeAssignmentIds])).toEqual(
      SORTED_NODE_IDS.map(nodeId => [nodeId, "untested", 1, []]),
    );
    expect(page.closure).toEqual({ untested: 2, verifying: 0, confirmed: 0, refutedWithBoundary: 0, outOfScope: 0 });
    const baseline = await writeAmplification(f);

    // 同一 requestId 重放：返回原回执且不写任何表
    expect(await f.dispatch("eb.hypothesis.sync", f.host, firstRequest)).toEqual(first);
    expect(await writeAmplification(f)).toEqual(baseline);

    // 新 requestId 但候选集与范围均未变化：0 行写入 events / outbox / eb_authority_requests
    const unchanged = await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host));
    expect(unchanged).toMatchObject({ mutated: false, insertedNodeIds: [], updatedNodeIds: [], reopenedNodeIds: [], releasedNodeIds: [] });
    expect(await writeAmplification(f)).toEqual(baseline);

    // 候选集变化才是真实写入：审计事件、outbox 与请求回执各一行
    const grown = await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { candidates: [...candidates, { nodeId: "tree-tamper-xss-reflected", strideCategory: "Tampering", title: "XSS 注入执行" }] }));
    expect(grown).toMatchObject({ mutated: true, insertedNodeIds: ["tree-tamper-xss-reflected"] });
    expect(await writeAmplification(f)).toEqual({ events: baseline.events + 1, outbox: baseline.outbox + 1, requests: baseline.requests + 1 });

    // 只有监管主机可以同步；重复节点被拒绝
    await expect(f.dispatch("eb.hypothesis.sync", f.operator, syncRequest(f, f.operator))).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { candidates: [SQLI, SQLI] }))).rejects.toMatchObject({ code: "validation_error" });
    expect(await writeAmplification(f)).toEqual({ events: baseline.events + 1, outbox: baseline.outbox + 1, requests: baseline.requests + 1 });
  });
}, 60_000);

test("Reviewer 审结按验收项回写 confirmed / refuted_with_boundary，且不递增 eb_engagement_control.revision", async () => {
  const cases: Array<[ReviewVerdictKind[], { status: string; boundaryNote: unknown }]> = [
    [["verified", "verified"], { status: "confirmed", boundaryNote: null }],
    [["verified", "blocked"], { status: "refuted_with_boundary", boundaryNote: expect.stringMatching(/criterion:2[^\n]*blocked/u) }],
  ];
  for (const [verdicts, expected] of cases) {
    await withEbAuthority(async f => {
      await readyEbAuthority(f);
      await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host));
      const r = await readyReview(f, { criteria: CRITERIA, assignment: await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: hypothesisBinding }) });
      // 分派物化即绑定：两个假设进入 verifying 并记录活动分派
      for (const node of [SQLI.nodeId, SSRF.nodeId]) {
        expect(await hypothesis(f, node)).toMatchObject({ status: "verifying", revision: 2, activeAssignmentIds: [r.snapshot.assignmentId] });
      }
      expect((await f.dispatch("eb.hypothesis.query", f.host, { engagementId: f.engagementId })).closure.verifying).toBe(2);

      const before = await controlRevision(f);
      await applyStopDecision(f, r, verdicts);
      expect(await controlRevision(f)).toBe(before);
      for (const node of [SQLI.nodeId, SSRF.nodeId]) {
        expect(await hypothesis(f, node)).toMatchObject({ status: expected.status, revision: 3, activeAssignmentIds: [], boundaryNote: expected.boundaryNote, lastScopeRevision: r.report.scopeRevision.id });
      }
      expect((await hypothesis(f, SQLI.nodeId)).evidenceRefs.length).toBeGreaterThan(0);
      // 审结后的假设不再验证中；同一真实范围修订下重复同步不会改写审结结论
      expect(await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { scopeRevision: r.report.scopeRevision.id }))).toMatchObject({ mutated: false });
      expect((await hypothesis(f, SQLI.nodeId)).status).toBe(expected.status);
    });
  }
}, 120_000);

test("范围修订推进会把 refuted_with_boundary 重开为 untested；confirmed 不受影响", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host));
    const confirmedAssignment = await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: { ...hypothesisBinding, hypothesisNodeIds: [SQLI.nodeId] } });
    const confirmed = await readyReview(f, { criteria: CRITERIA, assignment: confirmedAssignment });
    await applyStopDecision(f, confirmed, ["verified", "verified"]);
    const refuted = await readyReview(f, { criteria: CRITERIA, assignment: await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: { ...hypothesisBinding, hypothesisNodeIds: [SSRF.nodeId] } }) });
    await applyStopDecision(f, refuted, ["verified", "blocked"]);
    // 审结回写把假设锚定在分派当时的真实范围修订上；宿主以最新真实修订同步
    const scopeRevision = String(refuted.report.scopeRevision.id);
    expect((await hypothesis(f, SQLI.nodeId)).status).toBe("confirmed");
    expect((await hypothesis(f, SSRF.nodeId)).status).toBe("refuted_with_boundary");

    // 同一范围修订：不重开
    expect(await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { scopeRevision }))).toMatchObject({ mutated: false, reopenedNodeIds: [] });
    // 范围推进：仅有边界的否结论重开，已确认结论保留
    const reopened = await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { scopeRevision: `${scopeRevision}:advanced` }));
    expect(reopened).toMatchObject({ mutated: true, reopenedNodeIds: [SSRF.nodeId] });
    expect(await hypothesis(f, SSRF.nodeId)).toMatchObject({ status: "untested", revision: 4, evidenceRefs: [] });
    expect((await hypothesis(f, SQLI.nodeId)).status).toBe("confirmed");
    expect(await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { scopeRevision: `${scopeRevision}:advanced` }))).toMatchObject({ mutated: false });
  });
}, 120_000);

test("stop_assignment 取消与 Reviewer 隔离都立即释放 verifying 假设；漏释放的终态分派由 sync 自愈", async () => {
  // Planner stop_assignment：排队中的假设验证分派被直接取消
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 3, assetCount: 1, async beforeTick(_f, workbench) {
      await f.dispatch("eb.hypothesis.sync", workbench.host, syncRequest(f, workbench.host, { engagementId: workbench.engagementId }));
    } });
    const stopped = await createPlannerAssignment(f, p, 0, p.budget, { hypothesisNodeIds: [SQLI.nodeId, SSRF.nodeId], hypothesisCriterionItemIds: ["criterion:1"] });
    const node = () => f.dispatch("eb.hypothesis.query", p.host, { engagementId: p.engagementId });
    expect((await node()).items.map((item: { status: string }) => item.status)).toEqual(["verifying", "verifying"]);

    const decision = await prepareDecisionFor(f, p, "stop_assignment", { content: { kind: "stop_assignment", targets: [], reason: "取消排队中的假设验证分派", assignmentId: stopped.assignmentId, settlementRounds: 2 } }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, decision.request);
    expect(receipt.effect).toMatchObject({ kind: "assignment_stop_requested", nextPhase: "cancelled" });
    expect((await node()).items.map((item: { status: string; activeAssignmentIds: string[] }) => [item.status, item.activeAssignmentIds])).toEqual([["untested", []], ["untested", []]]);

    // 漏释放兜底：活动分派已是终态却仍停留在 verifying 的行，由下一次 sync 自愈
    await f.driver.run("UPDATE eb_threat_hypotheses SET status='verifying',active_assignment_ids=? WHERE engagement_id=?", JSON.stringify([stopped.assignmentId]), p.engagementId);
    expect(await f.dispatch("eb.hypothesis.sync", p.host, syncRequest(f, p.host, { engagementId: p.engagementId }))).toMatchObject({ mutated: true, releasedNodeIds: SORTED_NODE_IDS });
    expect((await node()).items.every((item: { status: string; activeAssignmentIds: string[] }) => item.status === "untested" && item.activeAssignmentIds.length === 0)).toBe(true);
  });

  // Reviewer 隔离（manual_review）：非审核终结路径同样释放
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host));
    const r = await readyReview(f, { criteria: CRITERIA, assignment: await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: hypothesisBinding }) });
    expect((await hypothesis(f, SQLI.nodeId)).status).toBe("verifying");
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
    await f.dispatch("eb.review.execution.cancel", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, expectedRevision: 0, reason: "宿主在 Provider 前取消" });
    expect((await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId })).phase).toBe("manual_review");
    for (const node of [SQLI.nodeId, SSRF.nodeId]) {
      expect(await hypothesis(f, node)).toMatchObject({ status: "untested", activeAssignmentIds: [] });
    }
  });
}, 120_000);

test("物理收口把审核执行转入 manual_review 时释放 verifying 假设（与 Reviewer 隔离同口径）", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host));
    const r = await readyReview(f, { criteria: CRITERIA, assignment: await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: hypothesisBinding }) });
    await f.dispatch("eb.review.execution.begin", f.host, { engagementId: f.engagementId, requestId: uuidv7(), executionId: r.input.executionId, execution: r.execution });
    const { claimEbStop, currentEbManager, physicalProof, signEbPhysical } = await import("../../core/test/helpers/ez-buddy.mjs");
    const stop = await claimEbStop(f, { execution: r.execution });
    const reconcile = signEbPhysical("eb.execution.reconcile", {
      ...await currentEbManager(f), requestId: uuidv7(), fence: r.execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef,
      observation: await physicalProof(f, { state: "unbound" }, "absent"), outcome: "cancelled",
    });
    expect(await f.dispatch("eb.execution.reconcile", f.host, reconcile)).toMatchObject({ executionTerminal: true });
    expect((await f.dispatch("eb.assignment.query", f.host, { engagementId: f.engagementId, assignmentId: r.snapshot.assignmentId })).phase).toBe("manual_review");
    // 分派已转入 manual_review（封板口径的终态）：假设不得以 verifying 滞留
    for (const node of [SQLI.nodeId, SSRF.nodeId]) {
      expect(await hypothesis(f, node)).toMatchObject({ status: "untested", activeAssignmentIds: [] });
    }
  });
}, 60_000);

test("manual_review / deadline_exceeded 的活动分派不再算活跃：新冻结快照创建时自愈，sync 同样自愈", async () => {
  await withEbAuthority(async f => {
    let staleAssignmentId = "";
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 4, assetCount: 1, async beforeTick(_f, workbench) {
      await f.dispatch("eb.hypothesis.sync", workbench.host, { engagementId: workbench.engagementId, requestId: uuidv7(), scopeRevision: workbench.scope.scope.scopeRevision, candidateDigest: digest(candidates), candidates });
      const bound = await createPlannerAssignment(_f, workbench, 0, workbench.budget, { hypothesisNodeIds: [SQLI.nodeId], hypothesisCriterionItemIds: ["criterion:1"] });
      staleAssignmentId = bound.assignmentId;
      // 漏释放兜底：活动分派已被转入 manual_review，假设行仍停留在 verifying
      await _f.driver.run("UPDATE eb_assignments SET phase='manual_review' WHERE engagement_id=? AND assignment_id=?", workbench.engagementId, bound.assignmentId);
      expect((await _f.dispatch("eb.hypothesis.query", workbench.host, { engagementId: workbench.engagementId, nodeId: SQLI.nodeId })).items[0]).toMatchObject({ status: "verifying", activeAssignmentIds: [bound.assignmentId] });
    } });
    const node = async (nodeId: string) => (await f.dispatch("eb.hypothesis.query", p.host, { engagementId: p.engagementId, nodeId })).items[0];
    // 宿主缓存未变时不会再次 sync：冻结快照创建本身必须把陈旧的 verifying 收敛掉，封板计数不得失真
    const frozen = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 2 });
    expect(frozen.header.hypothesisClosure).toEqual({ untested: 2, verifying: 0, confirmed: 0, refutedWithBoundary: 0, outOfScope: 0 });
    expect(await node(SQLI.nodeId)).toMatchObject({ status: "untested", activeAssignmentIds: [] });

    // deadline_exceeded 同属封板口径的终态：sync 自愈不得把它当作仍在验证
    await f.driver.run("UPDATE eb_assignments SET phase='deadline_exceeded' WHERE engagement_id=? AND phase='manual_review'", p.engagementId);
    await f.driver.run("UPDATE eb_threat_hypotheses SET status='verifying',active_assignment_ids=? WHERE engagement_id=? AND node_id=?", JSON.stringify([staleAssignmentId]), p.engagementId, SSRF.nodeId);
    expect(await f.dispatch("eb.hypothesis.sync", p.host, { engagementId: p.engagementId, requestId: uuidv7(), scopeRevision: p.scope.scope.scopeRevision, candidateDigest: digest(candidates), candidates })).toMatchObject({ mutated: true, releasedNodeIds: [SSRF.nodeId] });
    expect(await node(SSRF.nodeId)).toMatchObject({ status: "untested", activeAssignmentIds: [] });
  });
}, 120_000);

test("只有 untested 与 refuted_with_boundary 假设可绑定新分派：confirmed 不得被降级，verifying 不得被重复绑定", async () => {
  // Authority 级闸门：宿主直接 createAssignment 引用已确认假设同样被拒绝
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host));
    const confirmed = await readyReview(f, { criteria: CRITERIA, assignment: await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: { ...hypothesisBinding, hypothesisNodeIds: [SQLI.nodeId], hypothesisCriterionItemIds: ["criterion:1"] } }) });
    await applyStopDecision(f, confirmed, ["verified", "verified"]);
    expect((await hypothesis(f, SQLI.nodeId)).status).toBe("confirmed");
    await expect(createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: { ...hypothesisBinding, hypothesisNodeIds: [SQLI.nodeId], hypothesisCriterionItemIds: ["criterion:1"] } })).rejects.toMatchObject({ code: "conflict" });
    expect(await hypothesis(f, SQLI.nodeId)).toMatchObject({ status: "confirmed", revision: 3, evidenceRefs: expect.arrayContaining([expect.any(String)]) });
  });

  // 规划决策级闸门：验证中的假设已有活动分派，不得被另一条决策重复绑定
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 4, assetCount: 1, async beforeTick(_f, workbench) {
      await f.dispatch("eb.hypothesis.sync", workbench.host, { engagementId: workbench.engagementId, requestId: uuidv7(), scopeRevision: workbench.scope.scope.scopeRevision, candidateDigest: digest(candidates), candidates });
    } });
    const bound = await createPlannerAssignment(f, p, 0, p.budget, { hypothesisNodeIds: [SSRF.nodeId], hypothesisCriterionItemIds: ["criterion:1"] });
    const verifying = (await f.dispatch("eb.hypothesis.query", p.host, { engagementId: p.engagementId, nodeId: SSRF.nodeId })).items[0];
    expect(verifying).toMatchObject({ status: "verifying", activeAssignmentIds: [bound.assignmentId] });
    const decision = await prepareDecisionFor(f, p, "dispatch_adaptive", { content: { kind: "dispatch_adaptive", targets: [], reason: "重复绑定验证中的假设", assetScope: [p.assets.assets[0].assetId], directiveBrief: "有界验证假设", sourceRefs: [], predecessorAssignmentIds: [], priorEvidenceRefs: [], contextIds: [], budget: { tokens: 500, bytes: 5000, costMicros: 5000 }, hypothesisNodeIds: [SSRF.nodeId] } }, queued);
    await expect(f.dispatch("eb.planner.commit", p.host, decision.request)).rejects.toMatchObject({ code: "conflict" });
    expect((await f.dispatch("eb.hypothesis.query", p.host, { engagementId: p.engagementId, nodeId: SSRF.nodeId })).items[0]).toMatchObject({ status: "verifying", activeAssignmentIds: [bound.assignmentId] });
  });
}, 120_000);

test("sync 同一轮内更新标题并重开时保留新标题；候选集不再包含的未测假设退出为 out_of_scope，重新出现时重开，已确认结论不受影响", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host));
    const refuted = await readyReview(f, { criteria: CRITERIA, assignment: await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: { ...hypothesisBinding, hypothesisNodeIds: [SSRF.nodeId], hypothesisCriterionItemIds: ["criterion:2"] } }) });
    await applyStopDecision(f, refuted, ["verified", "blocked"]);
    expect((await hypothesis(f, SSRF.nodeId)).status).toBe("refuted_with_boundary");
    // 范围推进与更名落在同一轮 sync：重开后的行必须带新标题
    const advanced = `${refuted.report.scopeRevision.id}:advanced`;
    const renamed = { ...SSRF, title: "SSRF 探测内网（更名）" };
    expect(await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { scopeRevision: advanced, candidates: [SQLI, renamed], candidateDigest: digest([SQLI, renamed]) }))).toMatchObject({ mutated: true, updatedNodeIds: [SSRF.nodeId], reopenedNodeIds: [SSRF.nodeId] });
    expect(await hypothesis(f, SSRF.nodeId)).toMatchObject({ status: "untested", title: renamed.title });

    // 候选集不再包含从未派发的 untested 假设：退出当前威胁模型，不再抬高 untested 收敛计数，也不能再被派发
    expect(await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { scopeRevision: advanced, candidates: [renamed], candidateDigest: digest([renamed]) }))).toMatchObject({ mutated: true, descopedNodeIds: [SQLI.nodeId] });
    expect(await hypothesis(f, SQLI.nodeId)).toMatchObject({ status: "out_of_scope", activeAssignmentIds: [] });
    expect((await f.dispatch("eb.hypothesis.query", f.host, { engagementId: f.engagementId })).closure).toEqual({ untested: 1, verifying: 0, confirmed: 0, refutedWithBoundary: 0, outOfScope: 1 });
    await expect(createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: { ...hypothesisBinding, hypothesisNodeIds: [SQLI.nodeId], hypothesisCriterionItemIds: ["criterion:1"] } })).rejects.toMatchObject({ code: "conflict" });

    // 候选重新出现：重开为 untested
    expect(await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { scopeRevision: advanced, candidates: [SQLI, renamed], candidateDigest: digest([SQLI, renamed]) }))).toMatchObject({ mutated: true, reopenedNodeIds: [SQLI.nodeId] });
    expect((await hypothesis(f, SQLI.nodeId)).status).toBe("untested");

    // 已确认的结论不随候选集退出而改写
    const confirmed = await readyReview(f, { criteria: CRITERIA, assignment: await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: { ...hypothesisBinding, hypothesisNodeIds: [SQLI.nodeId], hypothesisCriterionItemIds: ["criterion:1"] } }) });
    await applyStopDecision(f, confirmed, ["verified", "verified"]);
    expect((await hypothesis(f, SQLI.nodeId)).status).toBe("confirmed");
    expect(await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host, { scopeRevision: advanced, candidates: [renamed], candidateDigest: digest([renamed]) }))).toMatchObject({ mutated: false, descopedNodeIds: [] });
    expect((await hypothesis(f, SQLI.nodeId)).status).toBe("confirmed");
  });
}, 120_000);

test("自愈按分派逐个移除：verifying 行只移除已不再执行的活动分派，仍在执行的分派保持绑定", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host));
    const live = await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: { ...hypothesisBinding, hypothesisNodeIds: [SQLI.nodeId], hypothesisCriterionItemIds: ["criterion:1"] } });
    const finished = await createEbAssignment(f, { acceptanceCriteria: CRITERIA });
    // 漏释放兜底：同一假设行同时挂着一条仍在执行与一条已取消的分派
    await f.driver.run("UPDATE eb_assignments SET phase='cancelled' WHERE engagement_id=? AND assignment_id=?", f.engagementId, finished.assignmentId);
    await f.driver.run("UPDATE eb_threat_hypotheses SET active_assignment_ids=? WHERE engagement_id=? AND node_id=?", JSON.stringify([live.assignmentId, finished.assignmentId]), f.engagementId, SQLI.nodeId);
    expect(await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host))).toMatchObject({ mutated: true, releasedNodeIds: [SQLI.nodeId] });
    expect(await hypothesis(f, SQLI.nodeId)).toMatchObject({ status: "verifying", activeAssignmentIds: [live.assignmentId] });
  });
}, 60_000);

test("审结结果没有任何绑定验收项时释放分派，终态分派不得滞留在 active_assignment_ids", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    await f.dispatch("eb.hypothesis.sync", f.host, syncRequest(f, f.host));
    const r = await readyReview(f, { criteria: CRITERIA, assignment: await createEbAssignment(f, { acceptanceCriteria: CRITERIA, manifestPatch: hypothesisBinding }) });
    const { applyHypothesisReviewOutcome } = await import("@taric/core");
    expect(await applyHypothesisReviewOutcome(f.driver, f.engagementId, { assignmentId: r.snapshot.assignmentId, scopeRevision: r.report.scopeRevision.id }, hypothesisBinding, [], [])).toEqual(SORTED_NODE_IDS);
    for (const node of [SQLI.nodeId, SSRF.nodeId]) {
      expect(await hypothesis(f, node)).toMatchObject({ status: "untested", activeAssignmentIds: [] });
    }
  });
}, 60_000);
