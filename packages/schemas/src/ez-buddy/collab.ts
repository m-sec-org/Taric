export type EbCollabMessageKind =
  | "assignment_brief"
  | "milestone_handoff"
  | "finding_candidate_notice"
  | "audit_alert"
  | "approval_needed"
  | "operator_guidance"
  | "review_verdict"
  | "stall_triage"
  | "model_switched";

export type EbCollabTrustTier = "authority_system" | "operator_verified" | "model_summary";
export type EbCollabConfidence = "observed" | "inferred" | "system";

export type EbCollabBoardMessage = {
  messageId: string;
  tenantId: string;
  engagementId: string;
  sequence: number;
  kind: EbCollabMessageKind;
  authorMember: string;
  mentions: string[];
  workGroupId: string | null;
  assignmentId: string | null;
  sourceRefs: string[];
  trustTier: EbCollabTrustTier;
  confidence: EbCollabConfidence;
  summary: string;
  correlationId: string;
  hopCount: number;
  payloadDigest: string;
  createdAt: string;
};

export type EbCollabBoardAppendRequest = {
  engagementId: string;
  requestId: string;
  messageId: string;
  kind: EbCollabMessageKind;
  authorMember: string;
  mentions: string[];
  workGroupId: string | null;
  assignmentId: string | null;
  sourceRefs: string[];
  trustTier: EbCollabTrustTier;
  confidence: EbCollabConfidence;
  summary: string;
  correlationId: string;
  hopCount: number;
  payloadDigest: string;
  createdAt: string;
};

export type EbCollabBoardAppendResult = {
  message: EbCollabBoardMessage;
  duplicate: boolean;
  domainEventSequence: number;
};

export type EbCollabBoardQueryRequest = {
  engagementId: string;
  afterSeq?: number;
  limit?: number;
  kind?: EbCollabMessageKind;
  mention?: string;
  workGroupId?: string;
};

export type EbCollabBoardQueryResult = {
  source: "authority";
  engagementId: string;
  items: EbCollabBoardMessage[];
  nextSeq: number;
};

export type EbRosterRoleKind = "system" | "human" | "solver" | "retester";

export type EbRosterMemberState =
  | "waiting"
  | "queued"
  | "working"
  | "waiting_approval"
  | "waiting_continuation"
  | "settling"
  | "stopped"
  | "retired";

export type EbRosterMember = {
  tenantId: string;
  engagementId: string;
  name: string;
  roleKind: EbRosterRoleKind;
  state: EbRosterMemberState;
  workGroupId: string | null;
  assignmentId: string | null;
  currentNodeId: string | null;
  modelProfileRef: string | null;
  revision: number;
  updatedAt: string;
};

export type EbRosterUpsertRequest = {
  engagementId: string;
  requestId: string;
  name: string;
  roleKind: EbRosterRoleKind;
  state: EbRosterMemberState;
  workGroupId: string | null;
  assignmentId: string | null;
  currentNodeId: string | null;
  modelProfileRef: string | null;
  expectedRevision?: number;
};

export type EbRosterUpsertResult = {
  member: EbRosterMember;
  duplicate: boolean;
  domainEventSequence: number;
};

export type EbRosterQueryRequest = {
  engagementId: string;
  workGroupId?: string;
  state?: EbRosterMemberState;
};

export type EbRosterQueryResult = {
  source: "authority";
  engagementId: string;
  members: EbRosterMember[];
};
