export type EbRetesterJobKind = "retester";
export type EbCleanVerifyIsolationProfile = "clean_verify";

export type EbRetesterCleanVerifyPolicy = {
  isolationProfile: EbCleanVerifyIsolationProfile;
  inheritCookies: false;
  inheritSession: false;
  inheritFilesystem: false;
};

export type EbRetesterJobInput = {
  version: "eb.retester.job-input/1";
  tenantId: string;
  engagementId: string;
  candidateId: string;
  assetId: string;
  claimType: string;
  minimumEvidenceRefs: string[];
  scopeRevision: string;
  isolation: EbRetesterCleanVerifyPolicy;
};

/** Retester 分派冻结在 ebTaskManifest.retest 中的复测输入（由 FindingCandidate 投影，不新增自由字段）。 */
export type EbTaskManifestRetest = { candidateId: string; claimType: string; minimumEvidenceRefs: string[] };

export type EbRetesterRequestRequest = { engagementId: string; requestId: string; candidateId: string; initiatorRole: "reviewer" };
export type EbRetesterRequestResult = { engagementId: string; requestId: string; retestRequestId: string; candidateId: string; status: "requested"; duplicate: boolean };
export type EbRetesterRequestStatus = "requested" | "dispatched" | "cancelled";
export type EbRetesterRequestSummary = {
  retestRequestId: string;
  candidateId: string;
  status: EbRetesterRequestStatus;
  retestAssignmentId: string | null;
  jobId: string | null;
  minimumEvidenceRefs: string[];
};
export type EbRetesterQueryRequest = { engagementId: string; status?: EbRetesterRequestStatus; limit?: number };
export type EbRetesterQueryResult = { engagementId: string; items: EbRetesterRequestSummary[]; total: number };
export type EbRetesterDispatchRequest = { engagementId: string; requestId: string; retestRequestId: string; processingAuthorizationRef: string; budget: Record<string, unknown> };
export type EbRetesterDispatchResult = {
  engagementId: string;
  retestRequestId: string;
  status: "dispatched" | "deferred_capacity";
  assignmentId?: string;
  jobId?: string;
  workItemId?: string;
  rosterName?: string;
  duplicate: boolean;
};
