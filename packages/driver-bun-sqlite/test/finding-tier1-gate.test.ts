import { expect, test } from "bun:test";
import { createPrincipal, uuidv7 } from "@taric/core";
import { withEbAuthority, prepareEbReport, uploadEbArtifact, ebDigest } from "../../core/test/helpers/ez-buddy.mjs";
import { calibratedPositiveEvidenceRefs } from "../../core/dist/ez-buddy/reviewers.js";

function findingsReportJson(evidenceRefs: string[], withFinding: boolean): string {
  return JSON.stringify({
    version: "eb.solver.findings/1",
    findings: withFinding
      ? [{
          title: "疑似命令注入",
          category: "rce",
          severity: "high",
          confidence: "high",
          impact: "可执行系统命令",
          reproduction: "复现步骤",
          remediation: "修复建议",
          evidenceRefs,
        }]
      : [],
  });
}

test.each(["command-evidence", "tty-evidence"] as const)(
  "eb.report.accept 拒绝将 Tier 2 (%s) 工件作为 Finding.evidenceRefs 提交",
  async (category) => {
    await withEbAuthority(async (f) => {
      const a = await prepareEbReport(f, { chunkBytes: 64 });
      const tier2 = await uploadEbArtifact(f, a.sessionId, JSON.stringify({ version: category === "command-evidence" ? "eb.command.evidence/1" : "eb.tty.evidence/1", exitCode: 0, stdout: "uid=0" }), a.host, { category });
      const reportBody = findingsReportJson([tier2.content_ref], true);
      const reportArtifact = await uploadEbArtifact(f, a.sessionId, reportBody, a.host, { category: "report" });
      const content = {
        ...a.content,
        reportBytesBase64: Buffer.from(reportBody, "utf8").toString("base64"),
        historyWatermark: { ...a.content.historyWatermark, throughSequence: 0 },
        checklistResults: [{ itemId: "criterion:1", conclusion: "发现漏洞", evidenceRefs: [tier2.content_ref] }],
        evidenceRefs: [{ ref: tier2.content_ref, hash: tier2.content_hash }],
      };
      const { reportBytesBase64: _b, ...fields } = content;
      const request = { ...fields, reportArtifactRef: reportArtifact.content_ref, payloadHash: ebDigest(content) };

      await expect(f.dispatch("eb.report.accept", a.host, request)).rejects.toMatchObject({
        code: "authorization_error",
      });
    });
  },
);

test("eb.report.accept 允许非 Finding 报告（findings: []）合法引用 command-evidence 作为辅助证据", async () => {
  await withEbAuthority(async (f) => {
    const a = await prepareEbReport(f, { chunkBytes: 64 });
    const tier2 = await uploadEbArtifact(f, a.sessionId, JSON.stringify({ version: "eb.command.evidence/1", exitCode: 0, stdout: "banner" }), a.host, { category: "command-evidence" });
    const reportBody = findingsReportJson([], false);
    const reportArtifact = await uploadEbArtifact(f, a.sessionId, reportBody, a.host, { category: "report" });
    const content = {
      ...a.content,
      reportBytesBase64: Buffer.from(reportBody, "utf8").toString("base64"),
      historyWatermark: { ...a.content.historyWatermark, throughSequence: 0 },
      checklistResults: [{ itemId: "criterion:1", conclusion: "完成辅助信息收集，无漏洞", evidenceRefs: [tier2.content_ref] }],
      evidenceRefs: [{ ref: tier2.content_ref, hash: tier2.content_hash }],
    };
    const { reportBytesBase64: _b, ...fields } = content;
    const request = { ...fields, reportArtifactRef: reportArtifact.content_ref, payloadHash: ebDigest(content) };

    const accepted = await f.dispatch("eb.report.accept", a.host, request);
    expect(accepted.status).toBe("REPORT_ACCEPTED");
  });
});

test("calibratedPositiveEvidenceRefs 与审核决策绝不将 Tier 2 command-evidence 计为 calibrated positive 证据", async () => {
  const tier1Ref = `${uuidv7()}@v1`;
  const tier2Ref = `${uuidv7()}@v1`;
  const snapshot = {
    evidence: [
      { ref: tier1Ref, hash: `sha256:${"1".repeat(64)}`, sessionId: "s1", byteLength: 10, mediaType: "text/plain" },
      { ref: tier2Ref, hash: `sha256:${"2".repeat(64)}`, sessionId: "s1", byteLength: 10, mediaType: "text/plain" },
    ],
  };

  // 仅引用 Tier 2 证据时，不得产生任何 positive 引用
  const onlyTier2 = calibratedPositiveEvidenceRefs(
    [{ itemId: "criterion:1", verdict: "verified", positiveFinding: true, evidenceRefs: [tier2Ref] }],
    snapshot as any,
    new Set([tier2Ref]),
  );
  expect(onlyTier2).toEqual([]);

  // 混合引用 Tier 1 与 Tier 2 时，仅保留 Tier 1 引用
  const mixed = calibratedPositiveEvidenceRefs(
    [{ itemId: "criterion:1", verdict: "verified", positiveFinding: true, evidenceRefs: [tier1Ref, tier2Ref] }],
    snapshot as any,
    new Set([tier2Ref]),
  );
  expect(mixed).toEqual([tier1Ref]);
});
