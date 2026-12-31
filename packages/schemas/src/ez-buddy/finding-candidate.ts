/** FindingCandidate 冻结主张（与 EZ `FindingClaim` 的业务字段一致；租户与项目由 Authority 主体绑定，不随主张自报）。 */
export type EbFindingClaim = {
  candidateId: string;
  assetId: string;
  claimType: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  scopeRevision: string;
  acceptanceCriteria: string;
  minimumEvidenceRefs: string[];
  reproductionConditions: string;
  limitations: string[];
};

export type EbFindingCandidateStatus = "open" | "linked_retest" | "closed";
export type EbFindingCandidateDisposition = "confirmed" | "dismissed" | "superseded";

export type EbFindingCandidate = {
  engagementId: string;
  candidateId: string;
  assignmentId: string;
  runId: string;
  authorMember: string;
  claim: EbFindingClaim;
  evidenceRefs: string[];
  status: EbFindingCandidateStatus;
  retestAssignmentId: string | null;
  disposition: EbFindingCandidateDisposition | null;
  dispositionReason: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type EbFindingCandidateSubmitRequest = {
  engagementId: string;
  requestId: string;
  assignmentId: string;
  runId: string;
  authorMember: string;
  claim: EbFindingClaim;
};

export type EbFindingCandidateSubmitResult = {
  engagementId: string;
  requestId: string;
  candidateId: string;
  status: "open";
  revision: number;
  intakeSequence: number;
  collabMessageId: string;
  duplicate: boolean;
};

export type EbFindingCandidateQueryRequest = {
  engagementId: string;
  assignmentId?: string;
  candidateId?: string;
  status?: EbFindingCandidateStatus;
  limit?: number;
};

export type EbFindingCandidateQueryResult = {
  engagementId: string;
  items: EbFindingCandidate[];
  total: number;
};

export type EbFindingCandidateDisposeRequest = {
  engagementId: string;
  requestId: string;
  candidateId: string;
  expectedRevision: number;
  disposition: EbFindingCandidateDisposition;
  reason: string;
};

export type EbFindingCandidateDisposeResult = {
  engagementId: string;
  requestId: string;
  candidateId: string;
  status: "closed";
  revision: number;
  disposition: EbFindingCandidateDisposition;
};
