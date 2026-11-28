import { expect, test } from "bun:test";
import { digest, uuidv7 } from "@taric/core";
import { currentEbManager, physicalProof, signEbPhysical, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import { PLANNER_SYSTEM, prepareDecisionFor } from "./helpers/planner-decision.js";

async function 取消Solver执行(f, engagementId: string, host: { id: string }, fence: Record<string, unknown>) {
  const manager = await currentEbManager({ ...f, engagementId });
  const effectId = uuidv7();
  await f.dispatch("eb.effect.request", host, { engagementId, requestId: uuidv7(), ...manager, effectId, runId: fence.runId, kind: "stop" as const, fence, mode: "ensure" as const, physicalIdentity: { state: "unbound" as const } });
  const target = { ...manager, engagementId, effectId, runId: fence.runId, fence, kind: "stop" as const };
  const claim = await f.dispatch("eb.effect.claim", host, { ...target, requestId: uuidv7() });
  const proof = await physicalProof({ ...f, engagementId }, { state: "unbound" }, "absent");
  await f.dispatch("eb.effect.ack", host, signEbPhysical("eb.effect.ack", { ...target, requestId: uuidv7(), claimRef: claim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
  await f.dispatch("eb.execution.reconcile", host, signEbPhysical("eb.execution.reconcile", { ...manager, engagementId, requestId: uuidv7(), fence, effectId, claimRef: claim.claimRef, observation: proof, outcome: "cancelled" as const }));
}

test("Solver Run 物理取消后 tick 释放并发槽并关闭分派等待重派", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM) });
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const request = { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const assignment = await createPlannerAssignment(f, p);
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
    await 取消Solver执行(f, p.engagementId, p.host, execution.fence);
    const result = await f.dispatch("eb.planner.tick", p.host, request);
    expect(result).toMatchObject({ outcome: "queued" });
    expect(await f.driver.get("SELECT status,active_run_ref FROM eb_jobs WHERE job_id=?", assignment.jobId)).toEqual({ status: "failed", active_run_ref: null });
    expect(await f.driver.get("SELECT phase FROM eb_assignments WHERE assignment_id=?", assignment.assignmentId)).toEqual({ phase: "cancelled" });
    const latest = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const preflight = await f.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: Number(latest.revision), executionGeneration: Number(latest.executionGeneration) });
    expect(preflight.blockers).not.toContain(`job_incomplete:${assignment.jobId}`);
  });
});

test("同一覆盖单元两次取消后规划派发被重试上限拒绝", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM) });
    for (let round = 0; round < 2; round++) {
      const assignment = await createPlannerAssignment(f, p, 0);
      const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
      await 取消Solver执行(f, p.engagementId, p.host, execution.fence);
    }
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const ticked = await f.dispatch("eb.planner.tick", p.host, { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest });
    expect(ticked.outcome).toBe("queued");
    const prepared = await prepareDecisionFor(f, p, "dispatch", {}, ticked);
    await expect(f.dispatch("eb.planner.commit", p.host, prepared.request)).rejects.toThrow(/重试已达上限/);
  });
});
