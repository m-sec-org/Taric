import { test, expect } from "bun:test";
import { uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority, createEbAssignment } from "../../core/test/helpers/ez-buddy.mjs";

test("恢复完整分页包含真实执行、Attempt和启动意图且查询不推进审计", async () => {
  await withEbAuthority(async f => {
    const assignment = await createEbAssignment(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
    const before = await f.driver.get("SELECT MAX(commit_seq) AS seq FROM events");
    const first = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1 });
    const items = [...first.items];
    let cursor = first.cursor;
    while (cursor) {
      const next = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1, cursor });
      expect(next.snapshotId).toBe(first.snapshotId);
      items.push(...next.items); cursor = next.cursor;
    }
    expect(items.some(item => item.domain === "work_run" && item.record.run_id === execution.fence.runId)).toBe(true);
    expect(items.some(item => item.domain === "attempt" && item.record.attempt_id === execution.fence.attemptId)).toBe(true);
    expect(items.some(item => item.domain === "effect" && item.record.kind === "launch")).toBe(true);
    expect(await f.driver.get("SELECT MAX(commit_seq) AS seq FROM events")).toEqual(before);
  });
});

test("恢复查询按当前 Run、Attempt 和 Session 返回窄投影且暴露 Context 落后", async () => {
  const { enqueueEbJob } = await import("../../core/test/helpers/ez-buddy.mjs");
  await withEbAuthority(async f => {
    const first = await enqueueEbJob(f, "review", { reportId: "第一报告" });
    const second = await enqueueEbJob(f, "review", { reportId: "第二报告" });
    const firstExecution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: first.jobId });
    const secondExecution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: second.jobId });
    const sessionId = `worker-${firstExecution.fence.attemptId}`;
    await f.dispatch("artifact.session.bind", f.host, {
      engagement_id: f.engagementId, session_id: sessionId,
      root: `${f.sessionRoot()}/executions/${firstExecution.fence.attemptId}`, mode: "run-bound",
      work_run_id: firstExecution.fence.runId, attempt_id: firstExecution.fence.attemptId,
      generation: firstExecution.fence.generation, owner_host: f.host.id,
    });
    await f.dispatch("eb.history.append", f.host, {
      engagementId: f.engagementId, requestId: "历史一", sessionId, branchId: "main",
      sequence: 1, previousHash: null,
      event: { type: "message_end", message: { role: "user", content: [], timestamp: 1 } },
    });
    const page = await f.dispatch("eb.manager.recovery.query", f.host, {
      engagementId: f.engagementId, runId: firstExecution.fence.runId,
      attemptId: firstExecution.fence.attemptId, sessionId, limit: 100,
    });
    expect(page.completeness).toBe("complete");
    expect(page.hasMore).toBe(false);
    expect(page.cursor).toBeNull();
    expect(page.items.map(item => item.domain)).toEqual(["attempt", "effect", "history", "job", "session", "work_run"]);
    expect(page.items.some(item => item.record.run_id === secondExecution.fence.runId)).toBe(false);
    const history = page.items.find(item => item.domain === "history");
    expect(history.record).toMatchObject({ session_id: sessionId, branch_id: "main", sequence: 1 });
    expect(page.items.some(item => item.domain === "context")).toBe(false);
  });
});

test("审计查询不泄漏其他项目事件", async () => {
  await withEbAuthority(async f => {
    await createEbAssignment(f);
    const foreign = await f.dispatch("engagement.init", f.operator, { scope: { allowed_targets: ["https://foreign.invalid"], excluded_targets: [], rules_of_engagement_ref: "他项目授权" } });
    const result = await f.dispatch("eb.audit.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(result.items.some(item => item.subjectId === foreign.id)).toBe(false);
    expect(result.readSeq).toBeGreaterThan(0);
  });
});

test("恢复隔离提交关闭启动门并推进控制修订，重放不再次修改", async () => {
  await withEbAuthority(async f => {
    const assignment = await createEbAssignment(f);
    await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
    const control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    const snapshot = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    const request = { engagementId: f.engagementId, requestId: uuidv7(), expectedRevision: control.revision, managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, snapshotId: snapshot.snapshotId, disposition: "quarantine" };
    const result = await f.dispatch("eb.manager.recovery.commit", f.host, request);
    expect(result.revision).toBe(control.revision + 1);
    expect(await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId })).toMatchObject({ launchGate: "closed", revision: result.revision });
    const auditBefore = await f.driver.get("SELECT MAX(commit_seq) AS seq FROM events");
    expect(await f.dispatch("eb.manager.recovery.commit", f.host, request)).toEqual(result);
    expect(await f.driver.get("SELECT MAX(commit_seq) AS seq FROM events")).toEqual(auditBefore);
  });
});

test("恢复快照固定字段且跨身份游标被拒绝，冷重开仍能耗尽原快照", async () => {
  await withEbAuthority(async f => {
    const assignment = await createEbAssignment(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
    const first = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1 });
    expect(first.hasMore).toBe(true);
    const { createPrincipal } = await import("../../core/dist/index.js");
    await expect(f.dispatch("eb.manager.recovery.query", createPrincipal("host", "其他主机", f.engagementId), { engagementId: f.engagementId, cursor: first.cursor })).rejects.toBeDefined();
    await f.driver.run("UPDATE work_runs SET status='lost' WHERE run_id=?", execution.fence.runId);
    await f.closeAndReopen();
    let page = first; const items = [...first.items];
    while (page.cursor) { page = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1, cursor: page.cursor }); items.push(...page.items); }
    expect(items.find(item => item.domain === "work_run").record.status).toBe("claimed");
    expect(page.snapshotId).toBe(first.snapshotId);
    expect(page.completeness).toBe("complete");
  });
});

test("缺页和旧epoch不能提交恢复隔离，审计失败不能留下半条控制更新", async () => {
  await withEbAuthority(async f => {
    const assignment = await createEbAssignment(f);
    await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
    const control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    const first = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1 });
    const request = { engagementId: f.engagementId, requestId: uuidv7(), expectedRevision: control.revision, managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, snapshotId: first.snapshotId, disposition: "quarantine" };
    await expect(f.dispatch("eb.manager.recovery.commit", f.host, request)).rejects.toMatchObject({ code: "conflict" });
    let page = first;
    while (page.cursor) page = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, cursor: page.cursor });
    await expect(f.dispatch("eb.manager.recovery.commit", f.host, { ...request, managerEpoch: control.managerEpoch + 1 })).rejects.toMatchObject({ code: "stale_version" });
    const run = f.driver.run.bind(f.driver);
    f.driver.run = async (sql, ...args) => { if (sql.startsWith("INSERT INTO events") && args.includes("eb.manager.recovery.commit")) throw new Error("恢复审计中断"); return run(sql, ...args); };
    await expect(f.dispatch("eb.manager.recovery.commit", f.host, request)).rejects.toBeDefined();
    f.driver.run = run;
    expect(await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId })).toMatchObject({ revision: control.revision, launchGate: "open" });
  });
});

test("审计游标固定水位并拒绝跨项目与跨身份", async () => {
  await withEbAuthority(async f => {
    await createEbAssignment(f);
    const first = await f.dispatch("eb.audit.query", f.host, { engagementId: f.engagementId, limit: 1 });
    expect(first.hasMore).toBe(true);
    expect(typeof first.cursor).toBe("string");
    const { createPrincipal } = await import("../../core/dist/index.js");
    await expect(f.dispatch("eb.audit.query", createPrincipal("operator", "其他操作员", f.engagementId), { engagementId: f.engagementId, cursor: first.cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    const another = await f.dispatch("engagement.init", f.operator, { scope: { allowed_targets: ["https://other.invalid"], excluded_targets: [], rules_of_engagement_ref: "其他范围" } });
    await expect(f.dispatch("eb.audit.query", createPrincipal("host", f.host.id, another.id), { engagementId: another.id, cursor: first.cursor })).rejects.toMatchObject({ code: "invalid_cursor" });
    let page = first; const items = [...first.items];
    while (page.cursor) { page = await f.dispatch("eb.audit.query", f.host, { engagementId: f.engagementId, limit: 2, cursor: page.cursor }); items.push(...page.items); }
    expect(items.every(item => item.seq <= first.readSeq)).toBe(true);
    expect(new Set(items.map(item => item.eventId)).size).toBe(items.length);
  });
});

test("恢复提交重新核对快照之后新增的真实未决执行", async () => {
  await withEbAuthority(async f => {
    const { readyEbAuthority } = await import("../../core/test/helpers/ez-buddy.mjs");
    await readyEbAuthority(f);
    const snapshot = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 });
    expect(snapshot.completeness).toBe("complete");
    const assignment = await createEbAssignment(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
    const control = await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId });
    const result = await f.dispatch("eb.manager.recovery.commit", f.host, { engagementId: f.engagementId, requestId: uuidv7(), expectedRevision: control.revision, managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, snapshotId: snapshot.snapshotId, disposition: "manual_review" });
    expect(result.unresolvedIds).toContain(`run:${execution.fence.runId}`);
    await f.closeAndReopen();
    expect(await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId })).toMatchObject({ launchGate: "closed", revision: result.revision });
  });
});

test("ApplicationCommand全局创建分支不伪造项目身份且仍拒绝额外字段", async () => {
  const { compileSchema } = await import("../../core/dist/index.js");
  const { coreSchema } = await import("@taric/schemas");
  const validate = compileSchema({ ...coreSchema, $id: "https://taric.dev/test/global-command", $ref: "#/$defs/ebApplicationCommand" });
  const command = { operation: "eb.engagement.create", requestId: "创建项目", expectedRevision: 0, body: {} };
  expect(validate(command)).toBe(true);
  expect(validate({ ...command, engagementId: uuidv7() })).toBe(false);
  expect(validate({ ...command, actor: { role: "host" } })).toBe(false);
  expect(validate({ ...command, operation: "eb.asset.put" })).toBe(false);
});

test("恢复补建停止意图沿用Authority已绑定启动身份而无需调用方改写", async () => {
  await withEbAuthority(async f => {
    const { currentEbManager, physicalProof, signEbPhysical } = await import("../../core/test/helpers/ez-buddy.mjs");
    const assignment = await createEbAssignment(f);
    const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
    const launch = await f.driver.get("SELECT effect_id FROM eb_runtime_effects WHERE run_id=? AND kind='launch'", execution.fence.runId);
    const manager = await currentEbManager(f), target = { ...manager, effectId: launch.effect_id, runId: execution.fence.runId, fence: execution.fence, kind: "launch" };
    const claim = await f.dispatch("eb.effect.claim", f.host, { ...target, requestId: uuidv7() });
    const identity = { state: "bound", hostId: f.host.id, bootId: "启动一", supervisorIncarnation: "主机一:启动一:监管一", workerId: "工作进程一", containerId: "测试容器一", processStartIdentity: null };
    await f.dispatch("eb.effect.request", f.host, signEbPhysical("eb.effect.request", { ...target, requestId: uuidv7(), mode: "bind", claimRef: claim.claimRef, physicalIdentity: identity, bindingProof: await physicalProof(f, identity, "never_started") }));
    const stop = await f.dispatch("eb.effect.request", f.host, { ...manager, effectId: uuidv7(), runId: execution.fence.runId, fence: execution.fence, kind: "stop", requestId: uuidv7(), mode: "ensure", physicalIdentity: { state: "unbound" } });
    expect(stop.physicalIdentity).toEqual(identity);
  });
});

for (const mode of ["没有快照", "只读取第一页", "耗尽后发生新写入"]) test(`合法ready签名在${mode}时仍拒绝开门`, async () => {
  await withEbAuthority(async f => {
    const { signedReceipt } = await import("../../core/test/helpers/ez-buddy.mjs");
    const activated = await f.dispatch("eb.authority.activate", f.host, f.activation());
    for (let index = 0; index < 2; index++) await f.dispatch("artifact.session.bind", f.host, { engagement_id: f.engagementId, session_id: `盘点${index}`, root: `${f.sessionRoot()}/盘点${index}`, mode: "host-session" });
    if (mode !== "没有快照") {
      const snapshot = await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: mode === "只读取第一页" ? 1 : 100 });
      expect(snapshot.completeness).toBe(mode === "只读取第一页" ? "partial" : "complete");
    }
    if (mode === "耗尽后发生新写入") await f.dispatch("artifact.session.bind", f.host, { engagement_id: f.engagementId, session_id: "后到会话", root: `${f.sessionRoot()}/后到会话`, mode: "host-session" });
    const context = { engagementId: f.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
    await expect(f.dispatch("eb.authority.ready", f.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context) })).rejects.toMatchObject({ code: "invalid_receipt" });
    expect(await f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId })).toMatchObject({ launchGate: "closed" });
  });
});

test("系统时钟回拨不能让旧完整快照覆盖最新未耗尽快照", async () => {
  await withEbAuthority(async f => {
    const { signedReceipt } = await import("../../core/test/helpers/ez-buddy.mjs");
    const activated = await f.dispatch("eb.authority.activate", f.host, f.activation());
    for (let index = 0; index < 2; index++) await f.dispatch("artifact.session.bind", f.host, { engagement_id: f.engagementId, session_id: `回拨盘点${index}`, root: `${f.sessionRoot()}/回拨盘点${index}`, mode: "host-session" });
    const now = Date.now, fixed = now();
    try {
      Date.now = () => fixed;
      expect((await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 100 })).completeness).toBe("complete");
      Date.now = () => fixed - 1;
      expect((await f.dispatch("eb.manager.recovery.query", f.host, { engagementId: f.engagementId, limit: 1 })).completeness).toBe("partial");
    } finally { Date.now = now; }
    const snapshots = await f.driver.all("SELECT snapshot_seq,completed FROM eb_manager_recovery_snapshots ORDER BY snapshot_seq");
    expect(snapshots.map(snapshot => snapshot.completed)).toEqual([1, 0]);
    expect(snapshots[1].snapshot_seq).toBeGreaterThan(snapshots[0].snapshot_seq);
    const context = { engagementId: f.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
    await expect(f.dispatch("eb.authority.ready", f.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context) })).rejects.toMatchObject({ code: "invalid_receipt" });
  });
});
