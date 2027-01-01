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
