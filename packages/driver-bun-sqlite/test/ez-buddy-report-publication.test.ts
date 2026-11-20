import { expect, test } from "bun:test";
import { operationContract } from "@taric/schemas";
import { createPrincipal, digest } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecision } from "./helpers/planner-decision.js";

const REPORT_PUBLICATION_OPERATIONS = [
  "eb.report.ir.commit",
  "eb.report.artifact.commit",
  "eb.report.qa.commit",
  "eb.report.publish",
  "eb.report.revision.query",
] as const;

function markdownDigest(markdown: string): string {
  return `sha256:${new Bun.CryptoHasher("sha256").update(markdown).digest("hex")}`;
}

function reportIr(input: { engagementId: string; executionGeneration: number; sourceManifestDigest: string }) {
  return {
    engagementId: input.engagementId,
    finalReportRevision: 1,
    sourceManifestDigest: input.sourceManifestDigest,
    summary: { assets: 1, testItems: 1, findings: 1, blockers: 0 },
    scopeAndAuthorization: { scopeRevision: "范围:当前" },
    methodology: { mode: "授权人工复核与自动化证据链" },
    coverage: [{ coverageCellRef: "cell:回环登录页", status: "tested", evidenceRefs: ["artifact:证据一"] }],
    findings: [{
      findingId: "finding:一",
      title: "回绕跳转缺少固定校验",
      assetRefs: ["https://example.invalid"],
      category: "redirect",
      severity: "medium",
      confidence: "high",
      impact: "可信回环目标可被诱导跳转。",
      reproduction: "携带指定回环参数访问登录入口。",
      evidenceRefs: ["artifact:证据一"],
      reviewVerdictRefs: ["review:一"],
      remediation: "固定允许回环清单并拒绝外部目标。",
      status: "verified",
    }],
    limitations: ["本次仅覆盖批准范围。"],
    remediation: [{ findingId: "finding:一", priority: "high", action: "固定允许回环清单" }],
    audit: { reviewedBy: "reviewer:报告审核员", sourceReadSeq: 1 },
  };
}

test("报告IR、Markdown Artifact、QA与发布操作注册为严格合同", () => {
  for (const operation of REPORT_PUBLICATION_OPERATIONS) {
    expect(operationContract(operation)).toMatchObject({
      operation,
      extension_contract_version: "ez-buddy-workbench/17",
    });
  }
  expect(operationContract("eb.report.publish")).toMatchObject({ roles: ["operator"], mutates_authority: true });
});

test("报告流水线绑定来源、Artifact摘要并只允许操作者发布", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready");
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const receipt = await local.dispatch("eb.planner.commit", p.host, request);
    const stop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, stop.target, stop.claim);
    const beforeSeal = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const sealed = await local.dispatch("eb.finalization.seal", p.host, {
      requestId: "封板请求:报告流水线", expectedRevision: beforeSeal.revision,
      engagementId: p.engagementId, executionGeneration: beforeSeal.executionGeneration,
      scopeRevision: request.decision.scopeRevision, taskManifestRevision: request.decision.planRevision,
      candidateIntakeWatermark: 0, dispositionWatermark: 0, residualManifestDigest: digest([]),
      plannerDecisionRef: receipt.decisionId,
    });

    const manifest = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
    expect(manifest.entries.every(entry => Array.isArray(entry.coverageCellRefs) && !("coverageKey" in entry))).toBeTrue();
    const ir = reportIr({ engagementId: p.engagementId, executionGeneration: sealed.executionGeneration, sourceManifestDigest: String(sealed.sourceManifestDigest) });
    const revision = await local.dispatch("eb.report.ir.commit", p.host, {
      engagementId: p.engagementId, requestId: "报告IR:一", expectedRevision: sealed.revision, ir,
    });
    expect(revision).toMatchObject({ reportRevision: 1, status: "draft", artifactRef: null });

    const markdown = "# 授权渗透测试正式报告\n\n范围与授权记录：已冻结。\n";
    const artifact = await local.dispatch("eb.report.artifact.commit", p.host, {
      engagementId: p.engagementId, requestId: "报告Artifact:一", expectedRevision: sealed.revision + 1,
      finalReportRevision: 1, markdownBase64: Buffer.from(markdown, "utf8").toString("base64"),
      markdownDigest: markdownDigest(markdown), createdAt: "2026-11-21T02:00:00.000Z",
    });
    expect(artifact).toMatchObject({ mediaType: "text/markdown; charset=utf-8", byteLength: Buffer.byteLength(markdown, "utf8") });

    const qa = await local.dispatch("eb.report.qa.commit", p.host, {
      engagementId: p.engagementId, requestId: "报告QA:一", expectedRevision: sealed.revision + 2,
      finalReportRevision: 1, executionGeneration: sealed.executionGeneration, sourceManifestDigest: sealed.sourceManifestDigest,
      artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest,
      qaPrincipalId: "reviewer:独立QA", reviewerApprovalId: "approval:独立QA", passed: true, issues: [],
    });
    expect(qa).toMatchObject({ passed: true, status: "ready_to_publish" });

    const publishRequest = {
      engagementId: p.engagementId, requestId: "报告发布:一", expectedRevision: sealed.revision + 3,
      finalReportRevision: 1, executionGeneration: sealed.executionGeneration,
      artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest,
      destination: "local_download", publicationId: "publication:一", publishedAt: "2026-11-21T02:01:00.000Z",
    };
    const publisher = createPrincipal("operator", f.operator.id, p.engagementId, ["operator"]);
    await expect(local.dispatch("eb.report.publish", createPrincipal("reviewer", "reviewer:独立QA", p.engagementId, [], {
      capability: "model", model: "qa-model", prompt_digest: markdownDigest("QA提示词"), ruleset_digest: markdownDigest("QA规则"),
    }), publishRequest))
      .rejects.toMatchObject({ code: "authorization_error" });
    const publication = await local.dispatch("eb.report.publish", publisher, publishRequest);
    expect(publication).toMatchObject({ destination: "local_download", publishedBy: publisher.id });
    expect(await local.dispatch("eb.report.revision.query", p.host, { engagementId: p.engagementId, finalReportRevision: 1 }))
      .toMatchObject({ status: "published", artifactDigest: artifact.artifactDigest });

    await f.driver.run("UPDATE eb_engagement_control SET revision=revision+1,execution_generation=execution_generation+1 WHERE engagement_id=?", p.engagementId);
    await expect(local.dispatch("eb.report.publish", publisher, {
      ...publishRequest, requestId: "报告发布:旧代际", expectedRevision: sealed.revision + 4,
    })).rejects.toMatchObject({ code: "stale_version" });
  });
}, 60_000);

test("QA重新校验Markdown Artifact字节摘要", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready");
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const receipt = await local.dispatch("eb.planner.commit", p.host, request);
    const stop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, stop.target, stop.claim);
    const beforeSeal = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const sealed = await local.dispatch("eb.finalization.seal", p.host, {
      requestId: "封板请求:摘要", expectedRevision: beforeSeal.revision, engagementId: p.engagementId,
      executionGeneration: beforeSeal.executionGeneration, scopeRevision: request.decision.scopeRevision,
      taskManifestRevision: request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0,
      residualManifestDigest: digest([]), plannerDecisionRef: receipt.decisionId,
    });
    const ir = reportIr({ engagementId: p.engagementId, executionGeneration: sealed.executionGeneration, sourceManifestDigest: String(sealed.sourceManifestDigest) });
    await local.dispatch("eb.report.ir.commit", p.host, { engagementId: p.engagementId, requestId: "报告IR:摘要", expectedRevision: sealed.revision, ir });
    const markdown = "# 摘要校验报告\n";
    const artifact = await local.dispatch("eb.report.artifact.commit", p.host, {
      engagementId: p.engagementId, requestId: "报告Artifact:摘要", expectedRevision: sealed.revision + 1,
      finalReportRevision: 1, markdownBase64: Buffer.from(markdown).toString("base64"),
      markdownDigest: markdownDigest(markdown), createdAt: "2026-11-21T02:02:00.000Z",
    });
    await f.driver.run("UPDATE eb_report_artifacts SET body_base64=? WHERE artifact_digest=?", Buffer.from("# 被替换字节\n").toString("base64"), artifact.artifactDigest);
    await expect(local.dispatch("eb.report.qa.commit", p.host, {
      engagementId: p.engagementId, requestId: "报告QA:摘要", expectedRevision: sealed.revision + 2,
      finalReportRevision: 1, executionGeneration: sealed.executionGeneration, sourceManifestDigest: sealed.sourceManifestDigest,
      artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest,
      qaPrincipalId: "reviewer:独立QA", reviewerApprovalId: "approval:独立QA", passed: true, issues: [],
    })).rejects.toMatchObject({ code: "artifact_integrity_failed" });
  });
}, 60_000);
