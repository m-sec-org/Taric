export type ObservationSource =
  | { kind: "archived"; snapshotRevision: number; evidenceRef: string }
  | { kind: "missing"; reason: "not_captured" | "redacted" | "archive_unavailable" };

export type RecordObservation = {
  engagementId: string;
  requestId: string;
  reviewCaseId: string;
  reportRevision: number;
  observation: string;
  source: ObservationSource;
};

export type DisposeObservation = {
  engagementId: string;
  requestId: string;
  reviewCaseId: string;
  observationId: string;
  expectedRevision: number;
  status: "open" | "deferred" | "resolved";
  reason: string;
};

export type EvidencePosition = {
  snapshotRevision: number;
  snapshotHash: string;
  evidenceRef: string;
  hash: string;
};

export type QueryObservations = {
  engagementId: string;
  reviewCaseId: string;
  limit?: number;
  cursor?: string;
};

export type ObservationReceipt = {
  observationId: string;
  revision: number;
  status: DisposeObservation["status"];
};

export type ObservationItem = ObservationReceipt & {
  observation: string;
  reason: string | null;
  submittedBy: string;
  submittedAt: string;
  source: Extract<ObservationSource, { kind: "missing" }>
    | { kind: "archived"; position: EvidencePosition; availability: "available" | "unavailable" };
  escalatedLeadId: string | null;
};

export type ObservationPage = {
  items: ObservationItem[];
  nextCursor: string | null;
  readSeq: number;
};
