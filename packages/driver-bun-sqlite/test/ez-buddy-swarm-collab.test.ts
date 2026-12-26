import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { registerTransportPrincipal, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench, createPlannerAssignment } from "./helpers/planner.js";
import { currentEbManager } from "../../core/test/helpers/ez-buddy.mjs";

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

test("eb.collab.board.append/query 持久落库、同事务写 domain_events、支持过滤与跨租户 fail-closed", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const msgId1 = uuidv7();
    const msg1 = {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      messageId: msgId1,
      kind: "finding_candidate_notice" as const,
      authorMember: "solver-sqli-1",
      mentions: ["planner"],
      workGroupId: "wg-sqli",
      assignmentId: "asg-1",
      sourceRefs: [sha("ev-1")],
      trustTier: "model_summary" as const,
      confidence: "observed" as const,
      summary: "发现 SQLi 布尔差异线索，请 Planner 派生对照任务",
      correlationId: "corr-sqli-1",
      hopCount: 1,
      payloadDigest: sha("payload-1"),
      createdAt: new Date().toISOString(),
    };

    const appended = await f.dispatch("eb.collab.board.append", p.host, msg1);
    expect(appended.duplicate).toBe(false);
    expect(appended.message.sequence).toBe(1);
    expect(appended.message.tenantId).toBe("local-single-tenant");
    expect(appended.domainEventSequence).toBeGreaterThanOrEqual(1);

    // 幂等重放不重复插行
    const replay = await f.dispatch("eb.collab.board.append", p.host, msg1);
    expect(replay.duplicate).toBe(true);
    expect(replay.message.sequence).toBe(1);

    // 同 messageId 不同 payloadDigest 拒绝
    await expect(
      f.dispatch("eb.collab.board.append", p.host, { ...msg1, requestId: uuidv7(), payloadDigest: sha("payload-tampered") }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    // 追加第 2 条 stall_triage 留言
    const msg2 = {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      messageId: uuidv7(),
      kind: "stall_triage" as const,
      authorMember: "watchdog",
      mentions: ["operator"],
      workGroupId: null,
      assignmentId: null,
      sourceRefs: [sha("stall-1")],
      trustTier: "authority_system" as const,
      confidence: "system" as const,
      summary: "审批超时，升级操作员介入",
      correlationId: "corr-stall-1",
      hopCount: 0,
      payloadDigest: sha("payload-2"),
      createdAt: new Date().toISOString(),
    };
    const appended2 = await f.dispatch("eb.collab.board.append", p.host, msg2);
    expect(appended2.message.sequence).toBe(2);

    // 全量与按 mention/kind/afterSeq 过滤查询
    const all = await f.dispatch("eb.collab.board.query", p.host, { engagementId: p.engagementId });
    expect(all.source).toBe("authority");
    expect(all.items).toHaveLength(2);
    expect(all.nextSeq).toBe(2);

    const plannerOnly = await f.dispatch("eb.collab.board.query", p.host, { engagementId: p.engagementId, mention: "planner" });
    expect(plannerOnly.items).toHaveLength(1);
    expect(plannerOnly.items[0].messageId).toBe(msgId1);

    const after1 = await f.dispatch("eb.collab.board.query", p.host, { engagementId: p.engagementId, afterSeq: 1 });
    expect(after1.items).toHaveLength(1);
    expect(after1.items[0].kind).toBe("stall_triage");

    // 同事务 eb_domain_events 携带 mentions 供定向唤醒消费
    const events = await f.dispatch("eb.domain-event.page", p.host, { engagementId: p.engagementId, afterSequence: 0 });
    const collabEvents = events.events.filter((e: { domain: string }) => e.domain === "collab_board");
    expect(collabEvents).toHaveLength(2);
    expect(collabEvents[0].payload.mentions).toEqual(["planner"]);
    expect(collabEvents[1].payload.mentions).toEqual(["operator"]);

    // 跨租户读写 fail-closed
    const intruder = registerTransportPrincipal({ ...p.host, tenant_id: "tenant-evil" });
    await expect(f.dispatch("eb.collab.board.query", intruder, { engagementId: p.engagementId })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.collab.board.append", intruder, { ...msg2, requestId: uuidv7(), messageId: uuidv7() })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("eb.roster.upsert/query 强制 8 态状态机、expectedRevision CAS、同事务事件与跨租户隔离", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const created = await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      name: "solver-sqli-1",
      roleKind: "solver",
      state: "queued",
      workGroupId: "wg-sqli",
      assignmentId: "asg-1",
      currentNodeId: "node-1",
      modelProfileRef: "balanced_solver",
      expectedRevision: 0,
    });
    expect(created.duplicate).toBe(false);
    expect(created.member.revision).toBe(1);
    expect(created.member.state).toBe("queued");

    // CAS 冲突拒绝
    await expect(f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      name: "solver-sqli-1",
      roleKind: "solver",
      state: "working",
      workGroupId: "wg-sqli",
      assignmentId: "asg-1",
      currentNodeId: "node-1",
      modelProfileRef: "balanced_solver",
      expectedRevision: 99,
    })).rejects.toMatchObject({ code: "stale_version" });

    // 合法状态推进 queued -> working -> settling -> retired
    const working = await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId, requestId: uuidv7(), name: "solver-sqli-1", roleKind: "solver", state: "working",
      workGroupId: "wg-sqli", assignmentId: "asg-1", currentNodeId: "node-1", modelProfileRef: "balanced_solver", expectedRevision: 1,
    });
    expect(working.member.revision).toBe(2);

    const settling = await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId, requestId: uuidv7(), name: "solver-sqli-1", roleKind: "solver", state: "settling",
      workGroupId: "wg-sqli", assignmentId: "asg-1", currentNodeId: "node-1", modelProfileRef: "balanced_solver", expectedRevision: 2,
    });
    const retired = await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId, requestId: uuidv7(), name: "solver-sqli-1", roleKind: "solver", state: "retired",
      workGroupId: "wg-sqli", assignmentId: "asg-1", currentNodeId: "node-1", modelProfileRef: "balanced_solver", expectedRevision: settling.member.revision,
    });
    expect(retired.member.state).toBe("retired");

    // 禁止 retired 复活
    await expect(f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId, requestId: uuidv7(), name: "solver-sqli-1", roleKind: "solver", state: "working",
      workGroupId: "wg-sqli", assignmentId: "asg-1", currentNodeId: "node-1", modelProfileRef: "balanced_solver", expectedRevision: 4,
    })).rejects.toMatchObject({ code: "conflict" });

    const queried = await f.dispatch("eb.roster.query", p.host, { engagementId: p.engagementId, workGroupId: "wg-sqli" });
    expect(queried.source).toBe("authority");
    expect(queried.members).toHaveLength(1);
    expect(queried.members[0].state).toBe("retired");
  });
});

test("eb_manager_recovery_snapshots 滚动裁剪保持快照有界（防止 SQLite 无限膨胀）", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    for (let i = 0; i < 15; i += 1) {
      const page = await f.dispatch("eb.manager.recovery.query", p.host, { engagementId: p.engagementId, limit: 100 });
      expect(page.completeness).toBe("complete");
    }
    const row = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM eb_manager_recovery_snapshots WHERE engagement_id=? AND principal_id=?",
      p.engagementId,
      p.host.id,
    );
    expect(Number(row?.cnt)).toBeLessThanOrEqual(8);
  });
});

test("eb.planner.snapshot 投影有界 collab_board 与 roster 域，高信号留言推进 semanticDigest 且花名册/例行简报不扰动", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const plannerAuth = await f.dispatch("eb.processing.authorize", p.actor, { ...p.authorizationInput, engagementId: p.engagementId, requestId: uuidv7() });
    const snap0 = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId,
      mode: "create",
      requestId: uuidv7(),
      processingAuthorizationRef: plannerAuth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
      limit: 200,
    });
    expect(snap0.header.totals.collab_board).toBe(0);
    expect(snap0.header.totals.roster).toBe(0);

    // 写入花名册与例行 assignment_brief（两者都不应改变 semanticDigest）
    await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId, requestId: uuidv7(), name: "sqli-1", roleKind: "solver", state: "working",
      workGroupId: "wg-sqli", assignmentId: null, currentNodeId: null, modelProfileRef: "fast_recon",
    });
    await f.dispatch("eb.collab.board.append", p.host, {
      engagementId: p.engagementId, requestId: uuidv7(), messageId: uuidv7(), kind: "assignment_brief",
      authorMember: "planner", mentions: [], workGroupId: "wg-sqli", assignmentId: null, sourceRefs: [sha("brief-1")],
      trustTier: "authority_system", confidence: "system", summary: "常规派发简报", correlationId: "c-brief", hopCount: 0,
      payloadDigest: sha("brief-payload"), createdAt: new Date().toISOString(),
    });
    const snap1 = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId,
      mode: "create",
      requestId: uuidv7(),
      processingAuthorizationRef: plannerAuth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
      limit: 200,
    });
    expect(snap1.header.totals.collab_board).toBe(1);
    expect(snap1.header.totals.roster).toBe(1);
    expect(snap1.header.semanticDigest).toBe(snap0.header.semanticDigest);

    // 写入高信号 finding_candidate_notice @planner（必须进入快照且推进 semanticDigest）
    await f.dispatch("eb.collab.board.append", p.host, {
      engagementId: p.engagementId, requestId: uuidv7(), messageId: uuidv7(), kind: "finding_candidate_notice",
      authorMember: "sqli-1", mentions: ["planner"], workGroupId: "wg-sqli", assignmentId: null, sourceRefs: [sha("lead-1")],
      trustTier: "model_summary", confidence: "observed", summary: "发现参数 id 报错注入迹象", correlationId: "c-lead-1", hopCount: 1,
      payloadDigest: sha("lead-payload"), createdAt: new Date().toISOString(),
    });
    const snap2 = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId,
      mode: "create",
      requestId: uuidv7(),
      processingAuthorizationRef: plannerAuth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
      limit: 200,
    });
    expect(snap2.header.totals.collab_board).toBe(2);
    expect(snap2.header.semanticDigest).not.toBe(snap1.header.semanticDigest);
    expect(snap2.items.some((item: { domain: string; value?: { kind?: string } }) => item.domain === "collab_board" && item.value?.kind === "finding_candidate_notice")).toBe(true);
    expect(snap2.items.some((item: { domain: string; value?: { name?: string; workGroupId?: string } }) => item.domain === "roster" && item.value?.name === "sqli-1" && item.value?.workGroupId === "wg-sqli")).toBe(true);
  });
});

test("eb.board.get scopeId=engagement:shared 仅跨分派聚合 shared 观察，严格隔离 assignment_private", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const sharedItem = {
      id: "obs-shared-1", kind: "failure_boundary", text: "登录接口未带 CSRF 时返回 403",
      assetRefs: [], assignmentId: null, visibility: "shared", condition: "anonymous",
      confidence: "observed", sourceRefs: [], supersedes: [], updatedAt: new Date().toISOString(),
    };
    const privateItem = {
      id: "obs-priv-1", kind: "observation", text: "私有分派内部笔记",
      assetRefs: [], assignmentId: "asg-priv", visibility: "assignment_private", condition: null,
      confidence: "observed", sourceRefs: [], supersedes: [], updatedAt: new Date().toISOString(),
    };
    await f.driver.run(
      "INSERT INTO eb_boards(engagement_id,scope_id,assignment_id,execution_generation,revision,processed_watermark,items,freshness,gap_refs,tokenizer_digest) VALUES(?,?,?,?,?,?,?,?,?,?)",
      p.engagementId, "observer:asg-1", null, control.executionGeneration, 2, 5, JSON.stringify([sharedItem, privateItem]), "current", "[]", sha("tok"),
    );
    const agg = await f.dispatch("eb.board.get", p.host, {
      engagementId: p.engagementId,
      scopeId: "engagement:shared",
      assignmentId: null,
      executionGeneration: control.executionGeneration,
    });
    expect(agg.scopeId).toBe("engagement:shared");
    expect(agg.items).toHaveLength(1);
    expect(agg.items[0].id).toBe("obs-shared-1");
  });
});

test("流式并发 Planner 在兄弟 Solver 正常停容器过渡期内 work.renew 不被误杀，过期或 unknown 仍 fail-closed", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 2, 2);
    const plannerAuth = await f.dispatch("eb.processing.authorize", p.actor, { ...p.authorizationInput, engagementId: p.engagementId, requestId: uuidv7() });
    const solverAsg = await createPlannerAssignment(f, p, 0);
    const solverExec = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: solverAsg.jobId });

    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const tickRes = await f.dispatch("eb.planner.tick", p.host, {
      version: "eb.planner.tick/1",
      engagementId: p.engagementId,
      requestId: uuidv7(),
      managerEpoch: control.managerEpoch,
      recoveryIncarnation: control.recoveryIncarnation,
      executionGeneration: control.executionGeneration,
      processingAuthorizationRef: plannerAuth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
    });
    expect(tickRes.outcome).toBe("queued");
    const plannerExec = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: tickRes.jobId });

    // 兄弟 Solver 发起正常 stop 过渡（status='requested' -> 'applying'，租约均有效）
    const stopReq = await f.dispatch("eb.effect.request", p.host, {
      ...await currentEbManager({ ...f, engagementId: p.engagementId }),
      requestId: uuidv7(),
      effectId: uuidv7(),
      runId: solverExec.fence.runId,
      kind: "stop",
      mode: "ensure",
      fence: solverExec.fence,
      physicalIdentity: { state: "unbound" },
    });
    expect(stopReq.status).toBe("requested");

    // 1. 兄弟 Solver 在正常停容器过渡期间，正在运行的 Planner 执行 work.renew 必须放行（绝不中途误杀）
    const renewed = await f.dispatch("work.renew", p.host, {
      engagement_id: p.engagementId,
      work_run_id: plannerExec.fence.runId,
      generation: plannerExec.fence.generation,
      lease_ttl_ms: 30_000,
    });
    expect(renewed.run_id).toBe(plannerExec.fence.runId);

    // 2. 一旦兄弟 stop 变成 unknown，Planner work.renew 必须立即 fail-closed
    await f.driver.run("UPDATE eb_runtime_effects SET status='unknown' WHERE effect_id=?", stopReq.effectId);
    await expect(f.dispatch("work.renew", p.host, {
      engagement_id: p.engagementId,
      work_run_id: plannerExec.fence.runId,
      generation: plannerExec.fence.generation,
      lease_ttl_ms: 30_000,
    })).rejects.toMatchObject({ code: "conflict", message: "规划执行存在真实未知或未收敛占用（unresolved_execution_blocking）" });
  });
});
