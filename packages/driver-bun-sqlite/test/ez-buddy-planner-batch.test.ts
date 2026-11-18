import { expect, test } from "bun:test";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecision } from "./helpers/planner-decision.js";
import { validateContract } from "../../core/dist/validation.js";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";

for (const [assetCount, count] of [[1, 1], [2, 1], [10, 10]]) test(`真实${assetCount * count}单元批次按规范排序并复制共享正预算`, async () => {
  await withEbAuthority(async f => {
    const n = assetCount * count;
    const { p, request, messages } = await prepareDecision(f, "dispatch", { assetCount, count, concurrencyLimit: n });
    expect(messages[1].content[0].text.length).toBeLessThanOrEqual(65536);
    const snapshot = JSON.parse(messages[1].content[0].text).snapshot;
    expect(snapshot.header.coverageProof.returnedCount).toBe(n);
    if (n === 100) console.info(`100单元真实完整输入长度：${messages[1].content[0].text.length}；覆盖条目：${snapshot.header.coverageProof.returnedCount}`);
    expect(snapshot.items.filter(i => i.domain === "coverage")).toHaveLength(n);
    const before = await f.driver.all("SELECT * FROM eb_provider_budget_accounts ORDER BY account_id");
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.effect.kind).toBe("assignments");
    expect(receipt.effect.assignments).toHaveLength(n);
    const cells = receipt.effect.assignments.map(a => `${a.assetId}/${a.testItemId}/${a.cellId}`);
    expect(cells).toEqual([...cells].sort());
    expect(receipt.currentControlRevision).toBe(request.decision.expectedRevision + n);
    for (const a of receipt.effect.assignments) {
      expect(await f.driver.get("SELECT assignment_id,job_id FROM eb_assignments WHERE assignment_id=?", a.assignmentId)).toEqual({ assignment_id: a.assignmentId, job_id: a.jobId });
      const j = await f.driver.get("SELECT * FROM eb_jobs WHERE job_id=?", a.jobId);
      expect(j.work_item_id).toBe(a.workItemId); expect(j.status).toBe("queued");
      expect(JSON.parse(j.budget_body)).toEqual(p.budget);
      expect(await f.store.get(a.workItemId)).toBeDefined();
      expect(await f.driver.get("SELECT request_id FROM eb_authority_requests WHERE request_id=?", `planner:assignment:${request.execution.jobId}:${a.cellId}`)).toBeDefined();
    }
    for (const account of before) expect(await f.driver.get("SELECT * FROM eb_provider_budget_accounts WHERE account_id=?", account.account_id)).toEqual(account);
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM work_runs")).toEqual({ count: 1 });
  });
}, 30000);

for (const kind of ["pause_project", "seal_ready"]) test(`真实模型${kind === "pause_project" ? "暂停" : "封板意图"}完成原执行且使用专属效果`, async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, kind);
    const before = await p.query();
    const nativeBefore = await f.driver.all("SELECT id,body,version FROM records WHERE kind='coverage' OR id=? ORDER BY id", p.engagementId);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.effect).toEqual(kind === "pause_project" ? { kind: "project_paused", revision: before.revision + 1, controlRevision: control.revision + 1 } : { kind: "seal_intent" });
    expect((await p.query()).status).toBe(kind === "pause_project" ? "paused" : "running");
    const actualControl = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    expect(actualControl.executionGeneration).toBe(control.executionGeneration);
    expect(actualControl.launchGate).toBe(control.launchGate);
    expect(actualControl.revision).toBe(control.revision + Number(kind === "pause_project"));
    if (kind === "seal_ready") expect(await f.driver.all("SELECT id,body,version FROM records WHERE kind='coverage' OR id=? ORDER BY id", p.engagementId)).toEqual(nativeBefore);
    expect((await f.dispatch("eb.job.query", p.host, { engagementId: p.engagementId, jobId: request.execution.jobId })).status).toBe("completed");
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.planner.commit", p.host, request)).toEqual(receipt);
  });
});

test("新结果严格约束四类效果并只由存证Reader接受C成功格式", async () => {
  const old = JSON.parse(await readFile(new URL("./fixtures/planner-c-history.json", import.meta.url), "utf8"));
  expect(() => validateContract("plannerCommitResult", old.receipt)).toThrow();
  expect(() => validateContract("plannerStoredCommitResult", old.receipt)).not.toThrow();
  const variants = [
    { kind: "dispatch", effect: { kind: "assignments", assignments: [{ assetId: old.request.decision.targets[0].assetId, testItemId: old.request.decision.targets[0].testItemIds[0], cellId: old.receipt.effect.assignmentId, assignmentId: old.receipt.effect.assignmentId, jobId: old.receipt.effect.jobId, workItemId: old.receipt.effect.workItemId }] } },
    { kind: "hold", effect: { kind: "none" } },
    { kind: "pause_project", effect: { kind: "project_paused", revision: 1, controlRevision: 1 } },
    { kind: "seal_ready", effect: { kind: "seal_intent" } }
  ];
  for (const a of variants) for (const b of variants) {
    const check = () => validateContract("plannerCommitResult", { ...old.receipt, kind: a.kind, effect: b.effect });
    if (a === b) expect(check).not.toThrow(); else expect(check).toThrow();
  }
  for (const kind of ["hold", "pause_project", "seal_ready"]) expect(() => validateContract("plannerStoredCommitResult", { ...old.receipt, kind })).toThrow();
});

test("固定旧writer成功存证冷读与精确重放保留原字节及当前身份ACL", async () => {
  const old = JSON.parse(await readFile(new URL("./fixtures/planner-c-history.json", import.meta.url), "utf8"));
  const bytes = gunzipSync(await readFile(new URL("./fixtures/planner-c-history.sqlite.gz", import.meta.url)));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(old.databaseSha256);
  await withEbAuthority(async f => {
    await f.closeAndReopen();
    const { createPrincipal } = await import("../../core/dist/index.js");
    const host = createPrincipal("host", old.host.id, old.request.engagementId);
    f.setClock("2099-01-01T00:00:00.000Z");
    await f.driver.run("UPDATE eb_engagement_control SET revision=revision+7,launch_gate='closed' WHERE engagement_id=?", old.request.engagementId);
    const query = { version: "eb.planner.query/1", engagementId: old.request.engagementId, jobId: old.request.execution.jobId };
    expect(await f.dispatch("eb.planner.commit", host, old.request)).toEqual(old.receipt);
    expect(await f.dispatch("eb.planner.query", host, query)).toMatchObject({ state: "committed", receipt: old.receipt });
    expect(await f.driver.get("SELECT * FROM eb_planner_decisions WHERE job_id=?", query.jobId)).toEqual(old.stored);
    expect(await f.driver.get("SELECT * FROM eb_job_results WHERE job_id=?", query.jobId)).toEqual(old.result);
    expect(await f.driver.get("SELECT * FROM eb_authority_requests WHERE request_id=? AND engagement_id=?", old.request.requestId, old.request.engagementId)).toEqual(old.ledger);
    await expect(f.dispatch("eb.planner.commit", host, { ...old.request, decision: { ...old.request.decision, reason: "修改历史请求" } })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(f.dispatch("eb.planner.query", createPrincipal("host", "另一宿主", old.request.engagementId), query)).rejects.toMatchObject({ code: "authorization_error" });
  }, {}, bytes);
});

async function transactionState(f) {
  const tables = ["records", "eb_jobs", "eb_assignments", "eb_provider_job_bindings", "eb_provider_budget_accounts", "eb_job_results", "eb_planner_decisions", "eb_authority_requests", "eb_planner_schedule", "eb_engagement_control", "work_runs", "attempts", "eb_provider_requests", "eb_history_segments", "eb_context_revisions"];
  return Object.fromEntries(await Promise.all(tables.map(async t => [t, await f.driver.all(`SELECT * FROM ${t} ORDER BY rowid`)])));
}

for (const mutation of ["末项资产版本", "末项覆盖状态", "容量不足"]) test(`${mutation}整批校验失败保持全部事务前事实`, async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "dispatch", { assetCount: 2, concurrencyLimit: mutation === "容量不足" ? 1 : 2 });
    if (mutation === "末项资产版本") {
      const asset = await f.store.get(request.decision.targets.at(-1).assetId);
      await f.store.compareAndSet(asset.id, asset.version, { tags: ["合法原生更新"] }, "L2");
    }
    if (mutation === "末项覆盖状态") {
      const cell = p.projected.bindings.find(c => c.assetId === request.decision.targets.at(-1).assetId);
      const native = await f.store.get(cell.cellId);
      await f.store.compareAndSet(native.id, native.version, { status: "in_progress" }, native.trust_level);
    }
    const before = await transactionState(f);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({ code: mutation === "末项资产版本" ? "stale_version" : "conflict", message: mutation === "容量不足" ? "规划派发并发容量不足" : mutation === "末项资产版本" ? "冻结计划的原生资产版本已变化" : "规划目标不属于当前可初次派发的单元或版本已变化" });
    expect(await transactionState(f)).toEqual(before);
  });
});

for (const [table, event, condition, kind] of [
  ["records", "INSERT", "NEW.kind='work_item' AND (SELECT COUNT(*) FROM eb_assignments)=1", "dispatch"],
  ["eb_jobs", "INSERT", "NEW.kind='solver' AND (SELECT COUNT(*) FROM eb_assignments)=1", "dispatch"],
  ["eb_provider_job_bindings", "INSERT", "(SELECT COUNT(*) FROM eb_assignments)=1", "dispatch"],
  ["eb_provider_budget_accounts", "INSERT", "(SELECT COUNT(*) FROM eb_assignments)=1", "dispatch"],
  ["eb_assignments", "INSERT", "(SELECT COUNT(*) FROM eb_assignments)=1", "dispatch"],
  ["eb_authority_requests", "INSERT", "NEW.operation='eb.assignment.create' AND (SELECT COUNT(*) FROM eb_assignments)=2", "dispatch"],
  ["eb_job_results", "INSERT", "1", "dispatch"],
  ["work_runs", "UPDATE", "NEW.status='completed'", "dispatch"],
  ["records", "UPDATE", "NEW.kind='engagement' AND json_extract(NEW.body,'$.eb_workbench.status')='paused'", "pause_project"],
  ["eb_engagement_control", "UPDATE", "NEW.revision=OLD.revision+1", "pause_project"],
  ["eb_planner_decisions", "INSERT", "1", "pause_project"],
  ["eb_planner_schedule", "UPDATE", "NEW.pending_job_id IS NULL", "pause_project"],
  ["eb_authority_requests", "INSERT", "NEW.operation='eb.planner.commit'", "pause_project"],
]) test(`真实${kind === "dispatch" ? "批次" : "暂停"}事务在${table}故障后完整回滚并可原请求重试`, async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, kind, { assetCount: 2, concurrencyLimit: 2 });
    const before = await transactionState(f);
    await f.driver.exec(`CREATE TRIGGER 测试批次故障 BEFORE ${event} ON ${table} WHEN ${condition} BEGIN SELECT RAISE(ABORT,'真实批次事务故障'); END`);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toBeDefined();
    expect(await transactionState(f)).toEqual(before);
    expect(JSON.parse((await f.driver.get("SELECT body FROM eb_provider_requests WHERE provider_attempt_id=?", request.modelEvidence.providerAttemptId)).body).usage.tokens).toBe(1);
    await f.driver.exec("DROP TRIGGER 测试批次故障");
    expect((await f.dispatch("eb.planner.commit", p.host, request)).kind).toBe(kind);
  });
});

test("两个SQLite连接提交同一多单元请求只产生一次效果并冷重放", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "dispatch", { assetCount: 2, concurrencyLimit: 2 });
    const second = await f.secondConnection();
    const results = await Promise.allSettled([f.dispatch("eb.planner.commit", p.host, request), second.dispatch("eb.planner.commit", p.host, request)]);
    expect(results.every(r => r.status === "fulfilled")).toBe(true);
    expect(results[0]).toEqual(results[1]);
    const receipt = (results[0] as PromiseFulfilledResult<unknown>).value;
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 2 });
    const before = await transactionState(f);
    await f.closeAndReopen();
    expect(await f.dispatch("eb.planner.commit", p.host, request)).toEqual(receipt);
    expect(await transactionState(f)).toEqual(before);
  });
});

for (const batchFirst of [false, true]) test(`合法批次与公共分派使用同一入场CAS竞争最后容量（${batchFirst ? "批次先入场" : "公共分派先入场"}）`, async () => {
  await withEbAuthority(async f => {
    const { uuidv7 } = await import("../../core/dist/index.js");
    const { p, request } = await prepareDecision(f, "dispatch", { assetCount: 3, concurrencyLimit: 2, targets: p => p.assets.assets.slice(0, 2).map(a => ({ assetId: a.assetId, testItemIds: [p.items.testItems[0].testItemId] })) });
    const cell = p.projected.bindings.find(c => c.assetId === p.assets.assets[2].assetId);
    const external = { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: request.decision.expectedRevision, scopeRevision: p.scope.scope.scopeRevision, deadlineAt: p.plan.plan.budgets.deadlineAt, budget: p.budget, processingAuthorizationRef: p.solver.processingAuthorizationRef, taskManifest: { title: "另一连接合法分派", objective: "仅批准范围", acceptanceCriteria: ["保留响应"], coverageManifestRef: p.projected.manifestRef, coverageCellRefs: [cell.cellId], credentialRefs: [], sourceRefs: [] } };
    const second = await f.secondConnection();
    const create = () => second.dispatch("eb.assignment.create", p.host, external);
    const commit = () => f.dispatch("eb.planner.commit", p.host, request);
    const outcomes = await Promise.allSettled(batchFirst ? [commit(), create()] : [create(), commit()]);
    const result = batchFirst ? outcomes.reverse() : outcomes;
    expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const count = await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE kind='solver'");
    expect(count.count).toBeLessThanOrEqual(2);
    if (result[0].status === "fulfilled") {
      expect(count.count).toBe(1);
      expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_authority_requests WHERE request_id LIKE 'planner:assignment:%'")).toEqual({ count: 0 });
      expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_planner_decisions")).toEqual({ count: 0 });
    } else {
      expect(count.count).toBe(2);
      expect(await f.driver.get("SELECT 1 FROM eb_authority_requests WHERE request_id=?", external.requestId)).toBeNull();
    }
  });
});

test("真实running Solver同时在Q和R中只计一槽并复制扣除真实预留后的ceiling", async () => {
  await withEbAuthority(async f => {
    const { createPlannerAssignment } = await import("./helpers/planner.js");
    const { uuidv7, digest } = await import("../../core/dist/index.js");
    let occupiedCellId;
    const { p, request } = await prepareDecision(f, "dispatch", { count: 3, concurrencyLimit: 3,
      targets: p => [{ assetId: p.assets.assets[0].assetId, testItemIds: p.projected.bindings.filter(cell => cell.cellId !== occupiedCellId).map(cell => cell.testItemId) }],
      beforeTick: async (f, p) => {
        const a = await createPlannerAssignment(f, p);
        const assignment = await f.driver.get("SELECT task_manifest FROM eb_assignments WHERE assignment_id=?", a.assignmentId);
        occupiedCellId = JSON.parse(assignment.task_manifest).coverageCellRefs[0];
        const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: a.jobId });
        await f.dispatch("eb.provider.begin", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: uuidv7(), jobId: a.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest: digest("真实占用"), modelDigest: p.policy.modelRef, approvalRef: "测试批准模型", rateVersion: "测试费率一", currency: "USD", deadlineAt: p.authorizationInput.expiresAt, reserve: { tokens: 950, bytes: 9500, costMicros: 9500 } });
      }
    });
    const before = await f.driver.get("SELECT * FROM eb_provider_budget_accounts WHERE account_id=?", `authorization:${p.solver.processingAuthorizationRef}`);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.effect.assignments).toHaveLength(2);
    for (const a of receipt.effect.assignments) expect(JSON.parse((await f.driver.get("SELECT budget_body FROM eb_jobs WHERE job_id=?", a.jobId)).budget_body)).toEqual({ tokens: 50, bytes: 500, costMicros: 500, currency: "USD" });
    expect(await f.driver.get("SELECT * FROM eb_provider_budget_accounts WHERE account_id=?", before.account_id)).toEqual(before);
  });
});

test("总数101的真实已结算输出拒绝整批且保留Provider消费", async () => {
  await withEbAuthority(async f => {
    const { uuidv7 } = await import("../../core/dist/index.js");
    const { p, request } = await prepareDecision(f, "dispatch", { assetCount: 10, count: 10, concurrencyLimit: 100,
      targets: p => [...p.assets.assets.map(a => ({ assetId: a.assetId, testItemIds: p.items.testItems.map(i => i.testItemId) })), { assetId: uuidv7(), testItemIds: [p.items.testItems[0].testItemId] }] });
    const before = await transactionState(f);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toBeDefined();
    expect(await transactionState(f)).toEqual(before);
  });
}, 30000);

test("模型暂停审计保留真实宿主与唯一决定及结算证据来源", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "pause_project");
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const event = await f.driver.get("SELECT payload FROM events WHERE event_type='eb.planner.commit' ORDER BY commit_seq DESC LIMIT 1");
    expect(JSON.parse(event.payload)).toMatchObject({ actor_id: p.host.id, actor_role: "host", decision_id: receipt.decisionId, decision_digest: receipt.decisionDigest, job_id: request.execution.jobId, model_evidence: request.modelEvidence });
  });
});

test("旧Scope的真实queued Solver仍占当前批次容量", async () => {
  await withEbAuthority(async f => {
    const { createPlannerAssignment } = await import("./helpers/planner.js");
    const { buildScopeArtifact, uuidv7, digest } = await import("../../core/dist/index.js");
    const { uploadEbArtifact } = await import("../../core/test/helpers/ez-buddy.mjs");
    let oldScope;
    const { p, request } = await prepareDecision(f, "dispatch", { count: 3, concurrencyLimit: 2,
      targets: p => [{ assetId: p.assets.assets[0].assetId, testItemIds: p.items.testItems.slice(1).map(i => i.testItemId) }],
      beforeTick: async (f, p) => {
        oldScope = p.scope.scope.scopeRevision;
        await createPlannerAssignment(f, p);
        const current = await p.query();
        const input = { ...p.request, requestId: uuidv7(), expectedRevision: current.revision };
        const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, "范围约束正文", buildScopeArtifact(current, p.assets.assets, input, p.actor.id), p.host);
        p.scope = await p.call("eb.scope.commit", { ...input, artifactRef: artifact.content_ref, artifactVersion: artifact.version });
        const { planRevision, scopeRevision, assetVersions, testItemVersions, providerRates, ...revision } = p.plan.plan;
        p.plan = await p.call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: p.scope.revision, revision });
        p.projected = await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
        p.policy = { ...p.policy, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision };
        p.authorizationInput = { ...p.authorizationInput, plannerSnapshotPolicy: p.policy, policyDigest: digest(p.policy) };
      }
    });
    expect(oldScope).not.toBe(p.scope.scope.scopeRevision);
    const before = await transactionState(f);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({ code: "conflict" });
    expect(await transactionState(f)).toEqual(before);
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments WHERE scope_revision=?", oldScope)).toEqual({ count: 1 });
  });
});

test("模型暂停与Operator暂停交错仅一方通过原双修订CAS", async () => {
  await withEbAuthority(async f => {
    const { uuidv7 } = await import("../../core/dist/index.js");
    const { p, request } = await prepareDecision(f, "pause_project");
    const product = await p.query();
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const operator = { version: "eb.engagement.pause/1", engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: product.revision, expectedControlRevision: control.revision, managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, ownerHost: control.ownerHost, reason: "操作员暂停交错" };
    const second = await f.secondConnection();
    const results = await Promise.allSettled([f.dispatch("eb.planner.commit", p.host, request), second.dispatch("eb.engagement.pause", p.actor, operator)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect((await p.query()).status).toBe("paused");
    expect((await p.query()).revision).toBe(product.revision + 1);
    expect((await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).revision).toBe(control.revision + 1);
    if (results[0].status === "fulfilled") expect((await f.dispatch("eb.job.query", p.host, { engagementId: p.engagementId, jobId: request.execution.jobId })).status).toBe("completed");
  });
});

test("只有请求账本而缺唯一成功决定时禁止历史回执重放", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f);
    await f.dispatch("eb.planner.commit", p.host, request);
    await f.driver.run("DELETE FROM eb_planner_decisions WHERE job_id=?", request.execution.jobId);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({ code: "conflict" });
  });
});

test("模型暂停完成真实停止盘点后Operator恢复且历史重放不再次暂停", async () => {
  await withEbAuthority(async f => {
    const { createHmac } = await import("node:crypto");
    const { uuidv7, digest } = await import("../../core/dist/index.js");
    const { canonicalJson } = await import("../../core/dist/ez-buddy/digest.js");
    const { claimEbStop, ackEbEffect } = await import("../../core/test/helpers/ez-buddy.mjs");
    const { p, request } = await prepareDecision(f, "pause_project");
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const stop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, stop.target, stop.claim);
    const product = await p.query(), control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const business = { version: "eb.engagement.resume/1", engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: product.revision, expectedControlRevision: control.revision, managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, ownerHost: control.ownerHost, reason: "完成真实停止后恢复", processingAuthorizationRef: request.execution.input.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const proof = { supervisorIncarnation: control.supervisorIncarnation, inventoryDigest: digest({ physical: [], spool: [] }), observedAt: await f.driver.now(), unresolvedIds: [] };
    const signature = createHmac("sha256", f.configuration.reconciliationKey).update(canonicalJson({ protocol: "ez-buddy-engagement-resume/1", operation: "eb.engagement.resume", request: business, receipt: proof })).digest("hex");
    await f.dispatch("eb.engagement.resume", p.actor, { ...business, reconciliationReceipt: { ...proof, signature } });
    expect((await p.query()).status).toBe("running");
    const before = await transactionState(f);
    await f.closeAndReopen();
    expect(await f.dispatch("eb.planner.commit", p.host, request)).toEqual(receipt);
    expect((await p.query()).status).toBe("running");
    expect(await transactionState(f)).toEqual(before);
    const progress = { version: "eb.planner.progress/1", engagementId: p.engagementId, requestId: `planner:progress:${request.execution.fence.attemptId}:interrupted:commit`, jobId: request.execution.jobId, fence: request.execution.fence, observation: { reason: "interrupted", stage: "commit" } };
    await expect(f.dispatch("eb.planner.progress", p.host, progress)).rejects.toMatchObject({ code: "conflict" });
  });
});

test("已停止的真实Solver禁止重领且不伪造同Job多Run状态", async () => {
  await withEbAuthority(async f => {
    const { preparePlannerWorkbench, createPlannerAssignment } = await import("./helpers/planner.js");
    const { claimEbStop, ackEbEffect } = await import("../../core/test/helpers/ez-buddy.mjs");
    const p = await preparePlannerWorkbench(f, 2, 2);
    const a = await createPlannerAssignment(f, p);
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: a.jobId });
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    await f.dispatch("work.transition", p.host, { engagement_id: p.engagementId, work_run_id: execution.fence.runId, generation: execution.fence.generation, status: "failed" });
    const stop = await claimEbStop(local, { execution });
    await ackEbEffect(local, stop.target, stop.claim);
    await expect(f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: a.jobId })).rejects.toMatchObject({ code: "stale_version", message: "已停止的原执行不能恢复或重新领取" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM work_runs WHERE work_item_id=?", a.workItemId)).toEqual({ count: 1 });
  });
});

test("末项使用快照外测试项时由唯一覆盖映射业务门整批拒绝", async () => {
  await withEbAuthority(async f => {
    const { uuidv7 } = await import("../../core/dist/index.js");
    const { p, request } = await prepareDecision(f, "dispatch", { assetCount: 2, concurrencyLimit: 2, targets: p => [
      { assetId: p.assets.assets[0].assetId, testItemIds: [p.items.testItems[0].testItemId] },
      { assetId: p.assets.assets[1].assetId, testItemIds: [uuidv7()] }
    ] });
    const before = await transactionState(f);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({ code: "conflict", message: "规划目标必须精确对应唯一真实覆盖单元" });
    expect(await transactionState(f)).toEqual(before);
  });
});

for (const kind of ["pause_project", "seal_ready"]) test(`模型${kind === "pause_project" ? "暂停" : "封板意图"}拒绝篡改Context及结算归属`, async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, kind);
    const before = await transactionState(f);
    for (const patch of [{ outputContextRevision: 1 }, { assistantSequence: 1 }, { sessionId: "不属于真实Provider的会话" }]) await expect(f.dispatch("eb.planner.commit", p.host, { ...request, modelEvidence: { ...request.modelEvidence, ...patch } })).rejects.toMatchObject({ code: "conflict" });
    expect(await transactionState(f)).toEqual(before);
  });
});

test("Solver终态但缺真实停止证明时独立未知门拒绝批次", async () => {
  await withEbAuthority(async f => {
    const { createPlannerAssignment } = await import("./helpers/planner.js");
    let solver;
    const { p, request } = await prepareDecision(f, "dispatch", { count: 2, concurrencyLimit: 2,
      targets: p => [{ assetId: p.assets.assets[0].assetId, testItemIds: [p.items.testItems[1].testItemId] }],
      beforeTick: async (f, p) => {
        const a = await createPlannerAssignment(f, p);
        solver = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: a.jobId });
      }
    });
    await f.dispatch("work.transition", p.host, { engagement_id: p.engagementId, work_run_id: solver.fence.runId, generation: solver.fence.generation, status: "failed" });
    const before = await transactionState(f);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({ code: "conflict", message: "规划执行存在真实未知或未收敛占用" });
    expect(await transactionState(f)).toEqual(before);
  });
});
