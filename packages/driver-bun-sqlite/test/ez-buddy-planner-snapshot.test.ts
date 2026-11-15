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
