export type EbAuditObservationKind =
  | "evidence_gap"
  | "history_gap"
  | "context_noise"
  | "coverage_gap"
  | "stalled"
  | "conflict"
  | "process_violation";

export type EbAuditObservationSeverity = "low" | "medium" | "high";
export type EbAuditObservationStatus = "open" | "disposed" | "accepted";

export type EbAuditObservation = {
  observationId: string;
  tenantId: string;
  engagementId: string;
  assignmentId: string | null;
  scopeRevision: string;
  kind: EbAuditObservationKind;
  severity: EbAuditObservationSeverity;
  sourceRefs: string[];
  watermark: number;
  status: EbAuditObservationStatus;
  dispositionRef: string | null;
  summary: string;
  modelProfileRef: string | null;
  executionGeneration: number;
  createdAt: string;
  updatedAt: string;
};

export type EbAuditObservationRecordRequest = {
  engagementId: string;
  requestId: string;
  observationId: string;
  assignmentId: string | null;
  scopeRevision: string;
  kind: EbAuditObservationKind;
  severity: EbAuditObservationSeverity;
  sourceRefs: string[];
  watermark: number;
  status?: EbAuditObservationStatus;
  dispositionRef?: string | null;
  summary: string;
  modelProfileRef?: string | null;
  executionGeneration: number;
  createdAt: string;
};

export type EbAuditObservationRecordResult = {
  observation: EbAuditObservation;
  duplicate: boolean;
};

export type EbAuditObservationDisposeRequest = {
  engagementId: string;
  requestId: string;
  observationId: string;
  status: "disposed" | "accepted";
  dispositionRef: string;
};

export type EbAuditObservationDisposeResult = {
  observation: EbAuditObservation;
  duplicate: boolean;
};

export type EbAuditObservationQueryRequest = {
  engagementId: string;
  status?: EbAuditObservationStatus;
  kind?: EbAuditObservationKind;
  assignmentId?: string;
  executionGeneration?: number;
};

export type EbAuditObservationQueryResult = {
  source: "authority";
  engagementId: string;
  items: EbAuditObservation[];
  openProcessGapIds: string[];
  maxWatermark: number;
};

export type EbAuditObservationBarrierRequest = {
  engagementId: string;
  executionGeneration?: number;
};

export type EbAuditObservationBarrierResult = {
  source: "authority";
  engagementId: string;
  executionGeneration: number;
  auditableEventWatermark: number;
  auditedWatermark: number;
  completedRuns: number;
  activeModelAuditJobId: string | null;
  failedRunsForCurrentLag: number;
  failedRunsInGeneration: number;
  remainingBudget?: { tokens: number; bytes: number; costMicros: number; currency: string } | null;
  unreconciledCompletedJob?: { jobId: string; eventThrough: number } | null;
};

export type EbAuditObservationCompleteRequest = {
  engagementId: string;
  requestId: string;
  jobId: string;
  eventThrough: number;
  executionGeneration?: number;
};

export type EbAuditObservationCompleteResult = {
  source: "authority";
  engagementId: string;
  executionGeneration: number;
  auditedWatermark: number;
  completedRuns: number;
  lastJobId: string;
  lastCompletedAt: string;
  duplicate: boolean;
};
