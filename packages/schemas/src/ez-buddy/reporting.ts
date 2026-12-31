import type { JsonObject } from "../types.js";

type EbFinalizationPhase =
  | "open" | "sealing_requested" | "execution_sealed" | "source_set_frozen"
  | "aggregating" | "draft_ready" | "qa_running" | "qa_failed" | "qa_passed" | "published"
  | "reopened" | "blocked" | "manual_review";

export type EbSealIntent = {
  requestId: string;
  expectedRevision: number;
  engagementId: string;
  executionGeneration: number;
  scopeRevision: string;
  taskManifestRevision: string;
  candidateIntakeWatermark: number;
  dispositionWatermark: number;
  residualManifestDigest: string;
  plannerDecisionRef: string;
};

export type EbFinalizationState = {
  engagementId: string;
  revision: number;
  phase: EbFinalizationPhase;
  launchGate: "open" | "closed";
  sourceManifestDigest: string | null;
  executionGeneration: number;
};

export type EbFinalizationReopenRequest = {
  requestId: string;
  expectedRevision: number;
  engagementId: string;
  reason: string;
  scopeRevision: string;
};

export type EbFinalizationQueryRequest = { engagementId: string };

export type EbFinalizationQueryResult = EbFinalizationState & {
  historicalSourceManifestDigest: string | null;
};

export type EbSourceEntry = {
  sourceId: string;
  kind: "assignment" | "run" | "report" | "review" | "decision" | "evidence" | "admission" | "claim" | "candidate" | "history";
  revision: string;
  contentDigest: string;
  coverageCellRefs: string[];
  inclusion: "included" | "superseded" | "excluded" | "unresolved";
  reason: string;
  evidenceRefs: string[];
};

export type EbSourceTotals = {
  total: number;
  included: number;
  superseded: number;
  excluded: number;
  unresolved: number;
};

export type EbSourceWatermarks = {
  authorityReadSeq: number;
  executionReadSeq: number;
  artifactCatalogWatermark: number;
  artifactIndexWatermark: number;
  historyDurableWatermark: number;
  historySidecarStatus: string;
  historyIndexStatus: string;
};

export type EbSourceSnapshot = {
  snapshotId: string;
  engagementId: string;
  executionGeneration: number;
  scopeRevision: string;
  taskManifestRevision: string;
  sourceReadSeq: number;
  watermarks: EbSourceWatermarks;
  entries: EbSourceEntry[];
  totals: EbSourceTotals;
  /** 封板瞬间冻结的有效残余处置限制（非过期处置 limitations 的去重并集）；只在封板事务写入的快照/来源清单中存在，受清单摘要保护。 */
  residualLimitations?: string[];
};

export type EbSourceManifest = EbSourceSnapshot & { digest: string };

export type EbSourceOpenRequest = { engagementId: string; executionGeneration: number };
export type EbSourceOpenResult = { snapshotId: string; sourceReadSeq: number; total: number };
export type EbSourcePageRequest = { engagementId: string; snapshotId: string; cursor: string | null; limit: number };
export type EbSourcePage = {
  snapshotId: string;
  sourceReadSeq: number;
  entries: EbSourceEntry[];
  nextCursor: string | null;
  complete: boolean;
  incomplete: boolean;
} & EbSourceWatermarks;
export type EbSourceFreezeRequest = { engagementId: string; snapshotId: string };
export type EbSourceQueryRequest = { engagementId: string; executionGeneration: number };

export type EbFinalReportRevision = {
  reportRevision: number;
  engagementId: string;
  executionGeneration: number;
  sourceManifestDigest: string;
  status: "draft" | "qa_running" | "qa_failed" | "qa_passed" | "published";
  artifactRef: string | null;
  artifactDigest: string | null;
};

export type EbResidualDisposition = {
  requestId: string;
  expectedRevision?: number;
  expectedResidualWatermark?: number;
  engagementId: string;
  subjectId: string;
  subjectRevision: string;
  kind: "action" | "terminal";
  evidenceRefs: string[];
  reason: string;
  limitations: string[];
  approvedPolicyDigest: string;
  expiresAt: string | null;
};

export type EbResidualQueryRequest = { engagementId: string; subjectId: string };
export type EbResidualQueryResult = {
  subjectId: string;
  subjectRevision: string;
  kind: "action" | "terminal";
  originalStatus: string;
  dispositionStatus: "accepted_with_limitations" | "not_disposed";
  disposition: EbResidualDisposition | null;
  residualWatermark: number;
};

export type EbFinding = {
  findingId: string;
  title: string;
  assetRefs: string[];
  category: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  confidence: "unknown" | "low" | "medium" | "high";
  impact: string;
  reproduction: string;
  evidenceRefs: string[];
  reviewVerdictRefs: string[];
  reportRefs: string[];
  coverageCellRefs: string[];
  remediation: string;
  status: "candidate" | "needs_validation" | "verified" | "rejected" | "accepted_risk";
};

export type EbFinalReportIr = {
  engagementId: string;
  finalReportRevision: number;
  sourceManifestDigest: string;
  summary: { assets: number; testItems: number; findings: number; blockers: number };
  scopeAndAuthorization: JsonObject & { scopeRevision: string };
  methodology: JsonObject & { taskManifestRevision: string; mode: string };
  coverage: JsonObject[];
  findings: EbFinding[];
  limitations: string[];
  remediation: JsonObject[];
  audit: JsonObject;
};

export type EbQaIssue = { code: string; message: string; sourceRefs: string[] };

export type EbReportIrCommitRequest = {
  engagementId: string;
  requestId: string;
  expectedRevision: number;
  ir: EbFinalReportIr;
};

export type EbReportWriterCommitRequest = {
  engagementId: string;
  requestId: string;
  expectedRevision: number;
  execution: import("../types.js").EbJobExecution;
  ir: EbFinalReportIr;
  markdownBase64: string;
  markdownDigest: string;
  renderDigest: string;
  createdAt: string;
};

export type EbReportArtifactCommitRequest = {
  engagementId: string;
  requestId: string;
  expectedRevision: number;
  finalReportRevision: number;
  markdownBase64: string;
  markdownDigest: string;
  createdAt: string;
};

export type EbReportArtifactRecord = {
  engagementId: string;
  finalReportRevision: number;
  artifactRef: string;
  artifactDigest: string;
  mediaType: "text/markdown; charset=utf-8";
  byteLength: number;
  createdAt: string;
};

export type EbReportQaCommitRequest = {
  engagementId: string;
  requestId: string;
  expectedRevision: number;
  finalReportRevision: number;
  executionGeneration: number;
  sourceManifestDigest: string;
  artifactRef: string;
  artifactDigest: string;
  qaPrincipalId: string;
  reviewerApprovalId: string;
  execution: import("../types.js").EbJobExecution;
};

export type EbReportQaRecord = EbReportQaCommitRequest & {
  issues: EbQaIssue[];
  status: "qa_passed" | "qa_failed";
  checkedAt: string;
};

export type EbReportPublishRequest = {
  engagementId: string;
  requestId: string;
  expectedRevision: number;
  finalReportRevision: number;
  executionGeneration: number;
  artifactRef: string;
  artifactDigest: string;
  destination: "local_download";
  publicationId: string;
  publishedAt: string;
};

export type EbPublicationRecord = EbReportPublishRequest & { publishedBy: string };

export type EbReportRevisionQueryRequest = { engagementId: string; finalReportRevision: number };

export type EbReportArtifactQueryRequest = { engagementId: string; finalReportRevision?: number };

export type EbPublishedReportArtifact = EbFinalReportRevision & {
  markdown: string;
  byteLength: number;
  publication: EbPublicationRecord;
};


export type EbFinalizationPreflightRequest = { engagementId: string; expectedRevision: number; executionGeneration: number };
export type EbFinalizationPreflightResult = {
  engagementId: string; revision: number; executionGeneration: number;
  scopeRevision: string | null; taskManifestRevision: string | null;
  plannerJobId: string | null; plannerDecisionRef: string | null;
  candidateIntakeWatermark: number; dispositionWatermark: number; residualWatermark: number; residualManifestDigest: string;
  residuals: EbResidualQueryResult[]; blockers: string[];
};
export type EbReportInputsQueryRequest = { engagementId: string; executionGeneration: number; sourceManifestDigest: string };
export type EbReportInput = {
  snapshot: import("../types.js").EbReviewSnapshot;
  accepted: import("../types.js").EbReportAcceptResult;
  reviewResults: import("../types.js").EbReviewerShardResult[];
  reportMarkdown: string; reportContentHash: string;
};
/** HTTP 证据元数据：endpointPath 为回执最终 URL（或缺省时的许可目标），primaryParam 为该 URL 查询串中字典序最小的参数名（无查询参数为 null）。 */
export type EbHttpEvidenceMetadata = { endpointPath: string; primaryParam: string | null };
export type EbReportInputs = { nextReportRevision: number; manifest: EbSourceManifest; coverageBindings: import("./engagement.js").CoverageCellBinding[]; reports: EbReportInput[]; httpEvidenceMetadata?: Record<string, EbHttpEvidenceMetadata> };
