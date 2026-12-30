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
        root: `${f.contentRoot}/init-session-${i}`,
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
        root: `${f.contentRoot}/mutated-session-${i}`,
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
        root: `${f.contentRoot}/cold-session-${i}`,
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
