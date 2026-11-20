import { expect, test } from "bun:test";
import { digest, renderAuthorityMarkdown, uuidv7 } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecision } from "./helpers/planner-decision.js";
import type { JsonObject } from "@taric/schemas";

const sha256 = (value: string | Uint8Array) => `sha256:${new Bun.CryptoHasher("sha256").update(value).digest("hex")}`;

async function sealPlanner(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const { p, request } = await prepareDecision(f, "seal_ready");
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const receipt = await local.dispatch("eb.planner.commit", p.host, request);
  const stop = await claimEbStop(local, { execution: request.execution });
  await ackEbEffect(local, stop.target, stop.claim);
  const before = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const sealed = await local.dispatch("eb.finalization.seal", p.host, {
    requestId: "封板请求:报告权威", expectedRevision: before.revision, engagementId: p.engagementId,
    executionGeneration: before.executionGeneration, scopeRevision: request.decision.scopeRevision,
    taskManifestRevision: request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0,
    residualManifestDigest: digest([]), plannerDecisionRef: receipt.decisionId,
  });
  const manifest = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
  const coverage = await local.dispatch("eb.coverage.query", p.host, { engagementId: p.engagementId, scopeRevision: request.decision.scopeRevision, planRevision: request.decision.planRevision });
  return { local, p, request, sealed, manifest, coverage: coverage as { bindings: Array<{ cellId: string; assetId: string; testItemId: string; status: string }> } };
}

function ir(base: Awaited<ReturnType<typeof sealPlanner>>, overrides: Record<string, unknown> = {}) {
  const bindings = base.coverage.bindings;
  return {
    engagementId: base.p.engagementId, finalReportRevision: 1, sourceManifestDigest: String(base.sealed.sourceManifestDigest),
    summary: { assets: new Set(bindings.map(cell => cell.assetId)).size, testItems: new Set(bindings.map(cell => cell.testItemId)).size, findings: 0, blockers: bindings.filter(cell => cell.status === "blocked").length },
    scopeAndAuthorization: { scopeRevision: base.request.decision.scopeRevision }, methodology: { mode: "权威复核" },
    coverage: bindings.map(cell => ({ coverageCellRef: cell.cellId, status: cell.status })).sort((a, b) => a.coverageCellRef < b.coverageCellRef ? -1 : 1),
    findings: [], limitations: bindings.filter(cell => cell.status !== "tested" && cell.status !== "not_applicable").map(cell => `coverage:${cell.cellId}:${cell.status}`).sort(),
    remediation: [], audit: { reviewedBy: "", sourceReadSeq: base.manifest.sourceReadSeq },
    ...overrides,
  };
}

async function job(f: Awaited<ReturnType<typeof sealPlanner>>["local"], role: "writer" | "qa", authorizationRef: string, command: JsonObject) {
  const ref = await f.dispatch("eb.job.enqueue", f.host, {
    engagementId: f.engagementId, requestId: `report-${role}:${uuidv7()}`, kind: role, input: command,
    inputDigest: digest(command), processingAuthorizationRef: authorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
  });
  return f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: ref.jobId });
}

async function authorize(base: Awaited<ReturnType<typeof sealPlanner>>, role: "writer" | "qa") {
  return base.local.dispatch("eb.processing.authorize", base.p.actor, {
    engagementId: base.p.engagementId, requestId: `report-auth-${role}:${uuidv7()}`, roles: [role], sourceRefs: [],
    expiresAt: "2099-11-21T00:00:00.000Z", budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
    policyDigest: digest({ role }), approvalRef: "测试批准模型",
  });
}

test("Writer与QA Job原子提交且Authority重算发布状态", async () => {
  await withEbAuthority(async f => {
    const base = await sealPlanner(f);
    const writerAuth = await authorize(base, "writer"), qaAuth = await authorize(base, "qa");
    const firstIr = ir(base, { coverage: [] });
    const firstMarkdown = renderAuthorityMarkdown(firstIr as never);
    const firstExecution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), { version: "eb.report.writer-job/2", ir: firstIr });
    await expect(base.local.dispatch("eb.report.writer.commit", base.p.host, {
      engagementId: base.p.engagementId, requestId: "报告Writer:失败", expectedRevision: base.sealed.revision, execution: firstExecution,
      ir: firstIr, markdownBase64: Buffer.from(firstMarkdown).toString("base64"), markdownDigest: sha256(firstMarkdown),
      renderDigest: digest(firstIr as never), createdAt: "2026-11-21T03:00:00.000Z",
    })).resolves.toMatchObject({ reportRevision: 1, status: "qa_running" });
    const firstArtifact = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 1 });
    const qaExecutionBad = await job(base.local, "qa", String(qaAuth.processingAuthorizationRef), { version: "eb.report.qa-job/2", finalReportRevision: 1 });
    const failed = await base.local.dispatch("eb.report.qa.commit", base.p.host, {
      engagementId: base.p.engagementId, requestId: "报告QA:失败", expectedRevision: base.sealed.revision + 1, finalReportRevision: 1,
      executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest,
      artifactRef: firstArtifact.artifactRef, artifactDigest: firstArtifact.artifactDigest, qaPrincipalId: "reviewer:独立QA",
      reviewerApprovalId: String(qaAuth.processingAuthorizationRef), execution: qaExecutionBad,
    });
    expect(failed).toMatchObject({ status: "qa_failed", issues: [expect.objectContaining({ code: "coverage_mismatch" })] });

    const goodIr = ir(base, { finalReportRevision: 2 });
    const markdown = renderAuthorityMarkdown(goodIr as never);
    const execution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), { version: "eb.report.writer-job/2", ir: goodIr });
    await base.local.dispatch("eb.report.writer.commit", base.p.host, {
      engagementId: base.p.engagementId, requestId: "报告Writer:通过", expectedRevision: base.sealed.revision + 2, execution, ir: goodIr,
      markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(goodIr as never), createdAt: "2026-11-21T03:01:00.000Z",
    });
    const artifact = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 2 });
    const qaExecution = await job(base.local, "qa", String(qaAuth.processingAuthorizationRef), { version: "eb.report.qa-job/2", finalReportRevision: 2 });
    const qa = await base.local.dispatch("eb.report.qa.commit", base.p.host, {
      engagementId: base.p.engagementId, requestId: "报告QA:通过", expectedRevision: base.sealed.revision + 3, finalReportRevision: 2,
      executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest,
      artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "reviewer:独立QA",
      reviewerApprovalId: String(qaAuth.processingAuthorizationRef), execution: qaExecution,
    });
    expect(qa).toMatchObject({ status: "qa_passed", issues: [] });
    const publication = await base.local.dispatch("eb.report.publish", base.p.actor, {
      engagementId: base.p.engagementId, requestId: "报告发布:权威", expectedRevision: base.sealed.revision + 4, finalReportRevision: 2,
      executionGeneration: base.sealed.executionGeneration, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest,
      destination: "local_download", publicationId: "publication:权威", publishedAt: "2026-11-21T03:02:00.000Z",
    });
    expect(publication).toMatchObject({ destination: "local_download", publishedBy: base.p.actor.id });
    await f.driver.run("UPDATE eb_engagement_control SET revision=revision+1,execution_generation=execution_generation+1 WHERE engagement_id=?", base.p.engagementId);
    await expect(base.local.dispatch("eb.report.publish", base.p.actor, {
      engagementId: base.p.engagementId, requestId: "报告发布:旧代际", expectedRevision: base.sealed.revision + 5, finalReportRevision: 2,
      executionGeneration: base.sealed.executionGeneration, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest,
      destination: "local_download", publicationId: "publication:旧代际", publishedAt: "2026-11-21T03:03:00.000Z",
    })).rejects.toMatchObject({ code: "stale_version" });
  });
}, 60_000);
