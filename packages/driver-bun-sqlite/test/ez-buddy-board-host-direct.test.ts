import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench } from "./helpers/planner.js";

const artifactHash = (value: string | Buffer) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

test("launch_gate 开启时领取 board 作业不写入 eb_runtime_effects，完成后不阻断 planner.tick 与归档", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    expect(control.launchGate).toBe("open");

    const scope = {
      engagementId: workbench.engagementId,
      scopeId: "host-direct-board",
      assignmentId: null,
      executionGeneration: control.executionGeneration,
    };
    await fixture.dispatch("eb.board.open", workbench.host, scope);
    const authorization = await workbench.call("eb.processing.authorize", {
      requestId: uuidv7(),
      roles: ["board"],
      sourceRefs: [workbench.artifact.content_ref],
      expiresAt: workbench.plan.plan.budgets.deadlineAt,
      budget: workbench.budget,
      policyDigest: digest({ policy: "宿主直通看板" }),
      approvalRef: "测试批准模型",
    });
    const jobInput = {
      ...scope,
      baseRevision: 0,
      assignmentRevision: 1,
      eventFrom: 1,
      eventThrough: 1,
      sourceRefs: [{
        ref: workbench.artifact.content_ref,
        hash: artifactHash(workbench.bytes),
        watermark: workbench.artifact.version,
        visibility: "shared",
        assignmentId: null,
      }],
    };
    const job = await fixture.dispatch("eb.job.enqueue", workbench.host, {
      engagementId: workbench.engagementId,
      requestId: uuidv7(),
      kind: "board",
      input: jobInput,
      inputDigest: digest(jobInput),
      processingAuthorizationRef: authorization.processingAuthorizationRef,
      budget: workbench.budget,
    });
    const execution = await fixture.dispatch("eb.job.claim", workbench.host, {
      engagementId: workbench.engagementId,
      jobId: job.jobId,
    });
    expect(execution.kind).toBe("board");

    const effectsAfterClaim = await fixture.driver.all(
      "SELECT * FROM eb_runtime_effects WHERE run_id=?",
      execution.fence.runId,
    );
    expect(effectsAfterClaim).toHaveLength(0);

    const run = await fixture.driver.get(
      "SELECT owner_agent, status FROM work_runs WHERE run_id=?",
      execution.fence.runId,
    );
    expect(run).toMatchObject({ owner_agent: "eb:board", status: "claimed" });

    const saved = await fixture.dispatch("eb.board.patch", workbench.host, {
      ...scope,
      requestId: uuidv7(),
      baseRevision: 0,
      assignmentRevision: 1,
      eventFrom: 1,
      eventThrough: 1,
      inputDigest: digest(execution.input),
      fence: execution.fence,
      proposal: { mode: "NO_CHANGE", changes: [] },
    });
    expect(saved).toMatchObject({ ...scope, revision: 1, processedWatermark: 1 });

    expect(
      await fixture.driver.all("SELECT * FROM eb_runtime_effects WHERE engagement_id=?", workbench.engagementId),
    ).toHaveLength(0);
    expect(
      await fixture.driver.get("SELECT status, active_run_ref FROM eb_jobs WHERE job_id=?", job.jobId),
    ).toMatchObject({ status: "completed", active_run_ref: null });
    expect(
      await fixture.driver.get("SELECT status FROM work_runs WHERE run_id=?", execution.fence.runId),
    ).toMatchObject({ status: "completed" });

    const plannerAuth = await workbench.call("eb.processing.authorize", workbench.authorizationInput);
    const latestControl = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const tick = await fixture.dispatch("eb.planner.tick", workbench.host, {
      version: "eb.planner.tick/1",
      engagementId: workbench.engagementId,
      requestId: uuidv7(),
      managerEpoch: latestControl.managerEpoch,
      recoveryIncarnation: latestControl.recoveryIncarnation,
      executionGeneration: latestControl.executionGeneration,
      processingAuthorizationRef: plannerAuth.processingAuthorizationRef,
      policyDigest: workbench.authorizationInput.policyDigest,
    });
    expect(tick.outcome).toBe("queued");
  });
});
