import { expect, test } from "bun:test";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecisionFor, prepareQueuedDecision } from "./helpers/planner-decision.js";

const PLANNER_MAX_BYTES = 8192;

async function readScratchpadRow(f: any, engagementId: string) {
  return await f.driver.get(
    "SELECT revision, entries, archived, updated_at FROM eb_planner_scratchpads WHERE engagement_id=?",
    engagementId,
  );
}

function createSnapshot(f: any, p: any, auth: any) {
  return f.dispatch("eb.planner.snapshot", p.host, {
    engagementId: p.engagementId,
    mode: "create",
    requestId: uuidv7(),
    processingAuthorizationRef: auth.processingAuthorizationRef,
    policyDigest: p.authorizationInput.policyDigest,
    limit: 50,
  });
}

/** 为已完成的 Planner Run 登记已应用的 stop 回执，使其 launch 效果不再被视为 abandoned 而扰动语义摘要。 */
async function registerPlannerStopReceipt(f: any, p: any, execution: any, controlRevision: number) {
  const launch = await f.driver.get(
    "SELECT fence_body,manager_epoch,identity_body,identity_hash FROM eb_runtime_effects WHERE engagement_id=? AND run_id=? AND kind='launch'",
    p.engagementId, execution.fence.runId,
  );
  await f.driver.run(
    "INSERT INTO eb_runtime_effects(effect_id,engagement_id,assignment_id,run_id,attempt_id,fence_body,kind,status,manager_epoch,request_revision,identity_body,identity_hash,idempotency_key,receipt_ref,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    uuidv7(), p.engagementId, null, execution.fence.runId, execution.fence.attemptId, launch.fence_body,
    "stop", "applied", launch.manager_epoch, controlRevision, launch.identity_body, launch.identity_hash,
    `stop:${execution.fence.attemptId}`, `receipt:${uuidv7()}`, new Date().toISOString(),
  );
}

test("scratchpadUpdate 经规划决定写入 eb_planner_scratchpads：域级 CAS 不触碰 control.revision，并在后续快照 header 中出现且不改变 semanticDigest", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2, assetCount: 1 });
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);

    // 未写入前：查询返回 revision 0 的空便签，且快照头保持 undefined（向后兼容旧快照摘要）
    const empty = await f.dispatch("eb.planner.scratchpad.query", p.host, { engagementId: p.engagementId });
    expect(empty).toEqual({ engagementId: p.engagementId, revision: 0, entries: [], archived: [], maxBytes: PLANNER_MAX_BYTES });
    expect(await readScratchpadRow(f, p.engagementId)).toBeFalsy();
    const before = await createSnapshot(f, p, auth);
    expect(before.header.scratchpad).toBeUndefined();

    const controlBefore = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const entries = [{ id: "n1", text: "便签 A" }, { id: "n2", text: "便签 B" }];
    const { request } = await prepareDecisionFor(f, p, "hold", {
      content: { kind: "hold", targets: [], reason: "仅更新规划便签", scratchpadUpdate: { expectedRevision: 0, entries } },
    }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.kind).toBe("hold");
    // scratchpadUpdate 是独立的域级 CAS，不推进控制面修订
    expect(receipt.currentControlRevision).toBe(controlBefore.controlRevision);

    const row = await readScratchpadRow(f, p.engagementId);
    expect(row.revision).toBe(1);
    expect(JSON.parse(row.entries)).toEqual(entries);
    expect(JSON.parse(row.archived)).toEqual([]);
    expect(typeof row.updated_at).toBe("string");

    const queried = await f.dispatch("eb.planner.scratchpad.query", p.host, { engagementId: p.engagementId });
    expect(queried).toEqual({ engagementId: p.engagementId, revision: 1, entries, archived: [], maxBytes: PLANNER_MAX_BYTES });

    // 后续快照从 Authority 表读取便签；便签只进入 snapshotDigest，不扰动 semanticDigest
    await registerPlannerStopReceipt(f, p, request.execution, receipt.currentControlRevision);
    const after = await createSnapshot(f, p, auth);
    expect(after.header.scratchpad).toEqual({ revision: 1, entries, maxBytes: PLANNER_MAX_BYTES, digest: digest({ revision: 1, entries }) });
    expect(after.header.snapshotDigest).not.toBe(before.header.snapshotDigest);
    expect(after.header.semanticDigest).toBe(before.header.semanticDigest);
  });
});

test("过期的 scratchpadUpdate.expectedRevision 以 conflict 回滚整个决定且不覆盖较新的便签", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2, assetCount: 1 });
    const staleEntries = [{ id: "stale", text: "基于旧便签的决定" }];
    const { request } = await prepareDecisionFor(f, p, "hold", {
      content: { kind: "hold", targets: [], reason: "基于旧便签", scratchpadUpdate: { expectedRevision: 0, entries: staleEntries } },
    }, queued);

    // 模拟并发写入已把便签推进到 revision 1
    const newerEntries = [{ id: "newer", text: "并发写入的较新便签" }];
    await f.driver.run(
      "INSERT INTO eb_planner_scratchpads(engagement_id,revision,entries,archived,updated_at) VALUES(?,?,?,?,?)",
      p.engagementId, 1, JSON.stringify(newerEntries), "[]", new Date().toISOString(),
    );

    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("scratchpad_revision_conflict"),
    });

    // 整个决定被回滚：便签保持较新内容，且该规划任务没有留下任何决定记录
    const row = await readScratchpadRow(f, p.engagementId);
    expect(row.revision).toBe(1);
    expect(JSON.parse(row.entries)).toEqual(newerEntries);
    const decisions = await f.driver.get("SELECT COUNT(*) AS count FROM eb_planner_decisions WHERE engagement_id=?", p.engagementId);
    expect(Number(decisions.count)).toBe(0);
    const state = await f.dispatch("eb.planner.query", p.host, { version: "eb.planner.query/1", engagementId: p.engagementId, jobId: request.execution.jobId });
    expect(state.state).toBe("pending");
  });
});

test("超过 8192 字节的便签按给定顺序确定性保留最新条目，被淘汰条目连同 recoveryEntry 写入 archived", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2, assetCount: 1 });
    // 6 × 2000B = 12000B > 8192B：淘汰最旧的 2 条后剩余 4 × 2000B = 8000B
    const entries = Array.from({ length: 6 }, (_, i) => ({ id: `n${i + 1}`, text: `${i + 1}`.padEnd(4, "x").padEnd(2000, "t") }));
    const { request } = await prepareDecisionFor(f, p, "hold", {
      content: { kind: "hold", targets: [], reason: "写入超限便签", scratchpadUpdate: { expectedRevision: 0, entries } },
    }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.kind).toBe("hold");

    const row = await readScratchpadRow(f, p.engagementId);
    expect(row.revision).toBe(1);
    const retained = entries.slice(2);
    const evicted = entries.slice(0, 2);
    expect(JSON.parse(row.entries)).toEqual(retained);
    const archived = JSON.parse(row.archived);
    expect(archived.map((item: any) => item.entry)).toEqual(evicted);
    for (const item of archived) {
      expect(item.revision).toBe(1);
      expect(typeof item.archivedAt).toBe("string");
    }
    expect(archived.map((item: any) => item.recoveryEntry)).toEqual([
      `scratchpad-archive:${p.engagementId}:r1:n1`,
      `scratchpad-archive:${p.engagementId}:r1:n2`,
    ]);
    const queried = await f.dispatch("eb.planner.scratchpad.query", p.host, { engagementId: p.engagementId });
    expect(queried.entries).toEqual(retained);
    expect(queried.archived).toEqual(archived);
  });
});

test("scratchpadUpdate 中重复的条目 id 被拒绝且不写入任何便签", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2, assetCount: 1 });
    const { request } = await prepareDecisionFor(f, p, "hold", {
      content: { kind: "hold", targets: [], reason: "重复 id", scratchpadUpdate: { expectedRevision: 0, entries: [{ id: "dup", text: "A" }, { id: "dup", text: "B" }] } },
    }, queued);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({ code: "validation_error" });
    expect(await readScratchpadRow(f, p.engagementId)).toBeFalsy();
  });
});

test("客户端不再被信任：eb.planner.tick 与 eb.planner.snapshot 的 scratchpad 入参被合同拒绝", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2, assetCount: 1 });
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const clientPad = { revision: 1, entries: [{ id: "forged", text: "伪造便签" }], maxBytes: 4096, digest: digest({ revision: 1, entries: [{ id: "forged", text: "伪造便签" }] }) };
    await expect(f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId, mode: "create", requestId: uuidv7(),
      processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 50,
      scratchpad: clientPad,
    })).rejects.toMatchObject({ code: "validation_error" });
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await expect(f.dispatch("eb.planner.tick", p.host, {
      version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(),
      managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration,
      processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest,
      scratchpad: clientPad,
    })).rejects.toMatchObject({ code: "validation_error" });
    expect(await readScratchpadRow(f, p.engagementId)).toBeFalsy();
  });
});
