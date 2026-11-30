export type EbSourceRef = {
  ref: string;
  hash: string;
  watermark: number;
  visibility: "shared" | "assignment_private";
  assignmentId: string | null;
};
export type EbCandidateSourceRef = EbSourceRef;

export type EbCandidateIntakeRequest = {
  engagementId: string;
  requestId: string;
  executionGeneration: number;
  candidateId: string;
  sourceRefs: EbCandidateSourceRef[];
  sourceWatermark: number;
  createdAt: string;
  expiresAt: string;
  consumerKind: "evidence_admission" | "planner";
  policyRevision: string;
};

export type EbCandidateIntakeResult = {
  candidateId: string;
  intakeSequence: number;
  revision: number;
  duplicate: boolean;
  queue: "execution" | "post_seal";
};

export type EbCandidateTrust = "not_requested" | "pending" | "reviewing" | "admitted" | "rejected" | "retired_expired";

export type EbCandidateScopeDisposition =
  | { kind: "unresolved" }
  | { kind: "assigned"; assignmentId: string; authorizationRef: string }
  | { kind: "covered"; coverageRef: string; authorizationRef: string }
  | { kind: "excluded" | "deferred"; reason: string; authorizationRef: string; limitationRef: string };

export type EbCandidateState = {
  candidateId: string;
  intakeSequence: number;
  revision: number;
  trustState: EbCandidateTrust;
  scopeDisposition: EbCandidateScopeDisposition;
  consumerState: "pending" | "running" | "completed" | "manual_review";
  consumerJobId: string | null;
  canonicalRef: string | null;
  processingAuthorizationRef: string;
  policyRevision: string;
  retirementReason: string | null;
};

export type EbCandidateManifestItem = EbCandidateIntakeRequest & EbCandidateIntakeResult;

export type EbCandidateGetRequest = {
  engagementId: string;
  candidateId: string;
};

export type EbCandidateClaimInput = {
  engagementId: string;
  candidateId: string;
  expectedRevision: number;
  execution: import("../types.js").EbJobExecution;
  inputDigest: string;
};

export type EbCandidateStageRequest = EbCandidateClaimInput & {
  requestId: string;
  proposalId: string;
  policyDigest: string;
};

export type EbCandidateResolution = EbCandidateClaimInput & {
  requestId: string;
  decision: "admit" | "reject";
  proposalId: string;
  policyDigest: string;
  evidenceSnapshotHash: string;
  expectedBaseVersion: number;
  targetId: string;
  inputHash: string;
  reviewRefs: string[];
  reason: string;
};

export type EbCandidateExpireRequest = {
  engagementId: string;
  candidateId: string;
  expectedRevision: number;
  requestId: string;
};

export type EbCandidateDisposeRequest = {
  engagementId: string;
  candidateId: string;
  expectedRevision: number;
  requestId: string;
  disposition: Exclude<EbCandidateScopeDisposition, { kind: "unresolved" }>;
};

export type EbCandidateManifestRequest = {
  engagementId: string;
  executionGeneration: number;
  throughIntakeSequence: number | null;
  cursor: string | null;
  limit: number;
};

export type EbCandidateManifestPage = {
  intakeWatermark: number;
  count: number;
  items: EbCandidateManifestItem[];
  nextCursor: string | null;
  complete: boolean;
};

export type EbCandidateBarrierRequest = {
  engagementId: string;
  executionGeneration: number;
  expectedIntakeWatermark: number;
};

export type EbCandidateBarrierResult = {
  intakeWatermark: number;
  dispositionWatermark: number;
  count: number;
  unresolvedCount: number;
  archiveGapCount: number;
  unresolvedCandidateIds: string[];
  archiveGapRefs: string[];
  /** 跨全部执行代际的非终态（undigested/assigned）线索屏障；非零即阻断封板。 */
  leadCount: number;
  unresolvedLeadCount: number;
  unresolvedLeadIds: string[];
  deferredLeadCount: number;
  digest: string;
};
