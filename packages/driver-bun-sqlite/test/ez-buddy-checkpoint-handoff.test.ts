import { expect, test } from "bun:test";
import { digest, uuidv7 } from "@taric/core";
import { createHash } from "node:crypto";
import { currentEbManager, physicalProof, signEbPhysical, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import { PLANNER_SYSTEM } from "./helpers/planner-decision.js";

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

function checkpointContent(adapterManifest: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  return {
    source_read_seq: 0, completed_steps: ["步骤:一"], next_steps: ["继续"], observation_refs: [], evidence_refs: [], negative_results: [], unresolved_work: [],
    host_decision_refs: [], external_action_state: "none", budget: {}, draft_refs: [], handoff_refs: [], action_refs: [], tool_result_refs: [],
    context_manifest: { read_seq: 0, context_snapshot_id: uuidv7(), builder_version: "ez-buddy-checkpoint/1", adapter_manifest: adapterManifest },
    ...overrides,
  };
}

async function setupSolver(f) {
  const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM) });
  const assignment = await createPlannerAssignment(f, p);
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
  return { p, assignment, execution, fence: execution.fence as Record<string, unknown> };
}

test("eb.checkpoint.commit 落盘并可用 eb.checkpoint.latest 回读完整摘要", async () => {
  await withEbAuthority(async f => {
    const { p, fence } = await setupSolver(f);
    const saved = await f.dispatch("eb.checkpoint.commit", p.host, { engagementId: p.engagementId, runId: fence.runId, generation: fence.generation, checkpoint: checkpointContent() });
    expect(saved.checkpoint_id).toBeTruthy();
    const latest = await f.dispatch("eb.checkpoint.latest", p.host, { engagementId: p.engagementId, runId: fence.runId });
    expect(latest).toMatchObject({ found: true, verified: true, runId: fence.runId, checkpointRef: saved.checkpoint_id });
    expect(latest.checkpoint.completed_steps).toEqual(["步骤:一"]);
    expect(latest.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const row = await f.driver.get("SELECT status,checkpoint_id FROM work_runs WHERE run_id=?", fence.runId);
    expect(row).toEqual({ status: "checkpointed", checkpoint_id: saved.checkpoint_id });
  });
});

for (const [label, manifest, pattern] of [
  ["authorization", { authorization: "Bearer 合成" }, /凭据|credential/],
  ["cookie", { cookie: "session=合成" }, /凭据|credential/],
  ["chain_of_thought", { chain_of_thought: "合成" }, /推理|reasoning/],
] as Array<[string, Record<string, unknown>, RegExp]>) {
  test(`eb.checkpoint.commit 拒绝 ${label} 字段`, async () => {
    await withEbAuthority(async f => {
      const { p, fence } = await setupSolver(f);
      await expect(f.dispatch("eb.checkpoint.commit", p.host, { engagementId: p.engagementId, runId: fence.runId, generation: fence.generation, checkpoint: checkpointContent(manifest) })).rejects.toMatchObject({ code: "validation_error", message: expect.stringMatching(pattern) });
    });
  });
}

test("eb.checkpoint.commit 拒绝超过 64 KiB 的检查点", async () => {
  await withEbAuthority(async f => {
    const { p, fence } = await setupSolver(f);
    await expect(f.dispatch("eb.checkpoint.commit", p.host, { engagementId: p.engagementId, runId: fence.runId, generation: fence.generation, checkpoint: checkpointContent({}, { completed_steps: ["x".repeat(65536)] }) })).rejects.toMatchObject({ code: "validation_error", message: expect.stringMatching(/64 KiB|65536/) });
  });
});

test("物理取消即时释放 Solver Job/Assignment，无需等待下一次 tick", async () => {
  await withEbAuthority(async f => {
    const { p, assignment, fence } = await setupSolver(f);
    await 取消Solver执行(f, p.engagementId, p.host, fence);
    expect(await f.driver.get("SELECT status,active_run_ref FROM eb_jobs WHERE job_id=?", assignment.jobId)).toEqual({ status: "failed", active_run_ref: null });
    expect(await f.driver.get("SELECT phase FROM eb_assignments WHERE assignment_id=?", assignment.assignmentId)).toEqual({ phase: "cancelled" });
  });
});

test("eb.run.reclaim 推进 generation 并标注 replan_required，eb.run.relay 派生绑定 predecessorRunId 的接力分派", async () => {
  await withEbAuthority(async f => {
    const { p, assignment, fence } = await setupSolver(f);
    const saved = await f.dispatch("eb.checkpoint.commit", p.host, { engagementId: p.engagementId, runId: fence.runId, generation: fence.generation, checkpoint: checkpointContent() });
    await 取消Solver执行(f, p.engagementId, p.host, fence);
    const manager = await currentEbManager({ ...f, engagementId: p.engagementId });
    const reclaimed = await f.dispatch("eb.run.reclaim", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), runId: fence.runId });
    expect(reclaimed).toMatchObject({ predecessorRunId: fence.runId, generation: Number(fence.generation) + 1, replanRequired: true, checkpointRef: saved.checkpoint_id, decision: "pending" });
    expect(reclaimed.resumeDelta).toMatchObject({ replan_required: true });
    // 前身 Run 终态身份与 checkpoint 保留。
    expect(await f.driver.get("SELECT status,checkpoint_id FROM work_runs WHERE run_id=?", fence.runId)).toEqual({ status: "cancelled", checkpoint_id: saved.checkpoint_id });
    const relayed = await f.dispatch("eb.run.relay", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), predecessorRunId: fence.runId, decision: "relay", reason: "测试接力" });
    expect(relayed).toMatchObject({ decision: "relay", predecessorRunId: fence.runId, checkpointRef: saved.checkpoint_id });
    expect(relayed.successorJobId).not.toBe(assignment.jobId);
    expect(relayed.completedSteps).toEqual(["步骤:一"]);
    const query = await f.dispatch("eb.run.relay.query", p.host, { engagementId: p.engagementId, predecessorRunId: fence.runId });
    expect(query).toMatchObject({ found: true });
    expect(query.record).toMatchObject({ decision: "relay", predecessorRunId: fence.runId, successorJobId: relayed.successorJobId });
    // 接力 Job 可领取且 runId 全新；旧 Run 不复活。
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: relayed.successorJobId });
    expect(execution.fence.runId).not.toBe(fence.runId);
    expect(await f.driver.get("SELECT status FROM work_runs WHERE run_id=?", fence.runId)).toEqual({ status: "cancelled" });
    // 幂等：重复 reclaim 返回同一登记。
    const again = await f.dispatch("eb.run.reclaim", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), runId: fence.runId });
    expect(again.reclaimId).toBe(reclaimed.reclaimId);
  });
});

test("eb.run.relay block 决策保留终态且不创建后继", async () => {
  await withEbAuthority(async f => {
    const { p, fence } = await setupSolver(f);
    await f.dispatch("eb.checkpoint.commit", p.host, { engagementId: p.engagementId, runId: fence.runId, generation: fence.generation, checkpoint: checkpointContent() });
    await 取消Solver执行(f, p.engagementId, p.host, fence);
    const manager = await currentEbManager({ ...f, engagementId: p.engagementId });
    await f.dispatch("eb.run.reclaim", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), runId: fence.runId });
    const blocked = await f.dispatch("eb.run.relay", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), predecessorRunId: fence.runId, decision: "block", reason: "scope_revision_revoked" });
    expect(blocked).toMatchObject({ decision: "blocked" });
    const query = await f.dispatch("eb.run.relay.query", p.host, { engagementId: p.engagementId, predecessorRunId: fence.runId });
    expect(query.record.successorJobId ?? null).toBeNull();
    await expect(f.dispatch("eb.run.relay", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), predecessorRunId: fence.runId, decision: "relay", reason: "迟到" })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("没有物理清理证明或 run 未终态时 eb.run.reclaim 拒绝", async () => {
  await withEbAuthority(async f => {
    const { p, fence } = await setupSolver(f);
    const manager = await currentEbManager({ ...f, engagementId: p.engagementId });
    await expect(f.dispatch("eb.run.reclaim", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), runId: fence.runId })).rejects.toMatchObject({ code: "conflict" });
  });
});


test("eb.run.reclaim resume_delta 超过 500 变更主体时显式 truncated 与总数", async () => {
  await withEbAuthority(async f => {
    const { p, fence } = await setupSolver(f);
    await f.dispatch("eb.checkpoint.commit", p.host, { engagementId: p.engagementId, runId: fence.runId, generation: fence.generation, checkpoint: checkpointContent() });
    await 取消Solver执行(f, p.engagementId, p.host, fence);
    const now = new Date().toISOString();
    let prev = (await f.driver.get("SELECT hash FROM events ORDER BY commit_seq DESC LIMIT 1"))?.hash ?? null;
    for (let i = 0; i < 501; i++) {
      const eventId = uuidv7(), subjectId = `subject-${i}`, payload = {};
      const canonical = JSON.stringify({ event_id: eventId, eventType: "test.reclaim.delta", subjectId, payload, prev_hash: prev, created_at: now });
      const hash = `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
      await f.driver.run("INSERT INTO events(event_id,event_type,subject_id,payload,prev_hash,hash,created_at) VALUES(?,?,?,?,?,?,?)", eventId, "test.reclaim.delta", subjectId, JSON.stringify(payload), prev, hash, now);
      prev = hash;
    }
    const manager = await currentEbManager({ ...f, engagementId: p.engagementId });
    const reclaimed = await f.dispatch("eb.run.reclaim", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), runId: fence.runId });
    expect(reclaimed.resumeDelta.truncated).toBe(true);
    expect(reclaimed.resumeDelta.total_changed_subjects).toBeGreaterThan(500);
    expect(reclaimed.resumeDelta.updated_ids).toHaveLength(500);
  });
});

test("永久 createAssignment 冲突将接力登记为 blocked 而非无限 pending", async () => {
  await withEbAuthority(async f => {
    const { p, assignment, fence } = await setupSolver(f);
    await f.dispatch("eb.checkpoint.commit", p.host, { engagementId: p.engagementId, runId: fence.runId, generation: fence.generation, checkpoint: checkpointContent() });
    await 取消Solver执行(f, p.engagementId, p.host, fence);
    const manager = await currentEbManager({ ...f, engagementId: p.engagementId });
    await f.dispatch("eb.run.reclaim", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), runId: fence.runId });
    // 注入永久授权冲突：前身任务清单引用未被当前范围批准的凭据。
    await f.driver.run("UPDATE eb_assignments SET task_manifest=json_set(task_manifest,'$.credentialRefs',json_array('未批准凭据')) WHERE assignment_id=?", assignment.assignmentId);
    const blocked = await f.dispatch("eb.run.relay", p.host, { ...manager, engagementId: p.engagementId, requestId: uuidv7(), predecessorRunId: fence.runId, decision: "relay", reason: "测试永久冲突" });
    expect(blocked.decision).toBe("blocked");
    expect(String(blocked.reason)).toContain("createAssignment");
    const query = await f.dispatch("eb.run.relay.query", p.host, { engagementId: p.engagementId, predecessorRunId: fence.runId });
    expect(query.record.decision).toBe("blocked");
    expect(query.record.successorJobId ?? null).toBeNull();
  });
});
