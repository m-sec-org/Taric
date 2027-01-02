import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCoreService,
  createPrincipal,
  deriveFinalReportLimitations,
  digest,
  PostgresAuthorityDriver,
  PostgresAuthorityStore,
  renderAuthorityMarkdown,
  tenantSessionRoot,
  uuidv7,
  validateContract,
  withTenantContext,
} from "../../core/dist/index.js";
import {
  ackEbEffect,
  approvedBuildDigest,
  claimEbStop,
  currentEbManager,
  physicalProof,
  prepareEbReport,
  signedReceipt,
  signEbPhysical,
  uploadEbArtifact,
} from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.ts";
import { PLANNER_SYSTEM, prepareDecisionFor, completeModelAuditWatermark } from "./helpers/planner-decision.ts";

const require = createRequire(import.meta.url);
const databaseUrl = process.env.TARIC_TEST_PG_URL ?? process.env.TARIC_TEST_DATABASE_URL;
const requirePg = process.env.TARIC_REQUIRE_PG === "1";
const tenantId = "tenant-pg-finalization";
const sha256 = (value: string | Uint8Array) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const reviewPolicyDigest = digest({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

async function withPgAuthority<T>(callback: (f: any) => Promise<T>): Promise<T> {
  if (requirePg) {
    if (!databaseUrl) throw new Error("TARIC_REQUIRE_PG=1 时必须设置 TARIC_TEST_PG_URL");
  } else if (!databaseUrl) {
    throw new Error("set TARIC_TEST_PG_URL to run PostgreSQL finalization conformance");
  }
  const { Pool } = require("pg") as { Pool: new (options: { connectionString: string; max: number }) => any };
  const suffix = randomBytes(4).toString("hex");
  const schema = `taric_fin_${suffix}`;
  const appRole = `taric_fin_app_${suffix}`;
  const adminPool = new Pool({ connectionString: databaseUrl!, max: 4 });
  const ownerStore = new PostgresAuthorityStore(adminPool, { profile: "multi_host_authority", schema });
  let runtimePool: InstanceType<typeof Pool> | undefined;
  let service: Awaited<ReturnType<typeof createCoreService>> | undefined;
  const contentRoot = await mkdtemp(join(tmpdir(), "taric-pg-fin-"));
  const receiptKey = Buffer.from("测试监管密钥仅用于受控夹具三十二字节");
  try {
    await ownerStore.migrate();
    await ownerStore.close();
    await adminPool.query(`CREATE ROLE ${appRole} LOGIN PASSWORD 'pgfin'`);
    await adminPool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${appRole}`);
    await adminPool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${appRole}`);
    await adminPool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${appRole}`);
    const appUrl = new URL(databaseUrl!);
    appUrl.username = appRole;
    appUrl.password = "pgfin";
    runtimePool = new Pool({ connectionString: appUrl.toString(), max: 8 });
    const store = new PostgresAuthorityStore(runtimePool, { profile: "multi_host_authority", schema, migrate: false });
    const driver = new PostgresAuthorityDriver(runtimePool, schema, false);
    await driver.ready;
    const storeDriver = (store as unknown as { sql: PostgresAuthorityDriver }).sql;
    let clockOverride: string | undefined;
    const wrapTenant = (target: PostgresAuthorityDriver) => {
      for (const method of ["get", "all", "run"] as const) {
        const original = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
        (target as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => withTenantContext(tenantId, () => original(...args));
      }
    };
    wrapTenant(driver);
    const actualStoreNow = storeDriver.now.bind(storeDriver);
    storeDriver.now = async () => clockOverride ?? actualStoreNow();
    const config = {
      approvedBuildDigests: [approvedBuildDigest],
      reconciliationKey: receiptKey,
      approvalVersion: "测试批准一",
      approvedQaReviewerIds: ["QA独立审核员"],
      approvedProviders: [{ approvalRef: "测试批准模型", modelDigest: `sha256:${"b".repeat(64)}`, endpointDigest: `sha256:${"c".repeat(64)}`, rateVersion: "测试费率一", currency: "USD", contextLimit: 10000, maxOutputTokens: 1000, thinking: "required", rates: { inputMicrosPerMillion: 1000000, outputMicrosPerMillion: 2000000, cacheReadMicrosPerMillion: 1000000, cacheWriteMicrosPerMillion: 1000000 } }],
    };
    service = await createCoreService(store, join(contentRoot, "content"), config);
    const scopedPrincipal = (role: "operator" | "host", id: string, engagementId?: string, grant: readonly string[] = []) => {
      const p = createPrincipal(role, id, engagementId, grant as never);
      (p as unknown as { tenant_id: string }).tenant_id = tenantId;
      return p;
    };
    const operator = scopedPrincipal("operator", "测试操作员");
    const host = scopedPrincipal("host", "主机一", undefined, ["provider_request", "provider_settle", "provider_read"]);
    const invoke = async (operation: string, principal: any, request: Record<string, unknown>) => {
      if (principal && principal.tenant_id === undefined) principal.tenant_id = tenantId;
      const response = await service!.dispatch(operation, principal, request);
      if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
      return response.data;
    };
    const initialized = await invoke("engagement.init", operator, { scope: { allowed_targets: ["https://example.invalid"], excluded_targets: [], rules_of_engagement_ref: "roe:测试授权" } });
    const engagementId = String(initialized.id);
    const f: any = {
      engagementId,
      operator,
      host,
      configuration: config,
      contentRoot: join(contentRoot, "content"),
      store,
      driver,
      setClock(iso?: string) { clockOverride = iso; },
      injectFailure() {},
      sessionRoot(...segments: string[]) { return tenantSessionRoot(join(contentRoot, "content"), tenantId, this.engagementId, ...segments); },
      engagementSessionRoot(otherEngagementId: string, ...segments: string[]) { return tenantSessionRoot(join(contentRoot, "content"), tenantId, otherEngagementId, ...segments); },
      dispatch: (operation: string, principal: unknown, request: Record<string, unknown>) => invoke(operation, principal, request),
      activation: (overrides: Record<string, unknown> = {}) => ({ engagementId, requestId: uuidv7(), expectedRevision: 0, supervisorIncarnation: "主机一:启动一:监管一", recoveryIncarnation: `恢复:${uuidv7()}`, approvedBuildDigest, ...overrides }),
    };
    try {
      return await callback(f);
    } finally {
      await service.close();
      service = undefined;
      await driver.close();
      await store.close().catch(() => {});
      await runtimePool.end();
      runtimePool = undefined;
    }
  } finally {
    await service?.close().catch(() => {});
    await runtimePool?.end().catch(() => {});
    await ownerStore.close().catch(() => {});
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await adminPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
    await adminPool.end().catch(() => {});
    await rm(contentRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function completeBlockedReview(f: any, p: any, cellIndex: number) {
  const assignment = await createPlannerAssignment(f, p, cellIndex);
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const report = await prepareEbReport(local, { assignment });
  const evidence = await uploadEbArtifact(local, report.sessionId, `残余证据-${cellIndex}`, report.host, { chunkBytes: 4 });
  let prev: string | null = null;
  for (let seq = 1; seq <= 4; seq += 1) {
    const appended = await local.dispatch("eb.history.append", local.host, {
      engagementId: p.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main", sequence: seq, previousHash: prev, event: { 内容: `残余历史${cellIndex}-${seq}` },
    });
    prev = appended.hash;
  }
  const content = {
    ...report.content,
    checklistResults: [{ itemId: "criterion:1", conclusion: "受阻", evidenceRefs: [evidence.content_ref] }],
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
  };
  const { reportBytesBase64: _b, ...fields } = content;
  const accepted = await local.dispatch("eb.report.accept", report.host, { ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: digest(content) });
  const reviewQuery = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await local.dispatch("eb.review.freeze", local.host, { ...reviewQuery, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await local.dispatch("eb.review.query", local.host, reviewQuery)).currentSnapshot!;
  const reviewAuth = await local.dispatch("eb.processing.authorize", f.operator, {
    engagementId: p.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref], expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: reviewPolicyDigest,
  });
  const reviewInput: Record<string, unknown> = {
    version: "eb.reviewer.execution/1", executionId: `reviewer:${uuidv7()}`, reviewCaseId: reviewQuery.reviewCaseId, shardId: `${assignment.assignmentId}:r${accepted.reportRevision}:shard-1`, assignmentId: assignment.assignmentId, reviewerPrincipal: "独立审核员",
    snapshotRevision: frozen.snapshotRevision, snapshotHash: frozen.snapshotHash, reportRevision: accepted.reportRevision, sourceWatermark: content.historyWatermark.throughSequence, attemptId: report.execution.fence.attemptId,
    manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, itemIds: ["criterion:1"], leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  const { requestDigest: _rd, ...intentBody } = reviewInput;
  reviewInput.requestDigest = digest(intentBody);
  const reviewJob = await local.dispatch("eb.job.enqueue", local.host, {
    engagementId: p.engagementId, requestId: `job:${reviewInput.executionId}`, kind: "review", input: reviewInput, inputDigest: digest(reviewInput), processingAuthorizationRef: reviewAuth.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
  });
  const reviewExec = await local.dispatch("eb.job.claim", local.host, { engagementId: p.engagementId, jobId: reviewJob.jobId });
  const reviewResult = {
    version: 1, shardId: reviewInput.shardId, assignmentId: snapshot.assignmentId, reviewerPrincipal: reviewInput.reviewerPrincipal, reportRevision: snapshot.reportRevision, sourceWatermark: snapshot.historyWatermark.throughSequence,
    attemptId: snapshot.solverFence.attemptId, snapshotHash: snapshot.snapshotHash, manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, items: [{ itemId: "criterion:1", verdict: "blocked" as const }],
  };
  await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, execution: reviewExec });
  await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, expectedRevision: 0, result: reviewResult });
  const reviewerStop = await claimEbStop(local, { execution: reviewExec });
  await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
  const manager = await currentEbManager(local);
  const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
  const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
  const proof = await physicalProof(local);
  await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
  const asgNow = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
  const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: snapshot.assignmentId, reviewCaseId: reviewQuery.reviewCaseId, snapshotHash: frozen.snapshotHash, reason: "策略阻断" };
  await local.dispatch("eb.assignment.decision.apply", local.host, {
    engagementId: p.engagementId, requestId: uuidv7(), expectedAssignmentRevision: asgNow.revision, decision,
    physicalStop: { assignmentId: snapshot.assignmentId, decisionId: decision.decisionId, runId: snapshot.solverFence.runId, attemptId: snapshot.solverFence.attemptId, generation: snapshot.solverFence.generation, managerEpoch: snapshot.solverFence.managerEpoch, ...proof.observation },
  });
  return { assignment, evidence };
}

test.skipIf(!databaseUrl && !requirePg)("PG 真库：残余处置域水位 CAS（含并发冲突与 READ COMMITTED 原子性）、preflight 与恢复查询", async () => {
  await withPgAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 2, 2, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const controlBefore = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const first = await completeBlockedReview(f, p, 0);
    const second = await completeBlockedReview(f, p, 1);
    const controlAfterReviews = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    expect(controlAfterReviews.revision).toBe(controlBefore.revision);

    const preflight0 = await f.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: controlAfterReviews.revision, executionGeneration: controlAfterReviews.executionGeneration });
    expect(preflight0.residualWatermark).toBe(0);
    expect(preflight0.residuals).toHaveLength(2);
    expect(preflight0.blockers.some((b: string) => b.startsWith("residual_incomplete:"))).toBe(true);

    const [r0, r1] = preflight0.residuals;
    const disposed0 = await f.dispatch("eb.residual.disposition", p.actor, {
      engagementId: p.engagementId, requestId: uuidv7(), expectedResidualWatermark: 0, kind: r0.kind, subjectId: r0.subjectId, subjectRevision: r0.subjectRevision,
      reason: "PG 域级水位第一次处置", evidenceRefs: [first.evidence.content_ref], limitations: ["PG 受阻限制一"], approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null,
    });
    expect(disposed0.residualWatermark).toBe(1);
    await expect(f.dispatch("eb.residual.disposition", p.actor, {
      engagementId: p.engagementId, requestId: uuidv7(), expectedResidualWatermark: 0, kind: r1.kind, subjectId: r1.subjectId, subjectRevision: r1.subjectRevision,
      reason: "PG 陈旧水位应被拒", evidenceRefs: [second.evidence.content_ref], limitations: ["不应落库"], approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null,
    })).rejects.toMatchObject({ code: "stale_version" });
    expect((await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).revision).toBe(controlBefore.revision);

    // 真并发竞争同一 expectedResidualWatermark=1：PG READ COMMITTED 下恰好一个成功推进到 2，另一个 stale_version 且整事务回滚。
    const race = await Promise.allSettled([[r1, second], [r0, first]].map(async ([subject, item]: any[]) => f.dispatch("eb.residual.disposition", p.actor, {
      engagementId: p.engagementId, requestId: uuidv7(), expectedResidualWatermark: 1, kind: subject.kind,
      subjectId: subject.subjectId, subjectRevision: subject.subjectRevision,
      reason: "PG 并发竞争残余水位", evidenceRefs: [item.evidence.content_ref], limitations: ["并发胜出"], approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null,
    })));
    expect(race.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
    expect(race.filter(outcome => outcome.status === "rejected").map((outcome: any) => outcome.reason?.code)).toEqual(["stale_version"]);
    expect(await f.dispatch("eb.residual.query", p.host, { engagementId: p.engagementId, subjectId: r0.subjectId })).toMatchObject({ residualWatermark: 2 });

    // 管理器恢复快照（JSON 投影 + 窄查询）在 PG RLS 下同样可用
    const recovery = await f.dispatch("eb.manager.recovery.query", p.host, { engagementId: p.engagementId, limit: 100 });
    expect(recovery.items.length).toBeGreaterThan(0);
  });
}, 300_000);

async function prepareSuccessfulReview(f: any) {
  const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
  const assignment = await createPlannerAssignment(f, p);
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const report = await prepareEbReport(local, { assignment });
  const evidence = await uploadEbArtifact(local, report.sessionId, "PG 成功收敛后的可审核证据", report.host, { chunkBytes: 4 });
  let previousHash: string | null = null;
  for (let sequence = 1; sequence <= 4; sequence += 1) {
    const appended = await local.dispatch("eb.history.append", local.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main", sequence, previousHash, event: { 内容: `PG 审核历史${sequence}` } });
    previousHash = appended.hash;
  }
  const content = { ...report.content, checklistResults: [{ itemId: "criterion:1", conclusion: "已验证", evidenceRefs: [evidence.content_ref] }], evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }] };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await local.dispatch("eb.report.accept", report.host, { ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: digest(content) });
  const query = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await local.dispatch("eb.review.freeze", local.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await local.dispatch("eb.review.query", local.host, query)).currentSnapshot!;
  const authorization = await local.dispatch("eb.processing.authorize", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref], expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: reviewPolicyDigest });
  const input: Record<string, unknown> = {
    version: "eb.reviewer.execution/1", executionId: `reviewer:${uuidv7()}`, reviewCaseId: query.reviewCaseId, shardId: `${assignment.assignmentId}:r1:shard-1`, assignmentId: assignment.assignmentId, reviewerPrincipal: "独立审核员",
    snapshotRevision: frozen.snapshotRevision, snapshotHash: frozen.snapshotHash, reportRevision: accepted.reportRevision, sourceWatermark: content.historyWatermark.throughSequence, attemptId: report.execution.fence.attemptId,
    manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, itemIds: ["criterion:1"], leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  const { requestDigest: _digest, ...intentBody } = input;
  input.requestDigest = digest(intentBody);
  const job = await local.dispatch("eb.job.enqueue", local.host, { engagementId: p.engagementId, requestId: `job:${input.executionId}`, kind: "review", input, inputDigest: digest(input), processingAuthorizationRef: authorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  const execution = await local.dispatch("eb.job.claim", local.host, { engagementId: p.engagementId, jobId: job.jobId });
  const result = { version: 1, shardId: input.shardId, assignmentId: snapshot.assignmentId, reviewerPrincipal: input.reviewerPrincipal, reportRevision: snapshot.reportRevision, sourceWatermark: snapshot.historyWatermark.throughSequence, attemptId: snapshot.solverFence.attemptId, snapshotHash: snapshot.snapshotHash, manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, items: [{ itemId: "criterion:1", verdict: "verified" as const }] };
  return { p, local, report, evidence, accepted, query, frozen, snapshot, input, execution, result };
}

test.skipIf(!databaseUrl && !requirePg)("PG 真库：finalization.preflight → seal（冻结残余限制）→ report writer/QA/publish 全链路在受限 RLS 角色下完成", async () => {
  await withPgAuthority(async f => {
    const p0 = await prepareSuccessfulReview(f);
    const { p, local, report, evidence, accepted, query, frozen, snapshot, input, execution, result } = p0;
    await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId, execution });
    await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId, expectedRevision: 0, result });
    const reviewerStop = await claimEbStop(local, { execution });
    await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
    const manager = await currentEbManager(local);
    const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
    const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
    const proof = await physicalProof(local);
    await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
    const assignment = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
    const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: snapshot.assignmentId, reviewCaseId: query.reviewCaseId, snapshotHash: frozen.snapshotHash, reason: "审核通过并停止旧执行" };
    await local.dispatch("eb.assignment.decision.apply", local.host, {
      engagementId: p.engagementId, requestId: uuidv7(), expectedAssignmentRevision: assignment.revision, decision,
      physicalStop: { assignmentId: snapshot.assignmentId, decisionId: decision.decisionId, runId: snapshot.solverFence.runId, attemptId: snapshot.solverFence.attemptId, generation: snapshot.solverFence.generation, managerEpoch: snapshot.solverFence.managerEpoch, ...proof.observation },
    });

    const planner = await prepareDecisionFor(f, p, "seal_ready");
    const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
    const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
    await ackEbEffect(local, plannerStop.target, plannerStop.claim);
    await completeModelAuditWatermark(f, p);

    const limitations = ["目标在测试窗口内不可达，未覆盖上传接口。"];
    const residualActionId = uuidv7();
    const body = { status: "unknown", host_id: p.host.id };
    await f.driver.run("INSERT INTO action_intents(action_id,run_id,generation,status,body,updated_at,tenant_id) VALUES(?,?,?,?,?,?,?)", residualActionId, String(report.execution.fence.runId), report.execution.fence.generation, "unknown", JSON.stringify(body), new Date().toISOString(), tenantId);
    const beforeDisposition = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await local.dispatch("eb.residual.disposition", p.actor, {
      requestId: `PG残余处置:${residualActionId}`, expectedRevision: beforeDisposition.revision, expectedResidualWatermark: (await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: beforeDisposition.revision, executionGeneration: beforeDisposition.executionGeneration })).residualWatermark,
      engagementId: p.engagementId, subjectId: residualActionId, subjectRevision: digest(body), kind: "action", evidenceRefs: [evidence.content_ref], reason: "PG 历史动作无法复核，保留未知事实", limitations, approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null,
    });
    await completeModelAuditWatermark(f, p);

    // 已提交 seal_ready 之前落库的历史重试记录即使 root 任务多次 UPDATE 迁移元组也不应阻断；同代自指或未决新重试仍阻断。
    const sealJobId = String(planner.request.execution.jobId);
    const olderRootJobId = uuidv7(Date.now() - 120_000);
    await f.driver.run(
      "INSERT INTO eb_jobs(job_id,engagement_id,work_item_id,kind,input_digest,input_body,budget_body,status) SELECT ?,engagement_id,?,kind,input_digest,input_body,budget_body,'failed' FROM eb_jobs WHERE job_id=?",
      olderRootJobId, uuidv7(), sealJobId,
    );
    await f.driver.run("INSERT INTO eb_planner_retries(engagement_id,root_job_id,successor_job_id,retry_ordinal,failed_at,next_attempt_at) VALUES(?,?,NULL,1,?,?)", p.engagementId, olderRootJobId, new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 60_000).toISOString());
    await f.driver.run("UPDATE eb_jobs SET status='cancelled' WHERE job_id=?", olderRootJobId);
    await f.driver.run("UPDATE eb_jobs SET status='failed' WHERE job_id=?", olderRootJobId);

    const preSealControl = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const supersededPreflight = await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: preSealControl.revision, executionGeneration: preSealControl.executionGeneration });
    expect(supersededPreflight.blockers.some((blocker: string) => blocker.startsWith("planner_retry:"))).toBe(false);

    await f.driver.run("INSERT INTO eb_planner_retries(engagement_id,root_job_id,successor_job_id,retry_ordinal,failed_at,next_attempt_at) VALUES(?,?,NULL,1,?,?)", p.engagementId, sealJobId, new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
    const selfRetryPreflight = await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: preSealControl.revision, executionGeneration: preSealControl.executionGeneration });
    expect(selfRetryPreflight.blockers).toContain(`planner_retry:${sealJobId}`);
    await f.driver.run("DELETE FROM eb_planner_retries WHERE engagement_id=? AND root_job_id=?", p.engagementId, sealJobId);

    const preflight = await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: preSealControl.revision, executionGeneration: preSealControl.executionGeneration });
    expect(preflight.blockers).toEqual([]);

    const sealed = await local.dispatch("eb.finalization.seal", p.host, {
      requestId: "PG封板请求", expectedRevision: preSealControl.revision, engagementId: p.engagementId, executionGeneration: preSealControl.executionGeneration,
      scopeRevision: planner.request.decision.scopeRevision, taskManifestRevision: planner.request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0,
      residualManifestDigest: preflight.residualManifestDigest, plannerDecisionRef: plannerReceipt.decisionId,
    });
    expect(sealed).toMatchObject({ phase: "source_set_frozen", launchGate: "closed" });
    const manifest = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
    expect(manifest.residualLimitations).toEqual(limitations);
    const sourceSnapshot = await local.dispatch("eb.source.open", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
    expect(sourceSnapshot.sourceReadSeq).toBeGreaterThan(0);
    const coverage = await local.dispatch("eb.coverage.query", p.host, { engagementId: p.engagementId, scopeRevision: planner.request.decision.scopeRevision, planRevision: planner.request.decision.planRevision });
    const base = { p, local, report, evidence, accepted, query, frozen, snapshot, input, execution, result, planner, sealed, manifest, coverage };
    const derived = deriveFinalReportLimitations({ coverage: base.coverage.bindings, sourceManifest: base.manifest, residualLimitations: base.manifest.residualLimitations });

    const bindings = coverage.bindings;
    const cell = bindings.find((item: any) => base.snapshot.coverageCellRefs.includes(item.cellId)) ?? bindings[0];
    const finding = { findingId: "finding:PG非空", title: "授权边界内发现", assetRefs: [cell.assetId], category: "authorization", severity: "medium" as const, confidence: "high" as const, impact: "影响。", reproduction: "复现。", evidenceRefs: [evidence.content_ref], reviewVerdictRefs: [`${query.reviewCaseId}@${digest(result)}`], reportRefs: [`${snapshot.reportId}@${accepted.reportRevision}`], coverageCellRefs: [cell.cellId], remediation: "修复。", status: "verified" as const };
    const ir = {
      engagementId: p.engagementId, finalReportRevision: 1, sourceManifestDigest: String(sealed.sourceManifestDigest), summary: { assets: new Set(bindings.map((item: any) => item.assetId)).size, testItems: new Set(bindings.map((item: any) => item.testItemId)).size, findings: 1, blockers: 0 },
      scopeAndAuthorization: { scopeRevision: planner.request.decision.scopeRevision }, methodology: { mode: "权威复核", taskManifestRevision: manifest.taskManifestRevision },
      coverage: bindings.map((item: any) => ({ coverageCellRef: item.cellId, status: item.status })).sort((a: any, b: any) => a.coverageCellRef < b.coverageCellRef ? -1 : 1),
      findings: [finding], limitations: derived, remediation: [{ findingId: finding.findingId, priority: "medium", action: "修复。" }],
      audit: { reviewedBy: "独立审核员", representedReportRefs: [`${snapshot.reportId}@${accepted.reportRevision}`], sourceReadSeq: manifest.sourceReadSeq },
    };
    validateContract("ebFinalReportIr" as never, ir as never);
    expect(ir.limitations.every(line => !line.startsWith("source:"))).toBe(true);
    expect(ir.limitations).toContain(limitations[0]);

    const authorizeReport = (role: "writer" | "qa", subjectPrincipal?: string) => local.dispatch("eb.processing.authorize", p.actor, { engagementId: p.engagementId, requestId: `PG报告授权:${role}:${uuidv7()}`, roles: [role], sourceRefs: [], expiresAt: "2099-11-21T00:00:00.000Z", budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: digest({ role }), approvalRef: "测试批准模型", ...(subjectPrincipal ? { subjectPrincipal } : {}) });
    const job = async (role: "writer" | "qa", authorizationRef: string, request: Record<string, unknown>) => {
      const command = { version: role === "writer" ? "eb.report.writer-job/3" : "eb.report.qa-job/3", request };
      const ref = await local.dispatch("eb.job.enqueue", local.host, { engagementId: local.engagementId, requestId: `pg-report-${role}:${request.requestId}`, kind: role, input: command, inputDigest: digest(command), processingAuthorizationRef: authorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
      return local.dispatch("eb.job.claim", local.host, { engagementId: local.engagementId, jobId: ref.jobId });
    };

    const writerAuth = await authorizeReport("writer");
    const qaAuth = await authorizeReport("qa", "QA独立审核员");
    const markdown = renderAuthorityMarkdown(ir as never);
    const controlAfterSeal = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const writerRequest = { requestId: `PG报告Writer:${uuidv7()}`, expectedRevision: controlAfterSeal.revision, engagementId: p.engagementId, ir, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(ir as never), createdAt: new Date().toISOString() };
    const writerExecution = await job("writer", String(writerAuth.processingAuthorizationRef), writerRequest as unknown as Record<string, unknown>);
    await local.dispatch("eb.report.writer.commit", p.host, { ...writerRequest, execution: writerExecution });
    const artifact = await local.dispatch("eb.report.revision.query", p.host, { engagementId: p.engagementId, finalReportRevision: 1 });
    expect(artifact.status).toBe("qa_running");

    const controlAfterWriter = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const qaRequest = { requestId: `PG报告QA:${uuidv7()}`, expectedRevision: controlAfterWriter.revision, engagementId: p.engagementId, finalReportRevision: 1, executionGeneration: sealed.executionGeneration, sourceManifestDigest: sealed.sourceManifestDigest, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef) };
    const qaExecution = await job("qa", String(qaAuth.processingAuthorizationRef), qaRequest as unknown as Record<string, unknown>);
    const qa = await local.dispatch("eb.report.qa.commit", p.host, { ...qaRequest, execution: qaExecution });
    expect(qa).toMatchObject({ status: "qa_passed", issues: [] });

    const controlAfterQa = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const publishedAt = new Date().toISOString();
    const publication = await local.dispatch("eb.report.publish", p.actor, { requestId: `PG报告发布:${uuidv7()}`, expectedRevision: controlAfterQa.revision, engagementId: p.engagementId, finalReportRevision: 1, executionGeneration: sealed.executionGeneration, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, destination: "local_download", publicationId: `publication:${uuidv7()}`, publishedAt });
    expect(publication.publishedBy).toBe(p.actor.id);
    const persisted = await f.dispatch("eb.report.artifact.query", p.actor, { engagementId: p.engagementId });
    expect(persisted).toMatchObject({ reportRevision: 1, status: "published", markdown, publication });
    expect(await local.dispatch("eb.finalization.query", p.host, { engagementId: p.engagementId })).toMatchObject({ phase: "published", launchGate: "closed" });
  });
}, 300_000);
