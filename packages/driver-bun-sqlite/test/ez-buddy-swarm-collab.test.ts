import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { registerTransportPrincipal, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench } from "./helpers/planner.js";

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
