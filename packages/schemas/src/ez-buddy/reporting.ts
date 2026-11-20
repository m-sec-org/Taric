type EbFinalizationPhase =
  | "open" | "sealing_requested" | "execution_sealed" | "source_set_frozen"
  | "aggregating" | "draft_ready" | "qa_running" | "ready_to_publish" | "published"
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
  coverageKey: string;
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

export type EbResidualDisposition = {
  requestId: string;
  expectedRevision: number;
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
};
