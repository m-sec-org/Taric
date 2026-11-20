import { expect, test } from "bun:test";
import { operationContract } from "@taric/schemas";
import { validateContract } from "@taric/core";
import { createHash } from "node:crypto";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecision } from "./helpers/planner-decision.js";

const REPORTING_OPERATIONS = [
  "eb.finalization.seal",
  "eb.finalization.reopen",
  "eb.finalization.query",
  "eb.source.open",
  "eb.source.page",
  "eb.source.freeze",
  "eb.source.query",
  "eb.residual.disposition",
  "eb.residual.query",
] as const;

test("最终化、来源与残余操作注册为当前严格合同", () => {
  for (const operation of REPORTING_OPERATIONS) {
    expect(operationContract(operation)).toMatchObject({
      operation,
      extension_contract_version: "ez-buddy-workbench/16",
    });
  }
  expect(operationContract("eb.finalization.seal")).toMatchObject({ roles: ["host"], mutates_authority: true });
  expect(operationContract("eb.finalization.reopen")).toMatchObject({ roles: ["operator"], mutates_authority: true });
  expect(operationContract("eb.source.open")).toMatchObject({ roles: ["host"], mutates_authority: false });
  expect(operationContract("eb.source.page")).toMatchObject({ roles: ["host"], mutates_authority: false });
  expect(operationContract("eb.source.freeze")).toMatchObject({ roles: ["host"], mutates_authority: false });
  expect(operationContract("eb.residual.disposition")).toMatchObject({ roles: ["operator"], mutates_authority: true });
});

test("封板完整校验候选未知停止与残余后冻结来源", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready");
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const plannerStop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, plannerStop.target, plannerStop.claim);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const baseIntent = {
      requestId: "封板请求:完整",
      expectedRevision: control.revision,
      engagementId: p.engagementId,
      executionGeneration: control.executionGeneration,
      scopeRevision: request.decision.scopeRevision,
      taskManifestRevision: request.decision.planRevision,
      candidateIntakeWatermark: 0,
      dispositionWatermark: 0,
      residualManifestDigest: digest([]),
      plannerDecisionRef: receipt.decisionId,
    };

    await expect(f.dispatch("eb.finalization.seal", p.host, { ...baseIntent, plannerDecisionRef: "" })).rejects.toMatchObject({ code: "finalization_intent_required" });
    await f.driver.run("UPDATE eb_runtime_effects SET status='unknown' WHERE engagement_id=? AND run_id=? AND attempt_id=? AND kind='stop'", p.engagementId, request.execution.fence.runId, request.execution.fence.attemptId);
    await expect(f.dispatch("eb.finalization.seal", p.host, baseIntent)).rejects.toMatchObject({ code: "physical_stop_unknown" });
    await f.driver.run("UPDATE eb_runtime_effects SET status='applied' WHERE engagement_id=? AND run_id=? AND attempt_id=? AND kind='stop'", p.engagementId, request.execution.fence.runId, request.execution.fence.attemptId);

    await f.driver.run(
      "INSERT INTO action_intents(action_id,run_id,generation,status,body,updated_at) VALUES(?,?,?,?,?,?)",
      "动作:残余", request.execution.fence.runId, request.execution.fence.generation, "unknown", JSON.stringify({ status: "unknown", host_id: p.host.id }), "2026-11-21T00:00:00.000Z",
    );
    await expect(f.dispatch("eb.finalization.seal", p.host, baseIntent)).rejects.toMatchObject({ code: "residual_incomplete" });

    const residual = await f.dispatch("eb.residual.disposition", f.operator, {
      requestId: "残余请求:动作", expectedRevision: control.revision, engagementId: p.engagementId,
      subjectId: "动作:残余", subjectRevision: digest({ status: "unknown", host_id: p.host.id }),
      kind: "action", evidenceRefs: [p.artifact.content_ref], reason: "历史动作无法复核，保留未知事实",
      limitations: ["不计入已验证结论"], approvedPolicyDigest: digest({ policy: "残余处置" }), expiresAt: null,
    });
    expect(residual).toMatchObject({ originalStatus: "unknown", dispositionStatus: "accepted_with_limitations" });
    const residualManifest = digest([{ subjectId: "动作:残余", dispositionStatus: "accepted_with_limitations" }]);
    const afterResidual = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const source = { ref: p.artifact.content_ref, hash: `sha256:${createHash("sha256").update(p.bytes).digest("hex")}`, watermark: p.artifact.version, visibility: "shared", assignmentId: null };
    await f.dispatch("eb.candidate.intake", p.host, {
      requestId: "候选请求:缺口", engagementId: p.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:缺口", sourceRefs: [source], sourceWatermark: p.artifact.version,
      createdAt: "2026-11-21T00:00:00.000Z", expiresAt: "2099-11-21T00:00:00.000Z", consumerKind: "planner", policyRevision: "候选策略:封板",
    });
    await expect(f.dispatch("eb.finalization.seal", p.host, { ...baseIntent, expectedRevision: afterResidual.revision, candidateIntakeWatermark: 1, dispositionWatermark: 0, residualManifestDigest: residualManifest })).rejects.toMatchObject({ code: "candidate_incomplete" });
    await f.dispatch("eb.candidate.dispose", f.operator, {
      requestId: "候选处置:缺口", engagementId: p.engagementId, candidateId: "候选:缺口", expectedRevision: 1,
      disposition: { kind: "excluded", reason: "补齐候选处置缺口", authorizationRef: "测试授权", limitationRef: "限制:缺口" },
    });
    for (let index = 1; index <= 401; index += 1) {
      await f.dispatch("eb.candidate.intake", p.host, {
        requestId: `候选请求:${index}`, engagementId: p.engagementId, executionGeneration: control.executionGeneration,
        candidateId: `候选:${index}`, sourceRefs: [source], sourceWatermark: p.artifact.version,
        createdAt: "2026-11-21T00:00:00.000Z", expiresAt: "2099-11-21T00:00:00.000Z", consumerKind: "planner", policyRevision: "候选策略:封板",
      });
      await f.dispatch("eb.candidate.dispose", f.operator, {
        requestId: `候选处置:${index}`, engagementId: p.engagementId, candidateId: `候选:${index}`, expectedRevision: 1,
        disposition: { kind: "excluded", reason: "测试用途，不进入结论", authorizationRef: "测试授权", limitationRef: "限制:测试" },
      });
    }
    const beforeSeal = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const intent = { ...baseIntent, expectedRevision: beforeSeal.revision, candidateIntakeWatermark: 402, dispositionWatermark: 402, residualManifestDigest: residualManifest };
    const sealed = await f.dispatch("eb.finalization.seal", p.host, intent);
    expect(sealed).toMatchObject({ phase: "source_set_frozen", launchGate: "closed", executionGeneration: control.executionGeneration });
    expect(String(sealed.sourceManifestDigest)).toMatch(/^sha256:/);

    const opened = await f.dispatch("eb.source.open", p.host, { engagementId: p.engagementId, executionGeneration: control.executionGeneration });
    const pages = [];
    let cursor: string | null = null;
    do {
      const page = await f.dispatch("eb.source.page", p.host, { engagementId: p.engagementId, snapshotId: opened.snapshotId, cursor, limit: 2 });
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(pages.length).toBeGreaterThanOrEqual(3);
    expect(pages.at(-1)).toMatchObject({ complete: true, nextCursor: null });
    const frozen = await f.dispatch("eb.source.freeze", p.host, { engagementId: p.engagementId, snapshotId: opened.snapshotId });
    expect(frozen.digest).toBe(sealed.sourceManifestDigest);
    const corruptCursor = (pages[0].nextCursor ?? "").replace(/^./, value => value === "A" ? "B" : "A");
    await expect(f.dispatch("eb.source.page", p.host, { engagementId: p.engagementId, snapshotId: opened.snapshotId, cursor: corruptCursor, limit: 2 })).rejects.toMatchObject({ code: "invalid_cursor" });
    const skipCursorBody = JSON.parse(Buffer.from(pages[0].nextCursor ?? "", "base64url").toString("utf8")) as { scanned: number };
    skipCursorBody.scanned = opened.total - 200;
    const skipCursor = Buffer.from(JSON.stringify(skipCursorBody)).toString("base64url");
    await expect(f.dispatch("eb.source.page", p.host, { engagementId: p.engagementId, snapshotId: opened.snapshotId, cursor: skipCursor, limit: 200 })).rejects.toMatchObject({ code: "invalid_cursor" });

    await f.dispatch("eb.candidate.intake", p.host, {
      requestId: "候选请求:迟到", engagementId: p.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:迟到", sourceRefs: [source], sourceWatermark: p.artifact.version,
      createdAt: "2026-11-21T01:00:00.000Z", expiresAt: "2099-11-21T00:00:00.000Z", consumerKind: "planner", policyRevision: "候选策略:封板",
    });
    expect(await f.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: control.executionGeneration })).toMatchObject({ digest: sealed.sourceManifestDigest });
    const late = await f.dispatch("eb.candidate.barrier", p.host, { engagementId: p.engagementId, executionGeneration: control.executionGeneration, expectedIntakeWatermark: 403 });
    expect(late).toMatchObject({ count: 403, unresolvedCount: 1 });

    const reopened = await f.dispatch("eb.finalization.reopen", f.operator, {
      requestId: "重开请求:一", expectedRevision: beforeSeal.revision + 1, engagementId: p.engagementId,
      reason: "需要追加授权测试", scopeRevision: request.decision.scopeRevision,
    });
    expect(reopened).toMatchObject({ phase: "reopened", launchGate: "closed", executionGeneration: control.executionGeneration + 1 });
    expect(await f.dispatch("eb.finalization.query", p.host, { engagementId: p.engagementId })).toMatchObject({ executionGeneration: control.executionGeneration + 1, historicalSourceManifestDigest: sealed.sourceManifestDigest });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_source_manifests")).toEqual({ count: 1 });
  });
}, 60_000);

test("来源分页合同允许字符串状态水位", () => {
  expect(() => validateContract("ebSourcePage", {
    snapshotId: "019a0000-0000-7000-8000-000000000004",
    sourceReadSeq: 10,
    entries: [],
    nextCursor: null,
    complete: true,
    incomplete: false,
    authorityReadSeq: 10,
    executionReadSeq: 3,
    artifactCatalogWatermark: 4,
    artifactIndexWatermark: 4,
    historyDurableWatermark: 5,
    historySidecarStatus: "complete",
    historyIndexStatus: "complete",
  })).not.toThrow();
});

test("资产重写清空当前范围计划指针后旧意图不能封板", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready");
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const stop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, stop.target, stop.claim);
    const product = await p.query();
    await p.call("eb.asset.put", { requestId: uuidv7(), expectedRevision: product.revision, assets: [{ kind: "url", canonicalTarget: "http://127.0.0.1/", tags: [] }] });
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await expect(f.dispatch("eb.finalization.seal", p.host, {
      requestId: "封板请求:旧指针", expectedRevision: control.revision, engagementId: p.engagementId,
      executionGeneration: control.executionGeneration, scopeRevision: request.decision.scopeRevision,
      taskManifestRevision: request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0,
      residualManifestDigest: digest([]), plannerDecisionRef: receipt.decisionId,
    })).rejects.toMatchObject({ code: "stale_version" });
  });
}, 60_000);

test("封板要求全部Job完成且没有活动执行或待重试", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready");
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const stop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, stop.target, stop.claim);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const intent = {
      requestId: "封板请求:任务收敛", expectedRevision: control.revision, engagementId: p.engagementId,
      executionGeneration: control.executionGeneration, scopeRevision: request.decision.scopeRevision,
      taskManifestRevision: request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0,
      residualManifestDigest: digest([]), plannerDecisionRef: receipt.decisionId,
    };
    await f.driver.run("UPDATE eb_jobs SET status='failed' WHERE job_id=?", request.execution.jobId);
    await expect(f.dispatch("eb.finalization.seal", p.host, intent)).rejects.toMatchObject({ code: "conflict" });
    await f.driver.run("UPDATE eb_jobs SET status='completed' WHERE job_id=?", request.execution.jobId);
    await f.driver.run("UPDATE eb_jobs SET active_run_ref=? WHERE job_id=?", request.execution.fence.runId, request.execution.jobId);
    await expect(f.dispatch("eb.finalization.seal", p.host, intent)).rejects.toMatchObject({ code: "conflict" });
    await f.driver.run("UPDATE eb_jobs SET active_run_ref=NULL WHERE job_id=?", request.execution.jobId);
    await f.driver.run("INSERT INTO eb_planner_retries(engagement_id,root_job_id,successor_job_id,retry_ordinal,failed_at,next_attempt_at) VALUES(?,?,NULL,1,?,?)", p.engagementId, request.execution.jobId, new Date().toISOString(), new Date(Date.now() + 60000).toISOString());
    await expect(f.dispatch("eb.finalization.seal", p.host, intent)).rejects.toMatchObject({ code: "conflict" });
  });
}, 60_000);
