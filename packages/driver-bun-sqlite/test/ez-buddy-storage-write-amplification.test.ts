import { expect, test } from "bun:test";
import { decodeContextRevisionRow, digest, uuidv7 } from "../../core/dist/index.js";
import { createEbAssignment, enqueueEbJob, readyEbAuthority, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

const EXACT_INSTALL_KEYS = ["digest", "messages", "revision", "sessionId", "sourceWatermark"];
const COMPACT_RECEIPT_KEYS = ["digest", "revision", "sessionId", "sourceWatermark"];

test("context.install 三路径回执精确 5 键、eb_authority_requests 精简落库 4 键且兼容旧 5 键行", async () => {
  await withEbAuthority(async f => {
    await createEbAssignment(f);
    const sessionId = "授权正文";
    const messages = [
      { role: "user", content: [{ type: "text", text: "第一条历史消息" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "第二条回复消息" }], timestamp: 2 },
    ];
    const appended = await f.dispatch("eb.history.append", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId,
      branchId: "main",
      sequence: 1,
      previousHash: null,
      event: { role: "user", text: "第一条历史消息" },
    });

    const req1Id = uuidv7();
    const req1 = {
      engagementId: f.engagementId,
      requestId: req1Id,
      sessionId,
      expectedRevision: 0,
      sourceWatermark: appended.watermark,
      messages,
    };

    // 路径 1：首次安装
    const first = await f.dispatch("eb.context.install", f.host, req1);
    expect(Object.keys(first).sort()).toEqual(EXACT_INSTALL_KEYS);
    expect(first.revision).toBe(1);
    expect(first.sessionId).toBe(sessionId);
    expect(first.sourceWatermark).toBe(appended.watermark);
    expect(first.messages).toEqual(messages);
    expect(digest(first.messages)).toBe(first.digest);

    // 校验 eb_authority_requests.result 仅存 4 键 compactReceipt（不含 messages）
    const row1 = await f.driver.get<{ result: string }>(
      "SELECT result FROM eb_authority_requests WHERE engagement_id=? AND request_id=?",
      f.engagementId,
      req1Id,
    );
    expect(row1).toBeDefined();
    const parsed1 = JSON.parse(row1!.result) as Record<string, unknown>;
    expect(Object.keys(parsed1).sort()).toEqual(COMPACT_RECEIPT_KEYS);
    expect("messages" in parsed1).toBe(false);
    expect(parsed1).toEqual({
      sessionId,
      revision: 1,
      digest: first.digest,
      sourceWatermark: appended.watermark,
    });

    // 校验 eb_context_revisions 已无损压缩存储且仍完整保存 messages（非 delta 格式）
    const revRow = await f.driver.get<{ body: string; body_compressed: Uint8Array | null; storage_encoding: string }>(
      "SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=1",
      f.engagementId,
      sessionId,
    );
    expect(revRow).toBeDefined();
    expect(revRow!.storage_encoding).toBe("gzip");
    expect(revRow!.body).toBe("");
    const revBody = await decodeContextRevisionRow(revRow!) as { messages?: unknown[] };
    expect(revBody.messages).toEqual(messages);

    // 路径 2：同 requestId 幂等重放
    const replay = await f.dispatch("eb.context.install", f.host, req1);
    expect(Object.keys(replay).sort()).toEqual(EXACT_INSTALL_KEYS);
    expect(replay).toEqual(first);
    expect(digest(replay.messages)).toBe(replay.digest);

    // 路径 3：同水位、不同 requestId 短路分支
    const req2Id = uuidv7();
    const shortCircuit = await f.dispatch("eb.context.install", f.host, {
      ...req1,
      requestId: req2Id,
    });
    expect(Object.keys(shortCircuit).sort()).toEqual(EXACT_INSTALL_KEYS);
    expect(shortCircuit).toEqual(first);
    expect(digest(shortCircuit.messages)).toBe(shortCircuit.digest);

    const row2 = await f.driver.get<{ result: string }>(
      "SELECT result FROM eb_authority_requests WHERE engagement_id=? AND request_id=?",
      f.engagementId,
      req2Id,
    );
    expect(row2).toBeDefined();
    const parsed2 = JSON.parse(row2!.result) as Record<string, unknown>;
    expect(Object.keys(parsed2).sort()).toEqual(COMPACT_RECEIPT_KEYS);
    expect("messages" in parsed2).toBe(false);

    // 向后兼容：旧版 eb_authority_requests.result 已包含 messages 键时重放仍返回精确 5 键
    const legacyId = uuidv7();
    const legacyReq = { ...req1, requestId: legacyId };
    await f.driver.run(
      "INSERT INTO eb_authority_requests(engagement_id,request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?,?)",
      f.engagementId,
      legacyId,
      "eb.context.install",
      `${f.host.role}:${f.host.id}`,
      digest(legacyReq),
      JSON.stringify(first),
    );
    const legacyReplay = await f.dispatch("eb.context.install", f.host, legacyReq);
    expect(Object.keys(legacyReplay).sort()).toEqual(EXACT_INSTALL_KEYS);
    expect(legacyReplay).toEqual(first);
    expect(digest(legacyReplay.messages)).toBe(legacyReplay.digest);
  });
});

test("无变更重复调用 eb.manager.recovery.query 复用同一 snapshot_id 且无重复 items", async () => {
  await withEbAuthority(async f => {
    const assignment = await createEbAssignment(f);
    await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });

    // 清空 ready 阶段产生的快照，隔离计数
    await f.driver.run("DELETE FROM eb_manager_recovery_items");
    await f.driver.run("DELETE FROM eb_manager_recovery_snapshots");

    const snapshotIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const page = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
      expect(page.completeness).toBe("complete");
      snapshotIds.push(page.snapshotId);
    }

    expect(new Set(snapshotIds).size).toBe(1);
    const snapCount = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM eb_manager_recovery_snapshots WHERE engagement_id=? AND principal_id=?",
      f.engagementId,
      f.host.id,
    );
    expect(Number(snapCount?.cnt)).toBe(1);
    const itemCount = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM eb_manager_recovery_items WHERE snapshot_id=?",
      snapshotIds[0],
    );
    const distinctItemCount = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM (SELECT DISTINCT domain, item_id FROM eb_manager_recovery_items WHERE snapshot_id=?)",
      snapshotIds[0],
    );
    expect(Number(itemCount?.cnt)).toBeGreaterThan(0);
    expect(Number(itemCount?.cnt)).toBe(Number(distinctItemCount?.cnt));
  });
});

test("状态变更后生成新快照且保留上限维持 8 份（并发翻页中旧快照不被过早淘汰）", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    for (let i = 0; i < 2; i += 1) {
      await f.dispatch("artifact.session.bind", f.host, {
        engagement_id: f.engagementId,
        session_id: `并发会话-${i}`,
        root: `${f.sessionRoot()}/并发会话-${i}`,
        mode: "host-session",
      });
    }
    await f.driver.run("DELETE FROM eb_manager_recovery_items");
    await f.driver.run("DELETE FROM eb_manager_recovery_snapshots");

    // 快照 #1：只取第一页，保持未耗尽游标
    const first = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1 });
    expect(first.hasMore).toBe(true);
    expect(typeof first.cursor).toBe("string");

    // 连续触发 7 次状态变更并查询（总计 8 份快照）
    const seen = new Set<string>([first.snapshotId]);
    for (let i = 0; i < 7; i += 1) {
      await f.dispatch("artifact.session.bind", f.host, {
        engagement_id: f.engagementId,
        session_id: `变更会话-${i}`,
        root: `${f.sessionRoot()}/变更会话-${i}`,
        mode: "host-session",
      });
      const page = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
      expect(seen.has(page.snapshotId)).toBe(false);
      seen.add(page.snapshotId);
    }

    const countAt8 = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM eb_manager_recovery_snapshots WHERE engagement_id=? AND principal_id=?",
      f.engagementId,
      f.host.id,
    );
    expect(Number(countAt8?.cnt)).toBe(8);

    // 保留上限为 8：快照 #1 仍可携带旧游标继续翻页至耗尽
    let cursor: string | null = first.cursor;
    let lastPage = first;
    while (cursor) {
      lastPage = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1, cursor });
      expect(lastPage.snapshotId).toBe(first.snapshotId);
      cursor = lastPage.cursor;
    }
    expect(lastPage.completeness).toBe("complete");

    // 再触发 2 次变更：总数仍严格维持 8 份，旧快照 #1 被滚动裁剪
    for (let i = 7; i < 9; i += 1) {
      await f.dispatch("artifact.session.bind", f.host, {
        engagement_id: f.engagementId,
        session_id: `变更会话-${i}`,
        root: `${f.sessionRoot()}/变更会话-${i}`,
        mode: "host-session",
      });
      await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    }
    const countAfter10 = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM eb_manager_recovery_snapshots WHERE engagement_id=? AND principal_id=?",
      f.engagementId,
      f.host.id,
    );
    expect(Number(countAfter10?.cnt)).toBe(8);
    const evicted = await f.driver.get<{ snapshot_id: string }>(
      "SELECT snapshot_id FROM eb_manager_recovery_snapshots WHERE snapshot_id=?",
      first.snapshotId,
    );
    expect(evicted).toBeNull();
  });
});

test("非 control.revision 域变更使恢复快照指纹失效并重建快照（零陈旧复用）", async () => {
  await withEbAuthority(async f => {
    const job = await enqueueEbJob(f, "review", { reportId: "指纹失效验证" });
    const exec = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: job.jobId });
    const sessionId = `worker-${exec.fence.attemptId}`;
    await f.dispatch("artifact.session.bind", f.host, {
      engagement_id: f.engagementId,
      session_id: sessionId,
      root: `${f.sessionRoot()}/executions/${exec.fence.attemptId}`,
      mode: "run-bound",
      work_run_id: exec.fence.runId,
      attempt_id: exec.fence.attemptId,
      generation: exec.fence.generation,
      owner_host: f.host.id,
    });

    const control0 = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    const snap0 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });

    // 1) eb.history.append 不推进 control.revision，但更新 eb_history_heads
    await f.dispatch("eb.history.append", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId,
      branchId: "main",
      sequence: 1,
      previousHash: null,
      event: { type: "message_end", message: { role: "user", content: [], timestamp: 1 } },
    });
    const control1 = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    expect(control1.revision).toBe(control0.revision);
    const snap1 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snap1.snapshotId).not.toBe(snap0.snapshotId);
    const historyItem = snap1.items.find((item: { domain: string; record: Record<string, unknown> }) => item.domain === "history" && item.record.session_id === sessionId);
    expect(historyItem?.record.sequence).toBe(1);

    // 2) eb.context.install 不推进 control.revision，但更新 eb_context_heads
    await f.dispatch("eb.context.install", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId,
      expectedRevision: 0,
      sourceWatermark: 1,
      messages: [{ role: "user", content: [], timestamp: 1 }],
    });
    const control2 = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    expect(control2.revision).toBe(control0.revision);
    const snap2 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snap2.snapshotId).not.toBe(snap1.snapshotId);
    const contextItem = snap2.items.find((item: { domain: string; record: Record<string, unknown> }) => item.domain === "context" && item.record.session_id === sessionId);
    expect(contextItem?.record.revision).toBe(1);

    // 3) 直接变更 work_runs.status（既不推进 control.revision 也不推进 events.commit_seq）
    const eventsBefore = await f.driver.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events");
    await f.driver.run("UPDATE work_runs SET status='lost' WHERE run_id=?", exec.fence.runId);
    const eventsAfter = await f.driver.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events");
    expect(eventsAfter?.seq).toBe(eventsBefore?.seq);
    const snap3 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snap3.snapshotId).not.toBe(snap2.snapshotId);
    const runItem = snap3.items.find((item: { domain: string; record: Record<string, unknown> }) => item.domain === "work_run" && item.record.run_id === exec.fence.runId);
    expect(runItem?.record.status).toBe("lost");

    // 4) 稳态（launch_gate='open'）下仅推进 events（eb.processing.authorize 写入非投影表，不改动 11 域）复用 snap3 消除写放大
    expect(control0.launchGate).toBe("open");
    await f.dispatch("eb.processing.authorize", f.operator, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      roles: ["reviewer"],
      sourceRefs: [],
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      budget: { tokens: 100 },
      policyDigest: digest({ policy: "events-only-bump" }),
    });
    const control4 = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    expect(control4.revision).toBe(control0.revision);
    const snap4 = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snap4.snapshotId).toBe(snap3.snapshotId);
    expect(snap4.readSeq).toBe(snap3.readSeq);
    // 无变更再次查询继续复用 snap3
    const snap4Again = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snap4Again.snapshotId).toBe(snap3.snapshotId);
  });
});

test("launch_gate=open 且恢复项超过单页 limit 时，连续多页完整轮询复用同一 snapshot_id（零新建/零重复写入）", async () => {
  await withEbAuthority(async f => {
    await readyEbAuthority(f);
    for (let i = 0; i < 6; i += 1) {
      await f.dispatch("artifact.session.bind", f.host, {
        engagement_id: f.engagementId,
        session_id: `多页稳态会话-${i}`,
        root: `${f.sessionRoot()}/多页稳态会话-${i}`,
        mode: "host-session",
      });
    }
    const control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    expect(control.launchGate).toBe("open");

    await f.driver.run("DELETE FROM eb_manager_recovery_items");
    await f.driver.run("DELETE FROM eb_manager_recovery_snapshots");

    const runFullPoll = async () => {
      const first = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 2 });
      expect(first.hasMore).toBe(true);
      expect(first.completeness).toBe("partial");
      const items = [...first.items];
      let page = first;
      while (page.cursor) {
        page = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 2, cursor: page.cursor });
        expect(page.snapshotId).toBe(first.snapshotId);
        items.push(...page.items);
      }
      expect(page.completeness).toBe("complete");
      expect(items.length).toBeGreaterThanOrEqual(6);
      return { snapshotId: first.snapshotId, itemCount: items.length };
    };

    const initial = await runFullPoll();
    const rowAfterInitial = await f.driver.get<{ completed: number }>(
      "SELECT completed FROM eb_manager_recovery_snapshots WHERE snapshot_id=?",
      initial.snapshotId,
    );
    expect(rowAfterInitial?.completed).toBe(1);
    const initialItemsCnt = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM eb_manager_recovery_items WHERE snapshot_id=?",
      initial.snapshotId,
    );

    // 连续 3 次无变更完整多页轮询（每次超过单页 limit）均复用同一 snapshot_id
    for (let poll = 0; poll < 3; poll += 1) {
      const result = await runFullPoll();
      expect(result.snapshotId).toBe(initial.snapshotId);
      expect(result.itemCount).toBe(initial.itemCount);
    }

    const snapCount = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM eb_manager_recovery_snapshots WHERE engagement_id=? AND principal_id=?",
      f.engagementId,
      f.host.id,
    );
    expect(Number(snapCount?.cnt)).toBe(1);
    const totalItemsCnt = await f.driver.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM eb_manager_recovery_items",
    );
    expect(Number(totalItemsCnt?.cnt)).toBe(Number(initialItemsCnt?.cnt));
  });
});

test("窄查询复用未耗尽（completed=0）完整快照时不得将其误标为 completed=1", async () => {
  await withEbAuthority(async f => {
    const first = await enqueueEbJob(f, "review", { reportId: "窄查询一" });
    await enqueueEbJob(f, "review", { reportId: "窄查询二" });
    const exec = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: first.jobId });
    const sessionId = `worker-${exec.fence.attemptId}`;
    await f.dispatch("artifact.session.bind", f.host, {
      engagement_id: f.engagementId,
      session_id: sessionId,
      root: `${f.sessionRoot()}/executions/${exec.fence.attemptId}`,
      mode: "run-bound",
      work_run_id: exec.fence.runId,
      attempt_id: exec.fence.attemptId,
      generation: exec.fence.generation,
      owner_host: f.host.id,
    });

    // 先以 limit=1 创建未耗尽的完整快照（completed=0）
    const partial = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1 });
    expect(partial.hasMore).toBe(true);
    const beforeNarrow = await f.driver.get<{ completed: number }>(
      "SELECT completed FROM eb_manager_recovery_snapshots WHERE snapshot_id=?",
      partial.snapshotId,
    );
    expect(beforeNarrow?.completed).toBe(0);

    // 窄查询复用同一未耗尽快照，虽然自身返回 hasMore=false，但绝不能将完整快照误标为 completed=1
    const narrow = await f.dispatch("eb.manager.recovery.query", f.host, {
      engagementId: f.engagementId,
      runId: exec.fence.runId,
      attemptId: exec.fence.attemptId,
      sessionId,
      limit: 100,
    });
    expect(narrow.snapshotId).toBe(partial.snapshotId);
    expect(narrow.hasMore).toBe(false);
    const afterNarrow = await f.driver.get<{ completed: number }>(
      "SELECT completed FROM eb_manager_recovery_snapshots WHERE snapshot_id=?",
      partial.snapshotId,
    );
    expect(afterNarrow?.completed).toBe(0);

    const control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    await expect(f.dispatch("eb.manager.recovery.commit", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      expectedRevision: control.revision,
      managerEpoch: control.managerEpoch,
      recoveryIncarnation: control.recoveryIncarnation,
      snapshotId: partial.snapshotId,
      disposition: "quarantine",
    })).rejects.toMatchObject({ code: "conflict" });

    // 真正通过游标耗尽完整快照后，completed 才推进为 1
    let page = partial;
    while (page.cursor) {
      page = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100, cursor: page.cursor });
    }
    expect(page.completeness).toBe("complete");
    const afterExhaust = await f.driver.get<{ completed: number }>(
      "SELECT completed FROM eb_manager_recovery_snapshots WHERE snapshot_id=?",
      partial.snapshotId,
    );
    expect(afterExhaust?.completed).toBe(1);
  });
});

test("冷路径窄恢复查询新建完整快照时不得将其误标为 completed=1", async () => {
  await withEbAuthority(async f => {
    const first = await enqueueEbJob(f, "review", { reportId: "冷窄查询一" });
    await enqueueEbJob(f, "review", { reportId: "冷窄查询二" });
    const exec = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: first.jobId });
    const sessionId = `worker-${exec.fence.attemptId}`;
    await f.dispatch("artifact.session.bind", f.host, {
      engagement_id: f.engagementId,
      session_id: sessionId,
      root: `${f.sessionRoot()}/executions/${exec.fence.attemptId}`,
      mode: "run-bound",
      work_run_id: exec.fence.runId,
      attempt_id: exec.fence.attemptId,
      generation: exec.fence.generation,
      owner_host: f.host.id,
    });
    await f.driver.run("DELETE FROM eb_manager_recovery_items");
    await f.driver.run("DELETE FROM eb_manager_recovery_snapshots");

    const narrow = await f.dispatch("eb.manager.recovery.query", f.host, {
      engagementId: f.engagementId,
      runId: exec.fence.runId,
      attemptId: exec.fence.attemptId,
      sessionId,
      limit: 100,
    });
    expect(narrow.hasMore).toBe(false);
    const row = await f.driver.get<{ completed: number }>(
      "SELECT completed FROM eb_manager_recovery_snapshots WHERE snapshot_id=?",
      narrow.snapshotId,
    );
    expect(row?.completed).toBe(0);
  });
});
