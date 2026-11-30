import type { EbSourceRef } from "./candidate.js";

/** 待消化线索域：Authority 是唯一事实源；线索信任级固定 L0，结论不得越级。 */
export type EbLeadKind = "scanner_signal" | "anomaly" | "manual" | "operator_escalated";
export type EbLeadStatus = "undigested" | "assigned" | "deferred" | "verified" | "dismissed" | "superseded";
export type EbLeadAction = "assign" | "defer" | "verify" | "dismiss" | "supersede" | "reopen";

export type EbLeadIntakeRequest = {
  engagementId: string;
  requestId: string;
  executionGeneration: number;
  leadId: string;
  kind: Exclude<EbLeadKind, "operator_escalated">;
  priority: number;
  assetId: string;
  statement: string;
  evidenceRefs: EbSourceRef[];
  limitations: string[];
  recoveryEntry: string;
  originAssignmentId: string | null;
  originRunId: string | null;
  originObservationId: string | null;
  originCandidateId: string | null;
};

export type EbLeadIntakeResult = {
  leadId: string;
  revision: number;
  status: "undigested";
  candidateId: string;
  duplicate: boolean;
};

/** 线索派生任务的最小冻结简报：只含摘要、限制、恢复入口与证据引用，不复制前序会话历史。 */
export type EbLeadBrief = {
  leadId: string;
  summary: string;
  limitations: string[];
  recoveryEntry: string;
  evidenceRefs: EbSourceRef[];
};

export type EbLeadItem = {
  leadId: string;
  revision: number;
  kind: EbLeadKind;
  status: EbLeadStatus;
  priority: number;
  trustLevel: "L0";
  assetId: string;
  executionGeneration: number;
  originAssignmentId: string | null;
  originRunId: string | null;
  originObservationId: string | null;
  originCandidateId: string | null;
  statement: string;
  evidenceRefs: EbSourceRef[];
  limitations: string[];
  recoveryEntry: string;
  candidateId: string;
  derivedAssignmentId: string | null;
  /** 修订审计链累计的全部派生分派（每个 assign 修订一个，按修订序）。 */
  derivedAssignmentIds: string[];
  /** 修订审计链累计的派生尝试次数（assign 修订数）。 */
  derivationAttempts: number;
  derivedFindingId: string | null;
  reviewCaseId: string | null;
  reason: string | null;
  createdAt: string;
  updatedAt: string;
};

export type EbLeadQueryRequest = {
  engagementId: string;
  leadId?: string;
  status?: EbLeadStatus;
  assetId?: string;
  priority?: number;
  originAssignmentId?: string;
  cursor?: string | null;
  limit?: number;
};

export type EbLeadQueryResult = {
  engagementId: string;
  readSeq: number;
  count: number;
  items: EbLeadItem[];
  nextCursor: string | null;
};

export type EbLeadDisposeRequest = {
  engagementId: string;
  requestId: string;
  leadId: string;
  expectedRevision: number;
  action: EbLeadAction;
  reason: string | null;
  derivedAssignmentId: string | null;
  /** 修订审计链累计的全部派生分派（每个 assign 修订一个，按修订序）。 */
  derivedAssignmentIds: string[];
  /** 修订审计链累计的派生尝试次数（assign 修订数）。 */
  derivationAttempts: number;
  derivedFindingId: string | null;
  reviewCaseId: string | null;
  supersededByLeadId: string | null;
};

export type EbLeadDisposeResult = {
  leadId: string;
  revision: number;
  status: EbLeadStatus;
  candidateId: string;
};

export type EbReviewObservationEscalateRequest = {
  engagementId: string;
  requestId: string;
  reviewCaseId: string;
  observationId: string;
  expectedRevision: number;
  leadId: string;
  assetId: string;
  priority: number;
  limitations: string[];
  recoveryEntry: string;
};

export type EbReviewObservationEscalateResult = {
  leadId: string;
  revision: number;
  status: "undigested";
  observationId: string;
  observationRevision: number;
  reviewCaseId: string;
  candidateId: string;
  duplicate: boolean;
};

export type EbLeadRetentionRequest = { engagementId: string };

export type EbLeadProtectedEvidenceRef = EbSourceRef & { leadIds: string[] };

export type EbLeadRetentionResult = {
  engagementId: string;
  readSeq: number;
  leadCount: number;
  protectedEvidenceRefs: EbLeadProtectedEvidenceRef[];
  digest: string;
};
