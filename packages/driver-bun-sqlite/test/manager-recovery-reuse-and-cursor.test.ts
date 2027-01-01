import { expect, test } from "bun:test";
import { digest, uuidv7 } from "../../core/dist/index.js";
import {
  completeEbRecovery,
  readyEbAuthority,
  signedReceipt,
  withEbAuthority,
} from "../../core/test/helpers/ez-buddy.mjs";

test("launch_gate=open 稳态下 20 次 recovery.query 穿插无关 events/roster/collab_board 噪声仅创建 1 份快照（零写放大）", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    await f.driver.run("DELETE FROM eb_manager_recovery_items");
    await f.driver.run("DELETE FROM eb_manager_recovery_snapshots");

    const seenSeqs = new Set<number>();
    const seenIds = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      // 11 个恢复域之外的高频写入（roster / collab_board / 通用审计事件）不得使稳态快照失效
      await f.dispatch("eb.roster.upsert", f.host, {
        engagementId: f.engagementId,
        requestId: uuidv7(),
        name: `noise-worker-${i}`,
        roleKind: "solver",
        state: "queued",
        workGroupId: "wg-noise",
        assignmentId: null,
        currentNodeId: null,
        modelProfileRef: null,
        expectedRevision: 0,
      });
      await f.dispatch("eb.collab.board.append", f.host, {
        engagementId: f.engagementId,
        requestId: uuidv7(),
        messageId: uuidv7(),
        kind: "stall_triage",
        authorMember: `noise-worker-${i}`,
        mentions: [],
        workGroupId: "wg-noise",
        assignmentId: null,
        sourceRefs: [digest({ ref: i })],
        trustTier: "authority_system",
        confidence: "system",
        summary: `噪声简报-${i}`,
        correlationId: `corr-${i}`,
        hopCount: 0,
        payloadDigest: digest({ noise: i }),
        createdAt: new Date().toISOString(),
      });

      const page = await f.dispatch("eb.manager.recovery.query", f.host, {
        engagementId: f.engagementId,
        limit: 100,
      });
      expect(page.completeness).toBe("complete");
      seenIds.add(page.snapshotId);
      const row = await f.driver.get<{ snapshot_seq: number }>(
        "SELECT snapshot_seq FROM eb_manager_recovery_snapshots WHERE snapshot_id=?",
        page.snapshotId,
      );
      expect(row).toBeDefined();
      seenSeqs.add(Number(row!.snapshot_seq));
    }

    expect(seenIds.size).toBe(1);
    expect(seenSeqs.size).toBe(1);
    const total = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM eb_manager_recovery_snapshots WHERE engagement_id=? AND principal_id=?",
      f.engagementId,
      f.host.id,
    );
    expect(Number(total?.cnt)).toBe(1);
  });
}, 60_000);

test("双并发读取复用快照互不干扰；9 次真实状态变更淘汰最旧快照后旧游标显式报 invalid_cursor", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    for (let i = 0; i < 3; i += 1) {
      await f.dispatch("artifact.session.bind", f.host, {
        engagement_id: f.engagementId,
        session_id: `init-session-${i}`,
        root: `${f.sessionRoot()}/init-session-${i}`,
        mode: "host-session",
      });
    }
    await f.driver.run("DELETE FROM eb_manager_recovery_items");
    await f.driver.run("DELETE FROM eb_manager_recovery_snapshots");

    const r1Page1 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1 });
    const r2Page1 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1 });
    expect(r1Page1.snapshotId).toBe(r2Page1.snapshotId);
    expect(r1Page1.hasMore).toBe(true);

    // 两个读者交替翻页互不干扰
    const r1Page2 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1, cursor: r1Page1.cursor });
    const r2Page2 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1, cursor: r2Page1.cursor });
    expect(r1Page2.snapshotId).toBe(r1Page1.snapshotId);
    expect(r2Page2.snapshotId).toBe(r1Page1.snapshotId);
    expect(r1Page2.items).toEqual(r2Page2.items);

    // 9 次真实状态变更使最旧快照被滚动裁剪（保留 8 份）
    for (let i = 0; i < 9; i += 1) {
      await f.dispatch("artifact.session.bind", f.host, {
        engagement_id: f.engagementId,
        session_id: `mutated-session-${i}`,
        root: `${f.sessionRoot()}/mutated-session-${i}`,
        mode: "host-session",
      });
      await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    }

    await expect(
      f.dispatch("eb.manager.recovery.query", f.host, {
        engagementId: f.engagementId,
        limit: 1,
        cursor: r1Page1.cursor,
      }),
    ).rejects.toMatchObject({ code: "invalid_cursor" });
  });
}, 60_000);

test("launch_gate=closed 冷恢复屏障完整保留：未耗尽 limit:1 仍拒绝 ready，完整分页后才允许开门", async () => {
  await withEbAuthority(async f => {
    const activated = await f.dispatch("eb.authority.activate", f.host, f.activation());
    for (let i = 0; i < 2; i += 1) {
      await f.dispatch("artifact.session.bind", f.host, {
        engagement_id: f.engagementId,
        session_id: `cold-session-${i}`,
        root: `${f.sessionRoot()}/cold-session-${i}`,
        mode: "host-session",
      });
    }
    const partial = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1 });
    expect(partial.completeness).toBe("partial");
    const context = { engagementId: f.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
    await expect(
      f.dispatch("eb.authority.ready", f.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context) }),
    ).rejects.toMatchObject({ code: "invalid_receipt" });

    await completeEbRecovery(f, f.engagementId, f.host);
    const opened = await f.dispatch("eb.authority.ready", f.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context) });
    expect(opened.revision).toBe(activated.revision + 1);
    expect(await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId })).toMatchObject({ launchGate: "open" });
    expect(digest({ ok: true })).toMatch(/^sha256:/);
  });
});

test("launch_gate=open 下非极值行原地变更（lease_expires_at、publishing->published、identity_hash、next_attempt_at）绝不误命中 change_token", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    // 1. 准备 2 条 artifact_publications：一条 quarantined（字典序最大）+ 一条 publishing
    const now = await f.driver.now();
    await f.driver.run(
      "INSERT INTO artifact_publications(upload_id,engagement_id,session_id,content_ref,phase,body,updated_at) VALUES(?,?,?,?,?,?,?)",
      "pub-1", f.engagementId, "sess-1", "ref-1", "quarantined", "{}", now,
    );
    await f.driver.run(
      "INSERT INTO artifact_publications(upload_id,engagement_id,session_id,content_ref,phase,body,updated_at) VALUES(?,?,?,?,?,?,?)",
      "pub-2", f.engagementId, "sess-1", "ref-2", "publishing", "{}", now,
    );
    // 2. 准备 3 条 work_runs（测试中间行的 lease_expires_at 续租与 checkpointed->blocked 变更）
    for (const [id, lease, status] of [
      ["run-1", "2026-12-30T01:00:00.000Z", "running"],
      ["run-2", "2026-12-30T02:00:00.000Z", "checkpointed"],
      ["run-3", "2026-12-30T09:00:00.000Z", "running"],
    ]) {
      await f.driver.run(
        "INSERT INTO work_runs(run_id,work_item_id,engagement_id,generation,owner_host,owner_agent,lease_expires_at,status,read_seq,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        id, `wi-${id}`, f.engagementId, 1, f.host.id, "eb:solver", lease, status, 1, JSON.stringify({ attempt_ref: `att-${id}`, task_session_ref: `s-${id}`, eb_manager_epoch: 1, eb_recovery_incarnation: "inc" }), now, now,
      );
    }
    // 3. 准备 2 条 eb_jobs（测试非极值行 next_attempt_at 原地更新）
    for (const [id, nextAt] of [
      ["job-1", "2026-12-30T02:00:00.000Z"],
      ["job-2", "2026-12-30T09:00:00.000Z"],
    ]) {
      await f.driver.run(
        "INSERT INTO eb_jobs(job_id,engagement_id,work_item_id,kind,input_digest,input_body,budget_body,status,next_attempt_at) VALUES(?,?,?,?,?,?,?,'queued',?)",
        id, f.engagementId, `wi-${id}`, "solver", digest({ id }), "{}", "{}", nextAt,
      );
    }

    const snap0 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });

    // (a) pub-2 从 publishing -> published（同表已有 quarantined 掩盖 MAX(phase)）
    await f.driver.run("UPDATE artifact_publications SET phase='published' WHERE upload_id='pub-2'");
    const snap1 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snap1.snapshotId).not.toBe(snap0.snapshotId);
    expect(snap1.items.find((i: any) => i.domain === "publication" && i.record.upload_id === "pub-2")?.record.phase).toBe("published");

    // (b) 中间 run-2 续租 lease_expires_at（既非 MIN 也非 MAX）
    await f.driver.run("UPDATE work_runs SET lease_expires_at='2026-12-30T05:00:00.000Z' WHERE run_id='run-2'");
    const snap2 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snap2.snapshotId).not.toBe(snap1.snapshotId);
    expect(snap2.items.find((i: any) => i.domain === "work_run" && i.record.run_id === "run-2")?.record.lease_expires_at).toBe("2026-12-30T05:00:00.000Z");

    // (c) run-2 状态 checkpointed -> blocked
    await f.driver.run("UPDATE work_runs SET status='blocked' WHERE run_id='run-2'");
    const snap3 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snap3.snapshotId).not.toBe(snap2.snapshotId);
    expect(snap3.items.find((i: any) => i.domain === "work_run" && i.record.run_id === "run-2")?.record.status).toBe("blocked");

    // (d) 非极值 job-1 更新 next_attempt_at
    await f.driver.run("UPDATE eb_jobs SET next_attempt_at='2026-12-30T04:00:00.000Z' WHERE job_id='job-1'");
    const snap4 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snap4.snapshotId).not.toBe(snap3.snapshotId);
    expect(snap4.items.find((i: any) => i.domain === "job" && i.record.job_id === "job-1")?.record.next_attempt_at).toBe("2026-12-30T04:00:00.000Z");
  });
});
