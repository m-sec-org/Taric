import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";

test("候选独立消费者按revision领取、阶段化并原子处置", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const source = {
      ref: workbench.artifact.content_ref,
      hash: `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`,
      watermark: workbench.artifact.version,
      visibility: "shared",
      assignmentId: null,
    };
    const intake = await fixture.dispatch("eb.candidate.intake", workbench.host, {
      requestId: "候选消费请求", engagementId: workbench.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:消费", sourceRefs: [source], sourceWatermark: source.watermark,
      createdAt: "2026-11-20T00:00:00.000Z", expiresAt: "2099-11-20T00:00:00.000Z",
      consumerKind: "planner", policyRevision: "候选策略:消费",
    });
    expect(await fixture.dispatch("eb.candidate.get", workbench.host, { engagementId: workbench.engagementId, candidateId: "候选:消费" })).toMatchObject({
      candidateId: "候选:消费", intakeSequence: 1, revision: 1, trustState: "not_requested",
      scopeDisposition: { kind: "unresolved" }, consumerState: "pending", consumerJobId: null, canonicalRef: null,
    });

    const authorization = await workbench.call("eb.processing.authorize", { ...workbench.authorizationInput, sourceRefs: [source.ref] });
    const input = { candidateId: "候选:消费", intakeSequence: intake.intakeSequence, consumerKind: "planner", policyRevision: "候选策略:消费" };
    const job = await fixture.dispatch("eb.job.enqueue", workbench.host, {
      engagementId: workbench.engagementId, requestId: uuidv7(), kind: "planner", input, inputDigest: digest(input),
      processingAuthorizationRef: authorization.processingAuthorizationRef, budget: workbench.budget,
    });
    const execution = await fixture.dispatch("eb.job.claim", workbench.host, { engagementId: workbench.engagementId, jobId: job.jobId });
    const claim = { engagementId: workbench.engagementId, candidateId: "候选:消费", expectedRevision: 1, execution, inputDigest: digest(input) };
    const running = await fixture.dispatch("eb.candidate.claim", workbench.host, claim);
    expect(running).toMatchObject({ revision: 2, trustState: "pending", consumerState: "running", consumerJobId: job.jobId, processingAuthorizationRef: authorization.processingAuthorizationRef });
    await expect(fixture.dispatch("eb.candidate.claim", workbench.host, { ...claim, expectedRevision: 2 })).resolves.toEqual(running);
    await expect(fixture.dispatch("eb.candidate.claim", workbench.host, { ...claim, expectedRevision: 2, execution: { ...execution, fence: { ...execution.fence, generation: execution.fence.generation + 1 } } })).rejects.toMatchObject({ code: "stale_version" });

    const stageRequest = {
      ...claim, requestId: "候选阶段请求", expectedRevision: 2, proposalId: "提案:一", policyDigest: digest({ proposal: "一" }),
    };
    const staged = await fixture.dispatch("eb.candidate.stage", workbench.host, stageRequest);
    expect(staged).toMatchObject({ revision: 3, trustState: "reviewing", consumerState: "running" });
    await expect(fixture.dispatch("eb.candidate.stage", workbench.host, {
      ...claim, requestId: "候选阶段旧请求", expectedRevision: 2, proposalId: "提案:二", policyDigest: digest({ proposal: "二" }),
    })).rejects.toMatchObject({ code: "stale_version" });

    const assignment = await createPlannerAssignment(fixture, workbench);
    const resolveRequest = {
      ...claim, requestId: "候选处置请求", expectedRevision: 3, decision: "admit", proposalId: "提案:一",
      policyDigest: digest({ proposal: "一" }), evidenceSnapshotHash: digest({ evidence: source.ref }),
      expectedBaseVersion: assignment.revision, targetId: assignment.assignmentId, inputHash: digest(input),
      reviewRefs: [source.ref], reason: "候选对应真实分派",
    };
    const resolved = await fixture.dispatch("eb.candidate.resolve", workbench.host, resolveRequest);
    expect(resolved).toMatchObject({
      revision: 4, trustState: "admitted", consumerState: "completed",
      scopeDisposition: { kind: "assigned", assignmentId: assignment.assignmentId, authorizationRef: "提案:一" },
    });
    await expect(fixture.dispatch("eb.candidate.barrier", workbench.host, {
      engagementId: workbench.engagementId, executionGeneration: control.executionGeneration, expectedIntakeWatermark: 1,
    })).resolves.toMatchObject({ dispositionWatermark: 1, unresolvedCount: 0, archiveGapCount: 0 });
    await fixture.dispatch("eb.job.commit", workbench.host, { engagementId: workbench.engagementId, requestId: uuidv7(), execution, result: { completed: true } });
    const beforeReplay = await fixture.driver.all("SELECT * FROM eb_candidates");
    await expect(fixture.dispatch("eb.candidate.stage", workbench.host, stageRequest)).resolves.toEqual(staged);
    await expect(fixture.dispatch("eb.candidate.resolve", workbench.host, resolveRequest)).resolves.toEqual(resolved);
    expect(await fixture.driver.all("SELECT * FROM eb_candidates")).toEqual(beforeReplay);
  });
});

test("到期候选显式退役且晚到消费者不能复活", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const source = {
      ref: workbench.artifact.content_ref,
      hash: `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`,
      watermark: workbench.artifact.version,
      visibility: "shared",
      assignmentId: null,
    };
    const expiresAt = new Date(Date.parse(await fixture.driver.now()) + 60_000).toISOString();
    await fixture.dispatch("eb.candidate.intake", workbench.host, {
      requestId: "候选到期请求", engagementId: workbench.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:到期", sourceRefs: [source], sourceWatermark: source.watermark,
      createdAt: "2026-11-20T00:00:00.000Z", expiresAt, consumerKind: "planner", policyRevision: "候选策略:到期",
    });
    fixture.setClock(new Date(Date.parse(expiresAt) + 1).toISOString());
    const expired = await fixture.dispatch("eb.candidate.expire", workbench.host, {
      engagementId: workbench.engagementId, candidateId: "候选:到期", expectedRevision: 1, requestId: "候选退役请求",
    });
    expect(expired).toMatchObject({ revision: 2, trustState: "retired_expired", consumerState: "completed", retirementReason: "expires_at已到期" });
    await expect(fixture.dispatch("eb.candidate.expire", workbench.host, {
      engagementId: workbench.engagementId, candidateId: "候选:到期", expectedRevision: 1, requestId: "候选退役请求",
    })).resolves.toEqual(expired);
    await expect(fixture.dispatch("eb.candidate.get", workbench.host, { engagementId: workbench.engagementId, candidateId: "候选:到期" })).resolves.toMatchObject({ trustState: "retired_expired" });
    await expect(fixture.dispatch("eb.candidate.barrier", workbench.host, {
      engagementId: workbench.engagementId, executionGeneration: control.executionGeneration, expectedIntakeWatermark: 1,
    })).resolves.toMatchObject({ dispositionWatermark: 1, unresolvedCount: 0 });
  });
});

test("操作员可以显式处置候选范围且不伪造信任准入", async () => {
  await withEbAuthority(async (fixture) => {
    const workbench = await preparePlannerWorkbench(fixture);
    const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
    const source = {
      ref: workbench.artifact.content_ref,
      hash: `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`,
      watermark: workbench.artifact.version,
      visibility: "shared",
      assignmentId: null,
    };
    await fixture.dispatch("eb.candidate.intake", workbench.host, {
      requestId: "候选处置请求:范围", engagementId: workbench.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:范围", sourceRefs: [source], sourceWatermark: source.watermark,
      createdAt: "2026-11-20T00:00:00.000Z", expiresAt: "2099-11-20T00:00:00.000Z", consumerKind: "planner", policyRevision: "候选策略:范围",
    });
    const disposed = await fixture.dispatch("eb.candidate.dispose", workbench.actor, {
      engagementId: workbench.engagementId, candidateId: "候选:范围", expectedRevision: 1, requestId: "候选范围处置",
      disposition: { kind: "excluded", reason: "不在当前范围", authorizationRef: "操作员决定:一", limitationRef: "限制:一" },
    });
    expect(disposed).toMatchObject({ revision: 2, trustState: "not_requested", consumerState: "completed", scopeDisposition: { kind: "excluded" } });
    await expect(fixture.dispatch("eb.candidate.barrier", workbench.host, {
      engagementId: workbench.engagementId, executionGeneration: control.executionGeneration, expectedIntakeWatermark: 1,
    })).resolves.toMatchObject({ dispositionWatermark: 1, unresolvedCount: 0 });
  });
});

for (const phase of ["claim", "running_claim", "stage", "resolve"] as const) {
  for (const scenario of ["候选标识", "接收序号", "消费者类别", "策略修订", "任务类别", "批准缺来源", "批准哈希", "授权绑定"] as const) {
    if (phase === "claim" && scenario === "授权绑定") continue;
    test(`候选 ${phase} 拒绝${scenario}不符且保持候选与屏障`, async () => {
      await withEbAuthority(async (fixture) => {
        const workbench = await preparePlannerWorkbench(fixture);
        const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
        const source = { ref: workbench.artifact.content_ref, hash: `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`, watermark: workbench.artifact.version, visibility: "shared", assignmentId: null };
        await fixture.dispatch("eb.candidate.intake", workbench.host, {
          requestId: uuidv7(), engagementId: workbench.engagementId, executionGeneration: control.executionGeneration,
          candidateId: "候选:绑定", sourceRefs: [source], sourceWatermark: source.watermark,
          createdAt: "2026-11-20T00:00:00.000Z", expiresAt: "2099-11-20T00:00:00.000Z", consumerKind: "planner", policyRevision: "策略:绑定",
        });
        const input = { candidateId: "候选:绑定", intakeSequence: 1, consumerKind: "planner", policyRevision: "策略:绑定",
          ...(scenario === "候选标识" ? { candidateId: "候选:其他" } : {}),
          ...(scenario === "接收序号" ? { intakeSequence: 2 } : {}),
          ...(scenario === "消费者类别" ? { consumerKind: "evidence_admission" } : {}),
          ...(scenario === "策略修订" ? { policyRevision: "策略:其他" } : {}),
        };
        const kind = scenario === "任务类别" ? "review" : "planner";
        const authorization = await workbench.call("eb.processing.authorize", {
          requestId: uuidv7(), roles: [kind === "review" ? "reviewer" : "planner"], sourceRefs: scenario === "批准缺来源" ? [] : [source.ref],
          expiresAt: workbench.plan.plan.budgets.deadlineAt, budget: workbench.budget,
          policyDigest: digest({ policy: "候选绑定" }), approvalRef: "测试批准模型",
        });
        const job = await fixture.dispatch("eb.job.enqueue", workbench.host, {
          engagementId: workbench.engagementId, requestId: uuidv7(), kind, input, inputDigest: digest(input),
          processingAuthorizationRef: authorization.processingAuthorizationRef, budget: workbench.budget,
        });
        const execution = await fixture.dispatch("eb.job.claim", workbench.host, { engagementId: workbench.engagementId, jobId: job.jobId });
        if (scenario === "批准哈希") await fixture.driver.run("UPDATE eb_processing_authorizations SET source_hashes=? WHERE authorization_ref=?", JSON.stringify({ [source.ref]: `sha256:${"0".repeat(64)}` }), authorization.processingAuthorizationRef);
        // 构造已持久的旧消费责任，确保阶段及快捷分支也独立执行领域守卫。
        if (phase !== "claim") await fixture.driver.run("UPDATE eb_candidates SET consumer_state='running',consumer_job_id=?,processing_authorization_ref=? WHERE candidate_id=?", job.jobId, scenario === "授权绑定" ? "其他授权" : authorization.processingAuthorizationRef, "候选:绑定");
        const get = () => fixture.dispatch("eb.candidate.get", workbench.host, { engagementId: workbench.engagementId, candidateId: "候选:绑定" });
        const barrier = () => fixture.dispatch("eb.candidate.barrier", workbench.host, { engagementId: workbench.engagementId, executionGeneration: control.executionGeneration, expectedIntakeWatermark: 1 });
        const before = await get();
        const beforeBarrier = await barrier();
        const request = { engagementId: workbench.engagementId, candidateId: "候选:绑定", expectedRevision: 1, execution, inputDigest: digest(input) };
        const operation = phase === "running_claim" ? "claim" : phase;
        const body = operation === "claim" ? request : operation === "stage" ? { ...request, requestId: uuidv7(), proposalId: "提案", policyDigest: digest({ policy: "处置" }) }
          : { ...request, requestId: uuidv7(), decision: "reject", proposalId: "提案", policyDigest: digest({ policy: "处置" }), evidenceSnapshotHash: digest({ source: source.ref }), expectedBaseVersion: 1, targetId: "未使用", inputHash: digest(input), reviewRefs: [source.ref], reason: "仅验证责任" };
        await expect(fixture.dispatch(`eb.candidate.${operation}`, workbench.host, body)).rejects.toMatchObject({ code: "authorization_error" });
        expect(await get()).toEqual(before);
        expect(await barrier()).toEqual(beforeBarrier);
        expect(await fixture.driver.all("SELECT * FROM eb_authority_requests WHERE operation IN ('eb.candidate.stage','eb.candidate.resolve')")).toEqual([]);
      });
    });
  }
}

for (const consumerKind of ["planner", "evidence_admission"] as const) {
  test(`固定来源的 ${consumerKind} 候选可领取并处置`, async () => {
    await withEbAuthority(async (fixture) => {
      const workbench = await preparePlannerWorkbench(fixture);
      const control = await fixture.dispatch("eb.authority.query", workbench.host, { engagementId: workbench.engagementId });
      const input = { candidateId: "候选:正式来源", intakeSequence: 1, consumerKind, policyRevision: "正式来源策略" };
      await fixture.dispatch("eb.candidate.intake", workbench.host, {
        candidateId: input.candidateId, consumerKind, policyRevision: input.policyRevision, engagementId: workbench.engagementId, requestId: uuidv7(), executionGeneration: control.executionGeneration,
        sourceRefs: [{ ref: workbench.artifact.content_ref, hash: `sha256:${createHash("sha256").update(workbench.bytes).digest("hex")}`, watermark: workbench.artifact.version, visibility: "shared", assignmentId: null }], sourceWatermark: workbench.artifact.version, createdAt: "2026-11-20T00:00:00.000Z", expiresAt: "2099-11-20T00:00:00.000Z",
      });
      const authorization = await workbench.call("eb.processing.authorize", {
        requestId: uuidv7(), roles: [consumerKind === "planner" ? "planner" : "reviewer"], sourceRefs: [workbench.artifact.content_ref],
        expiresAt: workbench.plan.plan.budgets.deadlineAt, budget: workbench.budget,
        policyDigest: digest({ policy: "正式来源" }), approvalRef: "测试批准模型",
      });
      const job = await fixture.dispatch("eb.job.enqueue", workbench.host, {
        engagementId: workbench.engagementId, requestId: uuidv7(), kind: consumerKind === "planner" ? "planner" : "review", input, inputDigest: digest(input),
        processingAuthorizationRef: authorization.processingAuthorizationRef, budget: workbench.budget,
      });
      const execution = await fixture.dispatch("eb.job.claim", workbench.host, { engagementId: workbench.engagementId, jobId: job.jobId });
      // 宿主进程内候选消费作业无物理 Worker，即使 launch_gate='open' 也不得写入 launch effect，避免提交后永久触发 unresolved_execution。
      const launchEffects = await fixture.driver.all("SELECT * FROM eb_runtime_effects WHERE run_id=? AND kind='launch'", execution.fence.runId);
      expect(launchEffects).toEqual([]);
      const request = { engagementId: workbench.engagementId, candidateId: input.candidateId, expectedRevision: 1, execution, inputDigest: digest(input) };
      await expect(fixture.dispatch("eb.candidate.claim", workbench.host, request)).resolves.toMatchObject({ consumerState: "running", revision: 2 });
      await expect(fixture.dispatch("eb.candidate.resolve", workbench.host, { ...request, expectedRevision: 2, requestId: uuidv7(), decision: "reject", proposalId: "正式来源决定", policyDigest: digest({ policy: "独立处置摘要" }), evidenceSnapshotHash: digest({}), expectedBaseVersion: 1, targetId: "未使用", inputHash: digest(input), reviewRefs: [], reason: "已人工排除" })).resolves.toMatchObject({ revision: 3, consumerState: "completed", trustState: "rejected" });
      await fixture.dispatch("eb.job.commit", workbench.host, { engagementId: workbench.engagementId, requestId: uuidv7(), execution, result: { completed: true } });
      const plannerAuth = await workbench.call("eb.processing.authorize", workbench.authorizationInput);
      const tick = await fixture.dispatch("eb.planner.tick", workbench.host, {
        version: "eb.planner.tick/1",
        engagementId: workbench.engagementId, requestId: uuidv7(),
        managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration,
        processingAuthorizationRef: plannerAuth.processingAuthorizationRef, policyDigest: workbench.authorizationInput.policyDigest,
      });
      expect(tick.reason).not.toBe("unresolved_execution");
      expect(tick.outcome).toBe("queued");
    });
  });
}
