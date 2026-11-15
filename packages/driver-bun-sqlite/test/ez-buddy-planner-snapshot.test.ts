import { createPrincipal, uuidv7, digest } from "../../core/dist/index.js";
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
    await expect(f.dispatch("eb.planner.snapshot", p.host, req)).rejects.toBeDefined();
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=?", p.engagementId)).toEqual({ count: 0 });
  });
});

test("唯一决定合同接受所有种类并拒绝重复业务目标", async () => {
  const { validateContract } = await import("../../core/dist/index.js");
  const base = { version: 1, requestId: "决定一", engagementId: uuidv7(), expectedRevision: 0, snapshotDigest: digest({}), scopeRevision: uuidv7(), planRevision: uuidv7(), policyDigest: digest({}), reason: "等待真实前提" };
  for (const kind of ["dispatch", "continue", "stop", "hold", "pause_project", "seal_ready"]) {
    const targets = ["dispatch", "continue", "stop"].includes(kind) ? [{ assetId: "资产一", testItemIds: ["测试一"], ...(kind === "dispatch" ? {} : { assignmentId: "分派一" }) }] : [];
    expect(() => validateContract("plannerDecision", { ...base, kind, targets })).not.toThrow();
  }
  expect(() => validateContract("plannerDecision", { ...base, kind: "dispatch", targets: [{ assetId: "资产一", testItemIds: ["测试一"] }, { assetId: "资产一", testItemIds: ["测试二"] }] })).toThrow();
});
