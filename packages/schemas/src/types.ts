/**
 * 由 Phase 1 JSON Schema 生成的 TypeScript 类型（tasks 2.5）。
 *
 * 这些类型与 `schemas/v1/core.schema.json` 由同一份定义派生：core.schema.json 是
 * 唯一来源，本文件只做等价的手工投影。schema.test.mjs 会断言两边的必填字段、
 * 枚举取值和合同清单一致，因此修改 schema 时必须同步本文件。

 */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };
export type EbSystemJobKind = "manager.recover" | "planner.tick" | "observer.inspect" | "reviewer.shard" | "report.writer" | "report.qa";
export type EbCanonicalJobKind = "solver" | "planner" | "board" | "review" | "writer" | "qa" | "retester";
export type EbSystemJobInput = EbJobInput & { kind: EbSystemJobKind; roleBinding: "host_proxy" | "reviewer_execution" };
export type EbScopedApplicationOperation = "eb.engagement.pause" | "eb.engagement.resume" | "eb.engagement.activate" | "eb.engagement.archive" | "eb.asset.put" | "eb.test-item.put" | "eb.scope.commit" | "eb.plan.commit" | "eb.coverage.project" | "eb.processing.authorize" | "eb.assignment.create" | "eb.job.enqueue" | "eb.job.claim" | "eb.job.commit" | "eb.planner.commit" | "eb.observer.commit" | "eb.writer.commit" | "eb.qa.commit";
export type EbApplicationCommand = { operation: "eb.engagement.create"; requestId: string; expectedRevision: number; engagementId?: never; body: JsonObject } | { operation: EbScopedApplicationOperation; requestId: string; expectedRevision: number; engagementId: string; body: JsonObject };
export type EbFinalizationPhase = "open" | "sealing_requested" | "execution_sealed" | "source_set_frozen" | "aggregating" | "draft_ready" | "qa_running" | "qa_passed" | "published" | "reopened" | "blocked" | "manual_review";
export type EbProductAssignmentState = "queued" | "running" | "submitted" | "reviewing" | "awaiting_decision" | "continuing" | "verified" | "blocked" | "manual_review" | "deadline_exceeded" | "handed_off" | "cancelled";
export type EbAssignmentStateProjection = { product: EbProductAssignmentState; authorityPhase: "assigned" | "executing" | "report_submitted" | "awaiting_evidence" | "awaiting_audit" | "audit_running" | "awaiting_planner" | "continuing" | "verified_complete" | "verified_blocked" | "manual_review" | "deadline_exceeded" | "handed_off" | "cancelled"; activeRunRef: string | null };
export type EbPrincipal = { role: "operator" | "host" | "model" | "reviewer" | "writer"; id: string; engagementId: string; tenantId?: string };
export type EbFence = { workItemId: string; runId: string; attemptId: string; generation: number; owner: string; managerEpoch: number };
export type EbJobExecution = { jobId: string; workItemId: string; kind: EbCanonicalJobKind; fence: EbFence; input: JsonObject };
export type PlannerSnapshotPolicy = { version: "eb.planner.input-policy/1"; scopeRevision: string; planRevision: string; promptDigest: string; modelRef: string; solverProcessingAuthorizationRef: string; modelProfileAuthorizations?: import("./ez-buddy/planner.js").ModelProfileAuthorization[] };
export type EbProcessingAuthorizeRequest = { engagementId: string; requestId: string; roles: ("solver" | "reviewer" | "planner" | "board" | "writer" | "qa" | "retester")[]; sourceRefs: string[]; expiresAt: string; budget: JsonObject; policyDigest: string; approvalRef?: string; subjectPrincipal?: string; plannerSnapshotPolicy?: PlannerSnapshotPolicy };
export type EbProcessingAuthorizeResult = { processingAuthorizationRef: string };
export type EbJobInput = { kind: string; engagementId: string; input: JsonObject; inputDigest: string; processingAuthorizationRef: string; budget: JsonObject };
export type EbJobEnqueueRequest = EbJobInput & { requestId: string };
export type EbJobRef = { jobId: string; workItemId: string };
export type EbJobClaimRequest = { engagementId: string; jobId: string };
export type EbJobCommitRequest = { engagementId: string; requestId: string; execution: EbJobExecution; result: JsonObject };
export type EbJobQueryRequest = EbJobClaimRequest;
export type EbJobProviderBinding = { planRevision: string; processingAuthorizationRef: string; approval: import("./ez-buddy/engagement.js").ProviderApproval; rates: import("./ez-buddy/engagement.js").ProviderRates; deadlineAt: string };
export type EbJobQueryResult = EbJobRef & { providerBinding?: EbJobProviderBinding; fence?: EbFence; status: "queued" | "running" | "completed" | "failed"; resultRef?: string; resultDigest?: string; result?: JsonObject };
export type EbTaskManifest = { title: string; objective: string; acceptanceCriteria: string[]; coverageManifestRef: string; coverageCellRefs: string[]; sourceRefs: string[]; credentialRefs: string[]; parentLeadIds?: string[]; leadBriefs?: import("./ez-buddy/lead.js").EbLeadBrief[]; species?: "coverage" | "adaptive" | "retester"; groupSlug?: string; completionMode?: "incremental_wake" | "quorum_wake"; retest?: import("./ez-buddy/retester.js").EbTaskManifestRetest; assetScope?: string[]; directiveBrief?: string; predecessorAssignmentIds?: string[]; priorEvidenceRefs?: string[]; contextIds?: string[]; rosterName?: string; workGroupId?: string; modelProfileRef?: string; forkSource?: import("./ez-buddy/planner.js").PlannerContextForkSource; positiveTargetCellRefs?: string[]; capabilityProfile?: "solver_bash"; hypothesisNodeIds?: string[]; hypothesisCriterionItemIds?: string[]; hypothesisBriefs?: import("./ez-buddy/hypothesis.js").EbHypothesisBrief[] };
export type EbAssignmentCreateRequest = { engagementId: string; requestId: string; expectedRevision: number; taskManifest: EbTaskManifest; scopeRevision: string; deadlineAt: string; budget: JsonObject; processingAuthorizationRef?: string };
export type EbAssignmentCreateResult = EbJobRef & { assignmentId: string; revision: number };
export type EbChecklistResult = { itemId: string; conclusion: string; evidenceRefs: string[] };
export type EbEvidenceDeclaration = { ref: string; hash: string | null };
export type EbReportHistoryWatermark = { sessionId: string; branchId: "main"; throughSequence: number };
export type EbReportContent = { engagementId: string; requestId: string; expectedRevision: number; assignmentId: string; fence: EbFence; reportId: string; submissionKind: "incremental" | "final"; reportBytesBase64: string; checklistResults: EbChecklistResult[]; evidenceRefs: EbEvidenceDeclaration[]; historyWatermark: EbReportHistoryWatermark };
export type EbReportAcceptRequest = Omit<EbReportContent, "reportBytesBase64"> & { payloadHash: string; reportArtifactRef: string };
export type EbReportAcceptResult = { status: "REPORT_ACCEPTED"; reportRevision: number; phase: "executing" | "awaiting_evidence" | "awaiting_audit"; reviewCaseId: string | null; stopEffectId: string | null };
export type EbReportQueryRequest = { engagementId: string; requestId: string };
export type EbReviewFreezeRequest = { engagementId: string; requestId: string; reviewCaseId: string; expectedSnapshotRevision: number; sourceWatermark: EbReportHistoryWatermark };
export type EbReviewFreezeResult = { reviewCaseId: string; phase: "awaiting_audit"; snapshotRevision: number; snapshotHash: string };
export type EbReviewQueryRequest = { engagementId: string; reviewCaseId: string };
export type EbReviewAuditSummaryQueryRequest = { engagementId: string; reviewCaseId: string; snapshotRevision: number };
export type EbReviewAuditSummaryPrepareRequest = EbReviewAuditSummaryQueryRequest & { requestId: string };
export type FrozenAuditSource = { reviewCaseId: string; snapshotRevision: number; snapshotHash: string; sourceReadSeq: number; sourceManifestDigest: string };
export type LegacyFrozenAuditSource = Omit<FrozenAuditSource, "sourceReadSeq"> & { kind: "legacy_migrated"; verifiedAtReadSeq: number };
export type ReviewAuditSource = FrozenAuditSource | LegacyFrozenAuditSource;
export type AuditSourceItem = { ref: string; revision: string; hash: string; limitations: string[]; text: string | null; availability?: "expired" | "unavailable" };
export type AuditSummary = { source: FrozenAuditSource; policyVersion: "review-audit/1"; inputBudgetBytes: 16384; view: "full" | "summary" | "paged"; totalCount: number; rows: AuditSourceItem[]; omittedCount: number; digest: string; projectionDigest: string };
export type LegacyAuditSummary = Omit<AuditSummary, "source" | "policyVersion"> & { source: LegacyFrozenAuditSource; policyVersion: "review-audit-legacy/1" };
export type AuditSummaryQuery = AuditSummary | LegacyAuditSummary;
export type AuditSourcePageRequest = EbReviewAuditSummaryQueryRequest & { summaryDigest: string; cursor?: string };
export type AuditSourceReadRequest = AuditSourcePageRequest & { sourceRef: string };
export type AuditSourceAvailability = "available" | "expired" | "unavailable" | "not_collected" | "unknown";
export type AuditSourcePageItem = Omit<AuditSourceItem, "availability"> & { availability: AuditSourceAvailability };
export type AuditSourcePage = { items: AuditSourcePageItem[]; nextCursor: string | null };
export type AuditSourceRead = { availability: AuditSourceAvailability; text: string | null; nextCursor: string | null };
export type EbReviewSnapshot = {
  version: "eb.review.snapshot/1"; reviewCaseId: string; snapshotRevision: number; assignmentId: string; reportId: string; reportRevision: number;
  solverFence: EbFence; fenceHash: string; solverSession: string; taskManifest: EbTaskManifest; taskManifestHash: string;
  reportArtifactRef: string; payloadHash: string; contentHash: string;
  criteria: { itemId: string; text: string }[]; checklistResults: EbChecklistResult[]; missingChecklistItems: string[];
  reviewItems: { itemId: string; redactedBytes: number; tokenCount: number; contentHash: string }[];
  evidence: { ref: string; declaredHash: string | null; hash: string; catalog: JsonObject; trust: "untrusted" }[];
  historyWatermark: EbReportHistoryWatermark; historyHeadHash: string | null;
  historySegments: { sequence: number; ref: string; hash: string; previousHash: string | null }[];
  coverageManifestRef: string; coverageCellRefs: string[]; snapshotHash: string;
};
export type EbReviewQueryResult = { reviewCaseId: string; phase: "awaiting_evidence" | "awaiting_audit" | "audit_running" | "awaiting_planner" | "manual_review" | "cancelled"; currentSnapshot: EbReviewSnapshot | null };
export type EbReviewerShardResult = {
  version: 1; shardId: string; assignmentId: string; reviewerPrincipal: string; reportRevision: number; sourceWatermark: number;
  attemptId: string; snapshotHash: string; manifestHash: string; policyDigest: string;
  items: { itemId: string; verdict: "verified" | "blocked" | "missing" | "unsupported" | "contradictory"; positiveFinding?: boolean; evidenceRefs?: string[] }[];
};
export type EbReviewerExecutionBeginRequest = { engagementId: string; requestId: string; executionId: string; execution: EbJobExecution };
export type EbReviewerExecutionResultRequest = { engagementId: string; requestId: string; executionId: string; expectedRevision: number; result: EbReviewerShardResult };
export type EbReviewerExecutionUnknownRequest = { engagementId: string; requestId: string; executionId: string; expectedRevision: number; reason: string };
export type EbReviewerExecutionCancelRequest = { engagementId: string; requestId: string; executionId: string; expectedRevision: number; reason: string };
export type EbReviewerExecutionQueryRequest = { engagementId: string; executionId: string };
export type EbAssignmentDecision = { version: 1; decisionId: string; revision: number; kind: "continue" | "stop" | "hold" | "pause"; assignmentId: string; reviewCaseId: string; snapshotHash: string; reason: string };
export type EbPhysicalStopProofBase = {
  assignmentId: string; decisionId: string; runId: string; attemptId: string; generation: number; managerEpoch: number;
  identity: JsonObject; outcome: "running" | "exited" | "never_started" | "absent" | "unknown";
  treeExited: boolean; channelsClosed: boolean; ownedJobsReconciled: boolean; ownedActionIds: string[]; unresolvedActionIds: string[]; inventoryDigest: string | null;
};
export type EbPhysicalStopProof =
  | (EbPhysicalStopProofBase & import("./ez-buddy/physical-stop.js").EbNonInheritIsolationFields)
  | (EbPhysicalStopProofBase & import("./ez-buddy/physical-stop.js").EbInheritReadonlyStopFields);
export type EbAssignmentDecisionApplyRequest = { engagementId: string; requestId: string; expectedAssignmentRevision: number; decision: EbAssignmentDecision; physicalStop: EbPhysicalStopProof };
export type EbAssignmentQueryRequest = { engagementId: string; assignmentId: string };
export type EbAssignmentQueryResult = { physicalStopFence?: EbFence | null; physicalStopObservation?: EbPhysicalObservation | null; assignmentId: string; jobId: string; phase: "executing" | "awaiting_evidence" | "awaiting_audit" | "audit_running" | "awaiting_planner" | "continuing" | "verified_complete" | "verified_blocked" | "manual_review" | "cancelled"; revision: number; activeRunRef: string | null; reportCount: number; reviewCaseCount: number; stopEffectCount: number; reviewCases: { reviewCaseId: string; reportId: string; reportRevision: number; phase: "awaiting_evidence" | "awaiting_audit" | "audit_running" | "awaiting_planner" | "manual_review" | "cancelled"; evidenceAssemblyId: string }[] };
export type EbProcessingReadRequest = { engagementId: string; execution: EbJobExecution; sourceRef: string; offset?: number; length?: number };
export type EbReconciliationReceipt = { supervisorIncarnation: string; inventoryDigest: string; observedAt: string; unresolvedIds: string[]; signature: string };
export type EbAuthorityActivateRequest = { engagementId: string; requestId: string; expectedRevision: number; supervisorIncarnation: string; recoveryIncarnation: string; approvedBuildDigest: string };
export type EbAuthorityReadyRequest = { engagementId: string; requestId: string; expectedRevision: number; managerEpoch: number; reconciliationReceipt: EbReconciliationReceipt };
export type EbAuthorityResult = { managerEpoch: number; revision: number; executionGeneration: number };
export type EbProviderBudget = { tokens: number; bytes: number; costMicros: number };
export type EbProviderBeginRequest = { engagementId: string; requestId: string; providerAttemptId: string; jobId: string; runId: string; attemptId: string; generation: number; managerEpoch: number; requestDigest: string; modelDigest: string; approvalRef: string; rateVersion: string; currency: string; deadlineAt: string; reserve: EbProviderBudget; tokenMeterDigest?: Sha256; purpose?: "state_fold" };
export type EbProviderUsage = EbProviderBudget & { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; tokenSource: "provider"; byteSource: "transport"; costSource: "approved_rate"; rateVersion: string; currency: string; evidenceRef: string };
export type EbProviderSettleRequest = { engagementId: string; requestId: string; providerAttemptId: string; expectedRevision: number; usage: EbProviderUsage; outcome: "completed" | "error"; terminalDigest: string };
export type EbProviderUnknownRequest = { engagementId: string; requestId: string; providerAttemptId: string; expectedRevision: number; reason: string };
export type EbProviderQueryRequest = { engagementId: string; providerAttemptId?: string; cursor?: string; limit?: number };
export type EbAuthorityQueryRequest = { engagementId: string };
export type EbManagerRecoveryQueryRequest = { engagementId: string; cursor?: string; limit?: number; runId?: string; attemptId?: string; sessionId?: string };
export type EbAuditQueryRequest = { engagementId: string; afterSeq?: number; cursor?: string; limit?: number };
export type EbManagerRecoveryCommitRequest = { engagementId: string; requestId: string; expectedRevision: number; managerEpoch: number; recoveryIncarnation: string; snapshotId: string; disposition: "quarantine" | "manual_review"; physicalReceipt?: EbReconciliationReceipt };

export type EbHistorySourceRef = {
  ref: string;
  hash: Sha256;
  watermark: number;
  visibility: "shared";
  assignmentId: null;
};
export type EbHistoryAppendRequest = {
  engagementId: Uuid;
  requestId: string;
  sessionId: string;
  branchId: "main";
  sequence: number;
  previousHash: Sha256 | null;
  event: JsonObject;
};
export type EbHistoryAppendResult = EbHistorySourceRef & {
  sessionId: string;
  branchId: "main";
  sequence: number;
  sourceRef: EbHistorySourceRef;
};
export type EbHistoryBarrierRequest = {
  engagementId: Uuid;
  sessionId: string;
  branchId: "main";
  throughSequence: number;
};
export type EbHistoryBarrierResult = {
  sessionId: string;
  branchId: "main";
  complete: boolean;
  watermark: number;
  headHash: Sha256 | null;
};
export type EbContextInstallRequest = {
  engagementId: Uuid;
  requestId: string;
  sessionId: string;
  expectedRevision: number;
  sourceWatermark: number;
  messages: JsonValue[];
};
export type EbContextInstallResult = {
  sessionId: string;
  revision: number;
  digest: Sha256;
  sourceWatermark: number;
  messages: JsonValue[];
  summaryManifestId?: string;
  originalEventIds?: string[];
};
export type EbContextQueryRequest = {
  engagementId: Uuid;
  sessionId: string;
};
export type EbContextQueryResult = EbContextInstallResult;
export type EbHistorySessionOpenRequest = { engagementId: Uuid; requestId: string; sessionId: string; fence: EbFence };
export type EbHistorySessionOpenResult = { sessionId: string; branchId: "main"; activeBranch: "main"; revision: number; sourceWatermark: number; state: "open" };
export type EbHistoryBranchCreateRequest = { engagementId: Uuid; requestId: string; sessionId: string; branchId: string; parentBranchId: "main"; forkEventId: string };
export type EbHistoryBranchCreateResult = { sessionId: string; branchId: string; parentBranchId: "main"; forkEventId: string; activeBranch: "main" };
export type EbHistoryFrontierRequest = { engagementId: Uuid; sessionId: string; branchId: "main" };
export type EbHistoryFrontierResult = { sessionId: string; branchId: "main"; activeBranch: "main"; durableThrough: number; durableHead: Sha256 | null; gaps: number[]; authorityReadSeq: number; executionReadSeq: number; artifactCatalogWatermark: number; artifactIndexWatermark: number; indexStatus: string; sidecarStatus: string; incomplete: boolean };
export type EbContextPrepareRequest = { engagementId: Uuid; requestId: string; sessionId: string; operationId: string; fence: EbFence; baseRevision: number; retainFromEventId: string; throughSequence: number; hostSections: JsonObject };
export type EbContextPrepareResult = { sessionId: string; operationId: string; state: "prepared"; baseRevision: number; retainFromEventId: string; throughSequence: number; originalEventIds: string[]; retainedEventIds: string[]; discardedEventIds: string[]; hostSections: JsonObject };
export type EbSummaryManifest = { version: "ez-summary-manifest/1"; sections: JsonObject; discardedPolicy: JsonObject; originalEventIds: string[] };
export type EbContextSummaryRecordRequest = { engagementId: Uuid; requestId: string; sessionId: string; operationId: string; summaryManifestId: string; summary: EbSummaryManifest; fence: EbFence };
export type EbContextSummaryRecordResult = { sessionId: string; operationId: string; state: "summary_generated"; summaryManifestId: string };
export type EbContextCommitRequest = { engagementId: Uuid; requestId: string; sessionId: string; operationId: string; fence: EbFence; baseRevision: number; summaryManifestId: string; context: JsonObject };
export type EbContextCommitResult = EbContextInstallResult & { summaryManifestId: string; originalEventIds: string[] };
export type EbContextOperationGetRequest = { engagementId: Uuid; sessionId: string; operationId: string };
export type EbContextOperationState = { sessionId: string; operationId: string; state: "prepared" | "summary_generated" | "committed" | "aborted"; baseRevision: number; retainFromEventId: string; throughSequence: number; originalEventIds: string[]; retainedEventIds: string[]; discardedEventIds: string[]; summaryManifestId: string | null; contextRevision: number | null };
export type EbContextAbortRequest = { engagementId: Uuid; requestId: string; sessionId: string; operationId: string; reason: string };
export type EbContextRecoveryListRequest = { engagementId: Uuid; sessionId?: string };
export type EbContextRecoveryListResult = { operations: EbContextOperationState[] };
export type EbHistoryRecallRequest = { engagementId: Uuid; requestId: string; sessionId: string; artifactRef: string; offset?: number; length?: number; cursor?: string; leadId?: string };
export type EbHistoryRecallResult = { sessionId: string; artifactRef: string; availability: "available" | "unavailable"; disposition: "active" | "revoked"; data: string; offset: number; byteLength: number; totalBytes: number; contentHash: string; nextCursor: string | null; limitations: string[]; incomplete: boolean; indexStatus: string };
export type EbHistorySearchItem = { eventId: string | null; artifactRef: string; snippet: string };
export type EbHistorySearchRequest = { engagementId: Uuid; requestId: string; sessionId: string; query: string; branchId?: "main"; limit?: number };
export type EbHistorySearchResult = { sessionId: string; items: EbHistorySearchItem[]; complete: boolean; incomplete: boolean; indexStatus: string };
export type EbHistoryDispositionRequest = { engagementId: Uuid; requestId: string; sessionId: string; action: "revoke"; principalId?: string };
export type EbHistoryDispositionResult = { sessionId: string; disposition: "revoked"; principalId: string; recordedAt: string };


export type Uuid = string;
export type Timestamp = string;
export type Sha256 = string;

export type TrustLevel = "L0" | "L1" | "L2";
export type ActionMode = "llm_recommend" | "authorized_autonomous" | "host_hitl";
export type DecisionLayer = "edge" | "network" | "origin" | "unknown";
export type OriginOutcome = "reached" | "not_reached" | "unknown";
export type OriginReached = boolean | "unknown";
export type SourceKind = "host" | "tool" | "worker" | "reviewer" | "import";

export type RecallStatus = "active" | "draft" | "verified" | "proposed" | "stale" | "retracted" | "superseded" | "archived" | "expired";
export type WorkStatus = "queued" | "claimed" | "in_progress" | "checkpointed" | "blocked" | "completed" | "failed" | "cancelled" | "lost";
export type AttemptStatus = "claimed" | "running" | "checkpointed" | "blocked" | "completed" | "failed" | "cancelled" | "lost";
export type ActionStatus = "recommended" | "authorized" | "denied" | "executed" | "failed" | "unknown" | "late_result_quarantine";
export type CoverageStatus = "not_tested" | "queued" | "in_progress" | "tested_no_observation" | "positive" | "inconclusive" | "blocked" | "blocked_by_control" | "not_applicable";
export type ControlOutcome = "observed" | "suspected" | "not_observed" | "inconclusive" | "changed" | "passed" | "blocked" | "failed" | "unknown";
export type AccessDecision = "allow" | "deny" | "challenge" | "filtered" | "unknown";
export type Verdict = "pass" | "reject" | "needs_evidence" | "defer";
export type ReviewerKind = "deterministic" | "model" | "reviewer";
export type ProposalStatus = "pending" | "rejected" | "admitted" | "needs_evidence";
export type DependencyCriticality = "low" | "medium" | "high" | "critical";

export interface ArtifactReference {
  host_ref?: string;
  content_hash?: Sha256;
  manifest_hash?: Sha256;
  content_ref?: string;
  artifact_id?: Uuid;
  version?: number;
  storage_mode?: "external" | "taric_stored";
  content_status?: "external" | "staged" | "available" | "unavailable" | "integrity_failed" | "quarantined" | "deleted";
  integrity_status?: "unverified" | "verified" | "mismatch" | "missing";
  payload_kind?: "text" | "binary" | "manifest";
  location?: string;
  media_type?: string;
  charset?: string;
  content_encoding?: string;
  transfer_encoding?: string;
  captured_at?: Timestamp;
  stored_at?: Timestamp;
  summary_ref?: string;
  summary?: string;
  byte_length?: number;
  chunk_count?: number;
  provenance_ref?: Uuid;
  derived_from?: Uuid;
  child_refs?: Uuid[];
}

export interface ArtifactSessionBinding {
  engagement_id: Uuid;
  session_id: string;
  root: string;
  mode: "host-session" | "run-bound";
  work_run_id?: Uuid;
  attempt_id?: Uuid;
  generation?: number;
  owner_host?: string;
  binding_id?: string;
  created_at?: Timestamp;
  manifest_hash?: Sha256;
}

export type ArtifactPayloadKind = "text" | "binary" | "manifest";

export interface ArtifactStoreBegin {
  engagement_id: Uuid;
  session_id: string;
  payload_kind: ArtifactPayloadKind;
  media_type: string;
  storage_mode?: "external" | "taric_stored";
  charset?: string;
  content_encoding?: string;
  transfer_encoding?: string;
  captured_at?: Timestamp;
  summary_ref?: string;
  summary?: string;
  expected_bytes?: number;
  expected_hash?: Sha256;
  category?: string;
  history_content_class?: "execution_history";
  host_ref?: string;
  work_run_id?: Uuid;
  attempt_id?: Uuid;
  generation?: number;
  base_content_ref?: string;
  parent_ref?: string;
  derived_from?: string;
  child_refs?: string[];
  idempotency_key?: string;
}

export interface HistoryQueryRequest {
  engagement_id: Uuid;
  session_id: string;
  work_run_id?: Uuid;
  attempt_id?: Uuid;
  kind?: "checkpoint" | "action" | "result" | "error";
  cursor?: string;
  page_size?: number;
}

export interface ArtifactSearchRequest {
  engagement_id: Uuid;
  session_id: string;
  query: string;
  work_run_id?: Uuid;
  attempt_id?: Uuid;
  cursor?: string;
  page_size?: number;
  max_response_bytes?: number;
}

export interface ArtifactHistoryReadRequest {
  engagement_id: Uuid;
  session_id: string;
  content_ref: string;
  offset?: number;
  length?: number;
  chunk_cursor?: string;
  max_response_bytes?: number;
}

export type EmptyRequest = Record<string, never>;

export interface EngagementInitRequest {
  name?: string;
  scope: {
    allowed_targets: string[];
    excluded_targets: string[];
    rules_of_engagement_ref: string;
    notes?: string;
    valid_from?: Timestamp;
    valid_until?: Timestamp;
  };
  contract_version?: string;
}

export interface EngagementStatusRequest {
  engagement_id: Uuid;
  contract_version?: string;
}

export interface EngagementIdRequest {
  engagement_id: Uuid;
  contract_version?: string;
}

export interface AdapterHostRequest {
  host: "pi" | "deepseek-harness" | "hermes";
  contract_version?: string;
}

export interface AdapterConfigRequest {
  host: "pi" | "deepseek-harness" | "hermes";
  config: Record<string, unknown>;
  contract_version?: string;
}

export interface ContextRequest {
  engagement_id: Uuid;
  budget?: number;
  include_candidates?: boolean;
  work_item_id?: Uuid;
  worker_role?: string;
  policy_version?: string;
  read_seq?: number;
  cursor?: string;
  filters?: Record<string, unknown>;
  ordering?: string;
  checkpoint?: Record<string, unknown>;
  resume_from_seq?: number;
  pending_actions?: Record<string, unknown>[];
  contract_version?: string;
}

export interface QueryRequest {
  engagement_id: Uuid;
  as_of?: number;
  trust_level?: TrustLevel;
  include_candidates?: boolean;
  cursor?: string;
  page_size?: number;
  kind?: string;
  contract_version?: string;
}

export interface ProposalListRequest {
  engagement_id: Uuid;
  cursor?: string;
  page_size?: number;
  contract_version?: string;
}

export interface AdmissionRequest {
  engagement_id: Uuid;
  proposal_id: Uuid;
  policy_digest: Sha256;
  expected_version: number;
  idempotency_key?: string;
  contract_version?: string;
}

export interface HostStateRequest {
  engagement_id: Uuid;
  limit?: number;
  contract_version?: string;
}

export interface WorkClaimRequest {
  engagement_id: Uuid;
  work_item_id: Uuid;
  agent_id: string;
  ttl_ms?: number;
  contract_version?: string;
}

export interface WorkRenewRequest {
  engagement_id: Uuid;
  work_run_id: Uuid;
  generation: number;
  ttl_ms?: number;
  contract_version?: string;
}

export interface WorkReclaimRequest {
  engagement_id: Uuid;
  work_run_id: Uuid;
  agent_id: string;
  ttl_ms?: number;
  contract_version?: string;
}

export interface WorkResumeRequest {
  engagement_id: Uuid;
  work_run_id: Uuid;
  contract_version?: string;
}

export interface CheckpointProposeRequest {
  engagement_id: Uuid;
  work_run_id: Uuid;
  generation: number;
  checkpoint: CheckpointProposeContent;
  contract_version?: string;
}

export interface AuditReconcileRequest {
  action?: "preview" | "replay" | "rebuild" | "reconcile";
  contract_version?: string;
}

export interface ErrorReportRequest {
  engagement_id: Uuid;
  work_run_id?: Uuid;
  generation?: number;
  error_ref?: string;
  message?: string;
  contract_version?: string;
}

export interface SnapshotExportRequest {
  engagement_id: Uuid;
  as_of?: number;
  contract_version?: string;
}

export interface ResourceRevisionRequest {
  engagement_id: Uuid;
  resource_id?: Uuid;
  expected_version?: number;
  asset_type?: "host" | "domain" | "service" | "web_app" | "route" | "endpoint" | "page" | "static_asset" | "workflow" | "dataset" | "feature" | "bundle" | "other";
  identity?: Record<string, unknown>;
  variant?: {
    method?: string;
    path_template?: string;
    parameter_set_hash?: Sha256;
    parameters?: string[];
    content_type?: string;
    principal_ref?: Uuid;
    tenant_ref?: Uuid;
    identity_ref?: Uuid;
    authentication_session_revision_ref?: Uuid;
  };
  method?: string;
  path?: string;
  parameter?: string;
  content_type?: string;
  principal_ref?: Uuid;
  tenant_ref?: Uuid;
  content_hash: Sha256;
  source_observation_refs: Uuid[];
  valid_from?: Timestamp;
  valid_until?: Timestamp;
  contract_version?: string;
}

export interface PatchSetRequest {
  engagement_id: Uuid;
  base_generation: number;
  base_versions?: Record<string, number>;
  read_set: Array<Uuid | {
    entity_ref: Uuid;
    version: number;
  }>;
  write_set: Array<Uuid | {
    entity_ref: Uuid;
    base_version: number;
    fields?: string[];
  }>;
  operations: Array<"upsert_resource" | "upsert_relation" | "replace_property" | "add_relation" | "remove_relation" | "revise_claim" | "revise_hypothesis" | "attach_observation" | {
    op?: "upsert" | "replace" | "add_relation" | "remove_relation";
    kind?: string;
    id?: Uuid;
    entity_id?: Uuid;
    patch?: Record<string, unknown>;
    changes?: Record<string, unknown>;
    base?: Record<string, unknown>;
    record?: ProposalCandidate;
    relation?: PatchRelationCandidate;
    expected_version?: number;
  }>;
  source_observation_refs: Uuid[];
  work_run_id?: Uuid;
  attempt_ref?: Uuid;
  generation?: number;
  contract_version?: string;
}

export interface RelationRequest {
  engagement_id: Uuid;
  from_ref: Uuid;
  predicate: "calls" | "defines" | "reads" | "writes" | "returns" | "belongs_to" | "protects" | "filters" | "authenticates" | "permits" | "denies" | "routes_to" | "depends_on" | "derived_from" | "implements" | "uses" | "supported_by" | "contradicted_by" | "tests";
  to_ref: Uuid;
  from_type?: "resource" | "resource_revision" | "relation" | "claim" | "test_hypothesis" | "attack_path" | "work_item" | "evidence" | "observation" | "finding" | "coverage" | "protective_control" | "protective_control_revision" | "control_observation" | "access_decision_observation" | "capability";
  to_type?: "resource" | "resource_revision" | "relation" | "claim" | "test_hypothesis" | "attack_path" | "work_item" | "evidence" | "observation" | "finding" | "coverage" | "protective_control" | "protective_control_revision" | "control_observation" | "access_decision_observation" | "capability";
  source_observation_refs: Uuid[];
  valid_from?: Timestamp;
  valid_until?: Timestamp;
  criticality?: "low" | "medium" | "high" | "critical";
  status?: "active" | "disputed" | "stale" | "retracted";
  confidence?: number;
  applicable_scope_ref?: Uuid;
  kind?: "relation";
}

export interface ResourceImpactRequest {
  engagement_id: Uuid;
  source_id: Uuid;
  limit?: number;
  continuation?: string;
  contract_version?: string;
}

export interface ProposalSubmitRequest {
  engagement_id: Uuid;
  subject_type: string;
  expected_version: number;
  proposal_id?: Uuid;
  client_request_id?: string;
  target_id?: Uuid;
  subject_ref?: Uuid;
  content: ProposalCandidate;
  work_run_id?: Uuid;
  generation?: number;
  idempotency_key?: string;
  contract_version?: string;
}

export type CaptureObservationRequest = {
  engagement_id: Uuid;
  subject_type?: string;
  expected_version?: number;
  target_id?: Uuid;
  work_run_id?: Uuid;
  generation?: number;
} & (
  { observation: ProposalCandidate; content?: ProposalCandidate } |
  { observation?: ProposalCandidate; content: ProposalCandidate }
);

export interface CheckpointCommitContent {
  work_run_ref: Uuid;
  work_item_ref: Uuid;
  scope_ref?: Uuid;
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
  target_version: number;
  work_item_version: number;
  scope_version: number;
  attempt_ref: Uuid;
  generation: number;
  owner: OwnerAttribution;
  lease_expires_at: Timestamp;
  source_read_seq: number;
  completed_steps: string[];
  observation_refs: Uuid[];
  evidence_refs: Uuid[];
  negative_results: string[];
  unresolved_work: string[];
  host_decision_refs: string[];
  external_action_state: "none" | "pending" | "unknown" | "executed" | "failed" | "blocked";
  next_steps: string[];
  action_refs: Uuid[];
  tool_result_refs: string[];
  budget: Budget;
  draft_refs: Uuid[];
  handoff_refs: Uuid[];
  context_manifest: ContextManifest;
  task_session_ref?: string;
  artifact_refs?: ArtifactReference[];
}

export interface CheckpointProposeContent {
  work_run_ref?: Uuid;
  work_item_ref?: Uuid;
  scope_ref?: Uuid;
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
  target_version?: number;
  work_item_version?: number;
  scope_version?: number;
  attempt_ref?: Uuid;
  generation?: number;
  owner?: OwnerAttribution;
  lease_expires_at?: Timestamp;
  source_read_seq: number;
  completed_steps: string[];
  observation_refs: Uuid[];
  evidence_refs: Uuid[];
  negative_results: string[];
  unresolved_work: string[];
  host_decision_refs: string[];
  external_action_state: "none" | "pending" | "unknown" | "executed" | "failed" | "blocked";
  next_steps: string[];
  action_refs: Uuid[];
  tool_result_refs: string[];
  budget: Budget;
  draft_refs: Uuid[];
  handoff_refs: Uuid[];
  context_manifest: ContextManifest;
  task_session_ref?: string;
  artifact_refs?: ArtifactReference[];
}

export interface CheckpointCommitRequest {
  engagement_id: Uuid;
  work_run_id: Uuid;
  generation: number;
  checkpoint: CheckpointCommitContent;
}

export interface ActionRecommendRequest {
  target: string;
  method: string;
  rationale: string;
  uncertainty?: string;
  scope?: string;
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
  constraints?: string[];
  limitations?: string[];
  memory_refs?: Uuid[];
  evidence_refs?: Uuid[];
  engagement_id: Uuid;
  work_run_id?: Uuid;
  generation?: number;
}

export interface ActionHostDecisionRequest {
  engagement_id: Uuid;
  work_run_id: Uuid;
  action_id: Uuid;
  generation: number;
  mode: ActionMode;
  host_decision_ref?: string;
  status: "authorized" | "denied";
}

export interface ActionHostResultRequest {
  engagement_id: Uuid;
  work_run_id: Uuid;
  action_id: Uuid;
  generation: number;
  mode: ActionMode;
  status: "executed" | "failed" | "unknown";
  result_ref?: string;
  host_decision_ref?: string;
  network_provenance?: ActionNetworkProvenance;
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
}

export interface ActionReconcileRequest {
  engagement_id: Uuid;
  work_run_id: Uuid;
  action_id: Uuid;
  generation: number;
  status: "executed" | "failed";
  result_ref: string;
}

export interface ControlObserveRequest {
  resource_ref: Uuid;
  control_ref?: Uuid | null;
  operation: string;
  conditions: string[];
  outcome: "observed" | "suspected" | "not_observed" | "inconclusive" | "changed";
  decision_layer: DecisionLayer;
  origin_reached: OriginReached;
  origin_outcome: OriginOutcome;
  observed_at?: Timestamp;
  evidence_refs: Uuid[];
  limitations: string[];
  identity_ref?: Uuid;
  auth_metadata?: AuthMetadata;
  network_condition?: string;
  fingerprint?: string;
  engagement_id: Uuid;
}

export interface AccessObserveRequest {
  resource_ref: Uuid;
  identity_ref?: Uuid;
  control_ref?: Uuid;
  operation: string;
  conditions: string[];
  decision: "allow" | "deny" | "challenge" | "filtered" | "unknown";
  decision_layer: DecisionLayer;
  origin_reached: OriginReached;
  origin_outcome: OriginOutcome;
  observed_at?: Timestamp;
  evidence_refs: Uuid[];
  limitations: string[];
  auth_metadata?: AuthMetadata;
  network_condition?: string;
  control_revision_refs?: Uuid[];
  policy_snapshot_hashes?: Array<Sha256 | null>;
  resource_revision_ref?: Uuid;
  authentication_session_revision_ref?: Uuid | null;
  tenant_ref?: Uuid;
  engagement_id: Uuid;
}

export interface CoverageGateRequest {
  engagement_id: Uuid;
  manifest_ref?: Uuid;
  manifest_digest?: Sha256;
  resource_refs?: Uuid[];
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
  test_category?: string;
  as_of?: number;
  contract_version?: string;
}

export interface PatchRelationCandidate {
  engagement_id?: Uuid;
  from_ref: Uuid;
  predicate: "calls" | "defines" | "reads" | "writes" | "returns" | "belongs_to" | "protects" | "filters" | "authenticates" | "permits" | "denies" | "routes_to" | "depends_on" | "derived_from" | "implements" | "uses" | "supported_by" | "contradicted_by" | "tests";
  to_ref: Uuid;
  from_type?: "resource" | "resource_revision" | "relation" | "claim" | "test_hypothesis" | "attack_path" | "work_item" | "evidence" | "observation" | "finding" | "coverage" | "protective_control" | "protective_control_revision" | "control_observation" | "access_decision_observation" | "capability";
  to_type?: "resource" | "resource_revision" | "relation" | "claim" | "test_hypothesis" | "attack_path" | "work_item" | "evidence" | "observation" | "finding" | "coverage" | "protective_control" | "protective_control_revision" | "control_observation" | "access_decision_observation" | "capability";
  source_observation_refs: Uuid[];
  valid_from?: Timestamp;
  valid_until?: Timestamp;
  criticality?: "low" | "medium" | "high" | "critical";
  status?: "active" | "disputed" | "stale" | "retracted";
  confidence?: number;
  applicable_scope_ref?: Uuid;
  kind?: "relation";
}

export interface ArtifactIngestFileRequest extends ArtifactStoreBegin {
  path: string;
  authorize_spool_access: true;
  delete_source?: boolean;
}

export interface ArtifactStoreAppend {
  engagement_id: Uuid;
  session_id: string;
  upload_id: string;
  ordinal: number;
  offset?: number;
  chunk_hash: Sha256;
  data: string;
  encoding?: "base64";
  idempotency_key?: string;
}

export interface ArtifactStoreCommit {
  engagement_id: Uuid;
  session_id: string;
  upload_id: string;
  total_bytes: number;
  chunk_count?: number;
  content_hash: Sha256;
  manifest_hash?: Sha256;
  idempotency_key?: string;
}

export interface ArtifactContentRead {
  engagement_id: Uuid;
  session_id: string;
  content_ref: string;
  offset?: number;
  length?: number;
  chunk_cursor?: string;
  include_content?: boolean;
  max_response_bytes?: number;
}

export interface ArtifactContentList {
  engagement_id: Uuid;
  session_id: string;
  cursor?: string;
  page_size?: number;
  category?: string;
  media_type?: string;
  work_run_id?: Uuid;
  include_content?: boolean;
  max_response_bytes?: number;
}

export interface ArtifactSessionOutput {
  engagement_id: Uuid;
  session_id: string;
  cursor?: string;
  execution_cursor?: string;
  page_size?: number;
  include_content?: boolean;
  max_response_bytes?: number;
  work_run_id?: Uuid;
  attempt_id?: Uuid;
}

export interface Provenance {
  host_id: string;
  producer_id: string;
  source_kind: SourceKind;
  source_refs?: Uuid[];
  worker_id?: string;
  attempt_ref?: Uuid;
  dispatch_id?: string;
}

export interface ProposalProvenance extends Omit<Provenance, "source_kind"> {
  source_kind: "model" | "worker" | "host" | "tool" | "import";
}
export interface ProposalCandidate {
  schema_version: "1.0.0";
  engagement_id: Uuid;
  kind: string;
  provenance?: ProposalProvenance;
  [key: string]: unknown;
}
export interface ProposalEnvelope {
  engagement_id: Uuid;
  subject_type: string;
  expected_version: number;
  proposal_id?: Uuid;
  client_request_id?: string;
  target_id?: Uuid;
  subject_ref?: Uuid;
  content: ProposalCandidate;
}
export interface PromotionL2 {
  engagement_id: Uuid;
  proposal_id: Uuid;
  target_id: Uuid;
  expected_version: number;
  input_hash: Sha256;
  evidence_snapshot_hash: Sha256;
  policy_digest: Sha256;
  review_refs: Uuid[];
  idempotency_key?: string;
}

export interface ReviewPackRequest {
  engagement_id: Uuid;
  proposal_id: Uuid;
}

export interface ReviewSubmitRequest {
  engagement_id: Uuid;
  proposal_id: Uuid;
  reviewer_id: string;
  reviewer_kind: "reviewer";
  input_hash: Sha256;
  verdict: "pass" | "reject" | "needs_evidence" | "defer";
  policy_digest: Sha256;
  evidence_snapshot_hash?: Sha256;
  rubric_hash?: Sha256;
  limitations?: string[];
  idempotency_key?: string;
}

export interface RecordBase {
  id: Uuid;
  schema_version: "1.0.0";
  engagement_id: Uuid;
  created_at: Timestamp;
  provenance: Provenance;
}

/** Core writer 维护的字段：调用者不得设置。 */
export interface CoreManagedFields {
  kind?: string;
  version?: number;
  trust_level?: TrustLevel;
  display_id?: string;
  commit_seq?: number;
  policy_digest?: Sha256;
  policy_version?: string;
  trust_phase?: "proposal" | "machine_approved" | "independently_verified";
  risk_class?: "informational" | "low" | "medium" | "high" | "critical" | "finding" | "action";
  review_refs?: Uuid[];
  review_after?: Timestamp;
  review_ref?: Uuid;
  recall_excluded?: boolean;
  stale_reason?: string;
  updated_at?: Timestamp;
  superseded_by?: Uuid;
  expires_at?: Timestamp;
  evidence_claimed?: boolean;
}

export interface Budget {
  actions?: number;
  tokens?: number;
  characters?: number;
  duration_seconds?: number;
}

export interface OwnerAttribution {
  host_id: string;
  agent_id: string;
  dispatch_id?: string;
}

export interface AuthMetadata {
  scheme?: string;
  principal_class?: string;
  session_ref?: string;
  session_state?: string;
  authentication_method?: string;
}

export interface ContextManifest {
  context_snapshot_id?: Uuid;
  read_seq?: number;
  budget_unit?: "characters" | "tokens";
  budget?: number;
  builder_version?: string;
  policy_digest?: Sha256;
  adapter_manifest?: Record<string, unknown>;
  sources?: Record<string, unknown>[];
  omitted?: Record<string, unknown>[];
  unexamined?: Record<string, unknown>[];
}

export interface Scope extends RecordBase, CoreManagedFields {
  allowed_targets: string[];
  excluded_targets: string[];
  rules_of_engagement_ref: string;
  valid_from?: Timestamp;
  valid_until?: Timestamp;
  notes?: string;
  current_revision_ref?: Uuid;
  revision_number?: number;
  revision_state?: "approved" | "invalidated";
  invalidation_ref?: Uuid;
  policy_digest?: Sha256;
}

export interface ScopePolicy {
  allowed_targets: string[];
  excluded_targets: string[];
  protocols: Array<"http" | "https" | "tcp" | "udp">;
  ports: Array<{ from: number; to: number }>;
  methods: string[];
  dns: {
    require_pinned_addresses: boolean;
    reject_private_addresses: boolean;
    max_addresses: number;
  };
  redirects: {
    max_hops: number;
    same_scope_only: boolean;
  };
  valid_from: Timestamp;
  valid_until: Timestamp;
  execution_policy?: "strict" | "range_relaxed";
  command_policy?: {
    allowlist?: string[];
    denylist?: string[];
    interceptList?: string[];
    approvalTimeoutMs?: number;
  };
}

/** Immutable ROE and normalized policy binding for one Scope version. */
export interface ScopeRevision extends RecordBase, CoreManagedFields {
  scope_ref: Uuid;
  revision: number;
  supersedes?: Uuid;
  policy: ScopePolicy;
  roe_artifact_ref: string;
  roe_artifact_version: number;
  roe_content_hash: Sha256;
  policy_digest: Sha256;
  approval_status: "approved";
  approved_by: string;
  approved_at: Timestamp;
}

/** Immutable invalidation fact for a previously approved ScopeRevision. */
export interface ScopeInvalidation extends RecordBase, CoreManagedFields {
  scope_ref: Uuid;
  scope_revision_ref: Uuid;
  reason: string;
  actor_id: string;
  invalidated_at: Timestamp;
  idempotency_key: string;
}

export interface Engagement extends RecordBase, CoreManagedFields {
  name: string;
  scope_ref: Uuid;
  status: "active" | "paused" | "completed" | "archived";
  action_mode?: ActionMode;
}

export interface ReportSnapshot extends RecordBase, CoreManagedFields {
  manifest_ref: Uuid; manifest_digest: Sha256; scope_revision_ref: Uuid; policy_digest: Sha256;
  resource_revision_refs: Uuid[]; coverage_read_seq: number; coverage_snapshot_digest: Sha256;
  coverage_gate_digest: Sha256; coverage_can_close: boolean; coverage_complete_domain: boolean; coverage_gap_kinds: string[];
  evidence_read_seq: number; evidence_refs: Uuid[]; evidence_snapshot_hash: Sha256;
  report_artifact_session_id: string; report_artifact_ref: string; report_artifact_id: Uuid; report_artifact_version: number; report_artifact_digest: Sha256;
  authority_read_seq: number; snapshot_digest: Sha256; committed_at: Timestamp;
}

export interface CloseDecision extends RecordBase, CoreManagedFields {
  decision: "closed" | "reopened"; report_snapshot_ref: Uuid; actor_id: string; reason: string;
  expected_authority_seq: number; snapshot_read_seq: number; scope_revision_ref: Uuid; policy_digest: Sha256;
  coverage_snapshot_digest: Sha256; evidence_snapshot_hash: Sha256; resource_revision_refs: Uuid[]; supersedes?: Uuid; decided_at: Timestamp;
}

export interface Resource extends RecordBase, CoreManagedFields {
  /** 记录判别字段，由 Core 固定为 `resource`，不承载资产分类语义。 */
  kind: "resource";
  /** 攻击面资产分类。设计文档 §118 的 host/domain/service/endpoint/route/page/static asset 词汇。 */
  asset_type: "host" | "domain" | "service" | "web_app" | "route" | "endpoint" | "page" | "static_asset" | "workflow" | "dataset" | "feature" | "bundle" | "other";
  identity: Record<string, unknown>;
  revision: number;
  name?: string;
  content_hash?: Sha256;
  artifact_refs?: ArtifactReference[];
  tags?: string[];
}

/** Immutable snapshot of one variant of a stable logical resource. */
export interface ResourceRevision extends RecordBase, CoreManagedFields {
  resource_ref: Uuid;
  revision: number;
  logical_identity: Record<string, unknown>;
  variant: ResourceVariant;
  content_hash: Sha256;
  source_observation_refs: Uuid[];
  observed_at?: Timestamp;
  valid_from: Timestamp;
  valid_until?: Timestamp;
  supersedes?: Uuid;
  raw_refs?: Array<{ object_hash: Sha256; start?: number; end?: number }>;
}

export interface ResourceVariant {
  method?: string;
  path_template?: string;
  parameter_set_hash?: Sha256;
  parameters?: string[];
  content_type?: string;
  principal_ref?: Uuid;
  tenant_ref?: Uuid;
  identity_ref?: Uuid;
  authentication_session_revision_ref?: Uuid;
}

export interface Observation extends RecordBase, CoreManagedFields {
  resource_ref: Uuid;
  observed_at: Timestamp;
  statement: string;
  artifact_refs: ArtifactReference[];
  limitations?: string[];
  status?: RecallStatus;
}

export interface Relation extends RecordBase, CoreManagedFields {
  from_ref: Uuid;
  from_type: "resource" | "resource_revision" | "relation" | "claim" | "test_hypothesis" | "attack_path" | "work_item" | "evidence" | "observation" | "finding" | "coverage" | "protective_control" | "protective_control_revision" | "control_observation" | "access_decision_observation" | "capability";
  predicate: "calls" | "defines" | "reads" | "writes" | "returns" | "belongs_to" | "protects" | "filters" | "authenticates" | "permits" | "denies" | "routes_to" | "depends_on" | "derived_from" | "implements" | "uses" | "supported_by" | "contradicted_by" | "tests";
  to_ref: Uuid;
  to_type: Relation["from_type"];
  version: number;
  source_observation_refs: Uuid[];
  valid_from: Timestamp;
  valid_until?: Timestamp;
  criticality: DependencyCriticality;
  status?: "active" | "disputed" | "stale" | "retracted";
  confidence?: number;
  applicable_scope_ref?: Uuid;
}

export interface TestHypothesis extends RecordBase, CoreManagedFields {
  title: string;
  proposition: string;
  status: "proposed" | "supported" | "contradicted" | "inconclusive" | "stale" | "replan_required" | "retracted" | "superseded";
  version: number;
  source_observation_refs: Uuid[];
  resource_revision_refs?: Uuid[];
  claim_refs?: Uuid[];
  coverage_refs?: Uuid[];
  depends_on?: Uuid[];
  evidence_refs?: Uuid[];
  limitations: string[];
  valid_from: Timestamp;
  valid_until?: Timestamp;
  criticality: DependencyCriticality;
  applicable_scope_ref?: Uuid;
}

export interface AttackPathStep {
  subject_type: "resource_revision" | "relation" | "claim" | "finding" | "capability";
  subject_ref: Uuid;
  label?: string;
}

export interface AttackPath extends RecordBase, CoreManagedFields {
  title: string;
  status: "proposed" | "active" | "stale" | "retracted" | "superseded";
  version: number;
  steps: AttackPathStep[];
  source_observation_refs: Uuid[];
  depends_on?: Uuid[];
  valid_from: Timestamp;
  valid_until?: Timestamp;
  criticality: DependencyCriticality;
  applicable_scope_ref?: Uuid;
}

export interface PatchSetEntry {
  entity_ref: Uuid;
  base_version: number;
  fields?: string[];
}

export interface PatchSet extends RecordBase, CoreManagedFields {
  base_generation: number;
  read_set: Array<{ entity_ref: Uuid; version: number }>;
  write_set: PatchSetEntry[];
  operations: Array<"upsert_resource" | "upsert_relation" | "replace_property" | "add_relation" | "remove_relation" | "revise_claim" | "revise_hypothesis" | "attach_observation">;
  source_refs: Uuid[];
  content_hash: Sha256;
  merge_status: "pending" | "merged" | "conflict";
  host_id?: string;
  agent_id?: string;
  run_id?: Uuid;
}

export interface ConflictCandidate {
  value: unknown;
  source_refs: Uuid[];
  patch_ref?: Uuid;
}

export interface Conflict extends RecordBase, CoreManagedFields {
  subject_ref: Uuid;
  field_path: string;
  base_version: number;
  current_version: number;
  base_value: unknown;
  candidates: ConflictCandidate[];
  diff: Record<string, unknown>;
  source_refs: Uuid[];
  merge_status: "open" | "resolved" | "accepted" | "rejected" | "deferred";
  resolution_ref?: Uuid;
}

export interface ImpactEvent extends RecordBase, CoreManagedFields {
  source_ref: Uuid;
  changed_dependency_ref: Uuid;
  affected_refs: Uuid[];
  criticality: DependencyCriticality;
  disposition: "stale_for_current_use" | "requires_revalidation" | "revoked";
  reason_code: "resource_changed" | "relation_changed" | "claim_withdrawn" | "control_changed" | "policy_changed" | "identity_changed" | "other";
  continuation?: string;
  pending_watermark?: number;
}

export interface Claim extends RecordBase, CoreManagedFields {
  proposition: string;
  status: "proposed" | "supported" | "contradicted" | "inconclusive" | "stale" | "retracted" | "superseded";
  evidence_refs: Uuid[];
  limitations: string[];
  observation_refs?: Uuid[];
  applicable_scope_ref?: Uuid;
  title?: string;
}

export interface WorkItem extends RecordBase, CoreManagedFields {
  title: string;
  scope_ref?: Uuid;
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
  target_version?: number;
  status: WorkStatus;
  acceptance_criteria: string[];
  goal?: string;
  acceptance?: string[];
  depends_on?: Uuid[];
  /** Scheduling hint metadata: target resources this work item touches. Never a target-resource lock. */
  resource_refs?: Uuid[];
  risk_class?: "informational" | "finding" | "action";
  risk_budget?: Budget;
}

export interface Evidence extends RecordBase, CoreManagedFields {
  artifact_ref: ArtifactReference;
  observed_at: Timestamp;
  limitations: string[];
  resource_ref?: Uuid;
  statement?: string;
}

export interface Finding extends RecordBase, CoreManagedFields {
  title: string;
  claim_refs: Uuid[];
  evidence_refs: Uuid[];
  review_ref?: Uuid;
  status: "draft" | "verified" | "retracted" | "stale";
  severity?: "informational" | "low" | "medium" | "high" | "critical";
  limitations?: string[];
  applicable_scope_ref?: Uuid;
}

export interface CoverageCell extends RecordBase, CoreManagedFields {
  resource_ref: Uuid;
  test_category: string;
  status: CoverageStatus;
  limitations: string[];
  resource_revision_ref?: Uuid;
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
  identity_ref?: Uuid;
  operation?: string;
  parameter?: string;
  conditions?: string[];
  tested_at?: Timestamp;
  evidence_refs?: Uuid[];
  control_observation_ref?: Uuid;
  origin_reached?: OriginReached;
  external_result_state?: "ingested" | "pending" | "unavailable";
}

export interface CoverageDimension {
  resource_ref: Uuid;
  resource_revision_ref?: Uuid;
  test_category: string;
  identity_ref?: Uuid;
  role?: string;
  tenant_ref?: Uuid;
  operation?: string;
  path?: string;
  parameter?: string;
  method?: string;
  network_condition?: string;
  conditions: string[];
}

/** Immutable host-declared expected matrix, bound to one ScopeRevision. */
export interface CoverageManifest extends RecordBase, CoreManagedFields {
  scope_revision_ref: Uuid;
  policy_digest: Sha256;
  manifest_digest: Sha256;
  expected_cells: CoverageDimension[];
}

export interface NegativeObservation extends RecordBase, CoreManagedFields {
  statement: string;
  method: string;
  tested_resource_refs: Uuid[];
  conditions: string[];
  limitations: string[];
  bounded: true;
  baseline_ref?: Uuid;
  control_ref?: Uuid;
  identity_ref?: Uuid;
  operation?: string;
  parameter?: string;
  tested_at?: Timestamp;
  evidence_refs?: Uuid[];
}

export interface Proposal extends RecordBase, CoreManagedFields {
  subject_type: "observation" | "resource" | "relation" | "claim" | "work_item" | "evidence" | "finding" | "coverage" | "checkpoint" | "action_recommendation";
  content_hash: Sha256;
  status: ProposalStatus;
  expected_version: number;
  proposal_id?: Uuid;
  client_request_id?: string;
  target_id?: Uuid;
  subject_ref?: Uuid;
  canonical_id?: Uuid;
  canonical_version?: number;
  content?: ProposalCandidate;
  evidence_refs?: Uuid[];
}

export interface Review extends RecordBase, CoreManagedFields {
  proposal_ref: Uuid;
  reviewer_id: string;
  reviewer_kind: ReviewerKind;
  input_hash: Sha256;
  verdict: Verdict;
  policy_digest?: Sha256;
  rubric_hash?: Sha256;
  evidence_snapshot_hash?: Sha256;
  limitations?: string[];
}

export interface ProtectiveControl extends RecordBase, CoreManagedFields {
  name: string;
  layer: DecisionLayer;
  resource_ref: Uuid;
  current_revision_ref?: Uuid;
  protected_resource_refs?: Uuid[];
  source_observation_refs?: Uuid[];
  status?: "suspected" | "observed" | "configured" | "changed" | "unknown";
  valid_from?: Timestamp;
  valid_until?: Timestamp;
  control_kind?: string;
  control_type?: string;
}

export interface ProtectiveControlRevision extends RecordBase, CoreManagedFields {
  control_ref: Uuid;
  revision: number;
  layer: DecisionLayer;
  policy_snapshot_hash?: Sha256 | null;
  policy_artifact_ref?: Uuid | null;
  protected_resource_revision_refs: Uuid[];
  identity_conditions: string[];
  network_conditions: string[];
  valid_from: Timestamp;
  valid_until?: Timestamp;
  source_observation_refs: Uuid[];
  supersedes?: Uuid | null;
}

export interface ControlObservation extends RecordBase, CoreManagedFields {
  control_ref?: Uuid | null;
  control_revision_ref?: Uuid | null;
  policy_snapshot_hash?: Sha256 | null;
  outcome: ControlOutcome;
  observed_at: Timestamp;
  resource_ref?: Uuid;
  resource_revision_ref?: Uuid;
  operation?: string;
  conditions?: string[];
  decision_layer?: DecisionLayer;
  origin_reached?: OriginReached;
  origin_outcome?: OriginOutcome;
  evidence_refs?: Uuid[];
  limitations?: string[];
  identity_ref?: Uuid;
  authentication_session_revision_ref?: Uuid | null;
  auth_metadata?: AuthMetadata;
  network_condition?: string;
  fingerprint?: string;
}

export interface AccessDecisionObservation extends RecordBase, CoreManagedFields {
  resource_ref: Uuid;
  identity_ref: Uuid;
  operation: string;
  decision: AccessDecision;
  observed_at: Timestamp;
  control_ref?: Uuid | null;
  control_revision_refs?: Uuid[];
  policy_snapshot_hashes?: Array<Sha256 | null>;
  resource_revision_ref?: Uuid;
  authentication_session_revision_ref?: Uuid | null;
  tenant_ref?: Uuid;
  conditions?: string[];
  decision_layer?: DecisionLayer;
  origin_reached?: OriginReached;
  origin_outcome?: OriginOutcome;
  evidence_refs?: Uuid[];
  limitations?: string[];
  auth_metadata?: AuthMetadata;
  network_condition?: string;
}

export interface ControlApplicabilityEvent extends RecordBase, CoreManagedFields {
  subject_refs: Uuid[];
  changed_dependency_ref: Uuid;
  previous_policy_hash?: Sha256 | null;
  current_policy_hash?: Sha256 | null;
  affected_current_view_refs: Uuid[];
  disposition: "stale_for_current_use" | "requires_revalidation" | "revoked";
  reason_code: "policy_changed" | "control_changed" | "identity_changed" | "resource_changed" | "other";
  committed_at: Timestamp;
}

export interface Attempt extends RecordBase, CoreManagedFields {
  work_item_ref: Uuid;
  status: AttemptStatus;
  generation: number;
  work_run_ref?: Uuid;
  owner?: OwnerAttribution;
  lease_expires_at?: Timestamp;
  heartbeat_at?: Timestamp;
  started_at?: Timestamp;
  ended_at?: Timestamp;
  task_session_ref?: string;
  artifact_refs?: ArtifactReference[];
}

export interface WorkRun extends RecordBase, CoreManagedFields {
  work_item_ref: Uuid;
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
  status: WorkStatus;
  generation: number;
  attempt_ref?: Uuid;
  owner?: OwnerAttribution;
  lease_expires_at?: Timestamp;
  heartbeat_at?: Timestamp;
  checkpoint_id?: Uuid;
  read_seq?: number;
  pending_action_refs?: Uuid[];
  task_session_ref?: string;
  artifact_refs?: ArtifactReference[];
}

export interface Checkpoint extends RecordBase, CoreManagedFields {
  work_item_ref: Uuid;
  work_run_ref: Uuid;
  attempt_ref: Uuid;
  generation: number;
  target_version: number;
  work_item_version: number;
  scope_version: number;
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
  owner: OwnerAttribution;
  lease_expires_at: Timestamp;
  source_read_seq: number;
  completed_steps: string[];
  next_steps: string[];
  observation_refs: Uuid[];
  evidence_refs: Uuid[];
  negative_results: string[];
  unresolved_work: string[];
  host_decision_refs: string[];
  action_refs: Uuid[];
  tool_result_refs: string[];
  external_action_state: "none" | "pending" | "unknown" | "executed" | "failed" | "blocked";
  scope_ref?: Uuid;
  budget: Budget;
  draft_refs: Uuid[];
  handoff_refs: Uuid[];
  context_manifest: ContextManifest;
  task_session_ref?: string;
  artifact_refs?: ArtifactReference[];
}

export interface ActionNetworkRedirectHop {
  from: string;
  to: string;
  decision: "allowed" | "blocked";
  decided_at: Timestamp;
}

/** Host-reported connection provenance; Taric records these facts without executing traffic or verifying them independently. */
export interface ActionNetworkProvenance {
  approved_addresses: string[];
  connected_address: string;
  ip_family: "ipv4" | "ipv6";
  protocol: string;
  port: number;
  resolved_at: Timestamp;
  connected_at: Timestamp;
  completed_at?: Timestamp;
  redirect_chain: ActionNetworkRedirectHop[];
}

export interface ActionIntent extends RecordBase, CoreManagedFields {
  target: string;
  method: string;
  status: ActionStatus;
  rationale?: string;
  scope?: string;
  uncertainty?: string;
  constraints?: string[];
  limitations?: string[];
  memory_refs?: Uuid[];
  evidence_refs?: Uuid[];
  mode?: ActionMode;
  work_run_ref?: Uuid;
  attempt_ref?: Uuid;
  generation?: number;
  owner?: OwnerAttribution;
  host_decision_ref?: string;
  authorization_ref?: string;
  result_ref?: string;
  idempotency_key?: string;
  scope_revision_ref?: Uuid;
  policy_digest?: Sha256;
  network_provenance?: ActionNetworkProvenance;
  recorded_at?: Timestamp;
}

export interface AuditEvent {
  event_id: Uuid;
  commit_seq: number;
  event_type: string;
  created_at: Timestamp;
  hash: Sha256;
  subject_id?: Uuid;
  prev_hash?: string | null;
  actor_id?: string;
  host_id?: string;
  worker_id?: string;
  dispatch_id?: string;
  work_item_ref?: Uuid;
  work_run_ref?: Uuid;
  attempt_ref?: Uuid;
  proposal_ref?: Uuid;
  review_ref?: Uuid;
  entity_ref?: Uuid;
  policy_digest?: Sha256;
  input_hash?: Sha256;
  evidence_hash?: Sha256;
  idempotency_key?: string;
  changed_fields?: string[];
  before_hash?: string | null;
  after_hash?: string | null;
  payload?: Record<string, unknown>;
}

export interface ApiSuccess<T = unknown> { ok: true; data: T; request_id?: string }
export type DiagnosticParameter = string | number | boolean;
export interface DiagnosticViolation {
  instance_path: string;
  keyword: string;
  params?: Readonly<Record<string, DiagnosticParameter>>;
  message: string;
}
export interface ContractDiagnosticDetails {
  kind: "contract";
  contract_name: string;
  violations: readonly DiagnosticViolation[];
}
export interface CompatibilityDiagnosticDetails {
  kind: "compatibility";
  backend: "sqlite" | "postgresql" | "unknown";
  expected: Readonly<Record<string, string>>;
  observed?: Readonly<Record<string, string>>;
  failed_marker?: string;
  missing?: readonly string[];
}
export type ApiErrorDetails = ContractDiagnosticDetails | CompatibilityDiagnosticDetails;
export interface ApiError { code: string; message: string; follow_up?: string; details?: ApiErrorDetails }
export interface ApiErrorEnvelope { ok: false; error: ApiError }
export type ApiResponse<T = unknown> = ApiSuccess<T> | ApiErrorEnvelope;

/** 合同名 -> 记录类型。Core/CLI/MCP/Pi 都从这一份映射取类型。 */
export interface ContractTypeMap {
  ebEngagementPauseRequest: import("./ez-buddy/engagement.js").EngagementPauseRequest;
  plannerAuthorizationQueryRequest: import("./ez-buddy/planner.js").PlannerAuthorizationQueryRequest;
  plannerAuthorizationQueryResult: import("./ez-buddy/planner.js").PlannerAuthorizationQueryResult;
  ebEngagementResumeBusinessRequest: import("./ez-buddy/engagement.js").EngagementResumeBusinessRequest;
  ebEngagementResumeRequest: import("./ez-buddy/engagement.js").EngagementResumeRequest;
  ebEngagementControlReceipt: import("./ez-buddy/engagement.js").EngagementControlReceipt;
  ebEngagementResumeQueryResult: { receipt: import("./ez-buddy/engagement.js").EngagementControlReceipt | null };
  plannerSnapshotPolicy: PlannerSnapshotPolicy;
  plannerBudgetAmounts: import("./ez-buddy/planner.js").PlannerBudgetAmounts;
  plannerBudgetLimits: import("./ez-buddy/planner.js").PlannerBudgetLimits;
  plannerSnapshotScope: import("./ez-buddy/planner.js").PlannerSnapshotScope;
  plannerSnapshotPlan: import("./ez-buddy/planner.js").PlannerSnapshotPlan;
  plannerSnapshotAsset: import("./ez-buddy/planner.js").PlannerSnapshotAsset;
  plannerSnapshotTestItem: import("./ez-buddy/planner.js").PlannerSnapshotTestItem;
  plannerSnapshotCoverage: import("./ez-buddy/planner.js").PlannerSnapshotCoverage;
  plannerSnapshotAssignment: import("./ez-buddy/planner.js").PlannerSnapshotAssignment;
  plannerSnapshotJob: import("./ez-buddy/planner.js").PlannerSnapshotJob;
  plannerSnapshotRun: import("./ez-buddy/planner.js").PlannerSnapshotRun;
  plannerSnapshotEffect: import("./ez-buddy/planner.js").PlannerSnapshotEffect;
  plannerSnapshotAction: import("./ez-buddy/planner.js").PlannerSnapshotAction;
  plannerSnapshotProvider: import("./ez-buddy/planner.js").PlannerSnapshotProvider;
  plannerSnapshotReview: import("./ez-buddy/planner.js").PlannerSnapshotReview;
  plannerSnapshotBudget: import("./ez-buddy/planner.js").PlannerSnapshotBudget;
  plannerSnapshotHistory: import("./ez-buddy/planner.js").PlannerSnapshotHistory;
  plannerSnapshotLead: import("./ez-buddy/planner.js").PlannerSnapshotLead;
  plannerLeadDisposition: import("./ez-buddy/planner.js").PlannerLeadDisposition;
  plannerLeadAssignment: import("./ez-buddy/planner.js").PlannerLeadAssignment;
  ebLeadBrief: import("./ez-buddy/lead.js").EbLeadBrief;
  plannerSnapshotItem: import("./ez-buddy/planner.js").PlannerSnapshotItem;
  plannerCoverageProof: import("./ez-buddy/planner.js").PlannerCoverageProof;
  plannerAdvisoryBrief: import("./ez-buddy/planner.js").AdvisoryBriefPayload;
  plannerScratchpad: import("./ez-buddy/planner.js").PlannerScratchpadPayload;
  ebFindingClaim: import("./ez-buddy/finding-candidate.js").EbFindingClaim;
  ebFindingCandidate: import("./ez-buddy/finding-candidate.js").EbFindingCandidate;
  ebFindingCandidateSubmitRequest: import("./ez-buddy/finding-candidate.js").EbFindingCandidateSubmitRequest;
  ebFindingCandidateSubmitResult: import("./ez-buddy/finding-candidate.js").EbFindingCandidateSubmitResult;
  ebFindingCandidateQueryRequest: import("./ez-buddy/finding-candidate.js").EbFindingCandidateQueryRequest;
  ebFindingCandidateQueryResult: import("./ez-buddy/finding-candidate.js").EbFindingCandidateQueryResult;
  ebFindingCandidateDisposeRequest: import("./ez-buddy/finding-candidate.js").EbFindingCandidateDisposeRequest;
  ebFindingCandidateDisposeResult: import("./ez-buddy/finding-candidate.js").EbFindingCandidateDisposeResult;
  ebRetesterRequestRequest: import("./ez-buddy/retester.js").EbRetesterRequestRequest;
  ebRetesterRequestResult: import("./ez-buddy/retester.js").EbRetesterRequestResult;
  ebRetesterRequestStatus: import("./ez-buddy/retester.js").EbRetesterRequestStatus;
  ebRetesterRequestSummary: import("./ez-buddy/retester.js").EbRetesterRequestSummary;
  ebRetesterQueryRequest: import("./ez-buddy/retester.js").EbRetesterQueryRequest;
  ebRetesterQueryResult: import("./ez-buddy/retester.js").EbRetesterQueryResult;
  ebEvidenceRefRegisterRequest: import("./ez-buddy/evidence-refs.js").EbEvidenceRefRegisterRequest;
  ebEvidenceRefRegisterResult: import("./ez-buddy/evidence-refs.js").EbEvidenceRefRegisterResult;
  ebRetesterDispatchRequest: import("./ez-buddy/retester.js").EbRetesterDispatchRequest;
  ebRetesterDispatchResult: import("./ez-buddy/retester.js").EbRetesterDispatchResult;
  plannerScratchpadUpdate: import("./ez-buddy/planner.js").PlannerScratchpadUpdate;
  plannerArchivedScratchpadEntry: import("./ez-buddy/planner.js").PlannerArchivedScratchpadEntry;
  plannerScratchpadQueryRequest: import("./ez-buddy/planner.js").PlannerScratchpadQueryRequest;
  plannerScratchpadQueryResult: import("./ez-buddy/planner.js").PlannerScratchpadQueryResult;
  plannerContextForkSource: import("./ez-buddy/planner.js").PlannerContextForkSource;
  plannerAdaptiveBatchShard: import("./ez-buddy/planner.js").PlannerAdaptiveBatchShard;
  plannerSnapshotHeader: import("./ez-buddy/planner.js").PlannerSnapshotHeader;
  ebPlannerSnapshotRequest: import("./ez-buddy/planner.js").EbPlannerSnapshotRequest;
  ebPlannerSnapshotResult: import("./ez-buddy/planner.js").EbPlannerSnapshotResult;
  plannerJobInput: import("./ez-buddy/planner.js").PlannerJobInput;
  ebStateFoldPolicy: import("./ez-buddy/state-fold.js").EbStateFoldPolicy;
  ebStateFoldNodeKind: import("./ez-buddy/state-fold.js").EbStateFoldNodeKind;
  ebStateFoldPlanGroup: import("./ez-buddy/state-fold.js").EbStateFoldPlanGroup;
  ebStateFoldNodeSource: import("./ez-buddy/state-fold.js").EbStateFoldNodeSource;
  ebStateFoldPlanRequest: import("./ez-buddy/state-fold.js").EbStateFoldPlanRequest;
  ebStateFoldPlanResult: import("./ez-buddy/state-fold.js").EbStateFoldPlanResult;
  ebStateFoldCommitGroup: import("./ez-buddy/state-fold.js").EbStateFoldCommitGroup;
  ebStateFoldCommitRequest: import("./ez-buddy/state-fold.js").EbStateFoldCommitRequest;
  ebStateFoldCommitResult: import("./ez-buddy/state-fold.js").EbStateFoldCommitResult;
  ebStateFoldSummaryState: import("./ez-buddy/state-fold.js").EbStateFoldSummaryState;
  ebStateFoldSummaryView: import("./ez-buddy/state-fold.js").EbStateFoldSummaryView;
  ebStateFoldExpandRequest: import("./ez-buddy/state-fold.js").EbStateFoldExpandRequest;
  ebStateFoldExpandResult: import("./ez-buddy/state-fold.js").EbStateFoldExpandResult;
  ebStateFoldResurrectRequest: import("./ez-buddy/state-fold.js").EbStateFoldResurrectRequest;
  ebStateFoldResurrectResult: import("./ez-buddy/state-fold.js").EbStateFoldResurrectResult;
  ebStateFoldQueryRequest: import("./ez-buddy/state-fold.js").EbStateFoldQueryRequest;
  ebStateFoldQueryResult: import("./ez-buddy/state-fold.js").EbStateFoldQueryResult;
  ebStateFoldSealRequest: import("./ez-buddy/state-fold.js").EbStateFoldSealRequest;
  ebStateFoldSealResult: import("./ez-buddy/state-fold.js").EbStateFoldSealResult;
  ebPlannerCompactModelInput: import("./ez-buddy/state-fold.js").EbPlannerCompactModelInput;
  ebPlannerTickRequest: import("./ez-buddy/planner.js").EbPlannerTickRequest;
  ebPlannerTickResult: import("./ez-buddy/planner.js").EbPlannerTickResult;
  plannerTickHoldReason: import("./ez-buddy/planner.js").PlannerTickHoldReason;
  plannerDecision: import("./ez-buddy/planner.js").PlannerDecision;
  ebCandidateSourceRef: import("./ez-buddy/candidate.js").EbCandidateSourceRef;
  ebCandidateIntakeRequest: import("./ez-buddy/candidate.js").EbCandidateIntakeRequest;
  ebCandidateIntakeResult: import("./ez-buddy/candidate.js").EbCandidateIntakeResult;
  ebCandidateState: import("./ez-buddy/candidate.js").EbCandidateState;
  ebCandidateGetRequest: import("./ez-buddy/candidate.js").EbCandidateGetRequest;
  ebCandidateClaimInput: import("./ez-buddy/candidate.js").EbCandidateClaimInput;
  ebCandidateStageRequest: import("./ez-buddy/candidate.js").EbCandidateStageRequest;
  ebCandidateResolution: import("./ez-buddy/candidate.js").EbCandidateResolution;
  ebCandidateExpireRequest: import("./ez-buddy/candidate.js").EbCandidateExpireRequest;
  ebCandidateDisposeRequest: import("./ez-buddy/candidate.js").EbCandidateDisposeRequest;
  ebCandidateManifestItem: import("./ez-buddy/candidate.js").EbCandidateManifestItem;
  ebCandidateManifestRequest: import("./ez-buddy/candidate.js").EbCandidateManifestRequest;
  ebCandidateManifestPage: import("./ez-buddy/candidate.js").EbCandidateManifestPage;
  ebCandidateBarrierRequest: import("./ez-buddy/candidate.js").EbCandidateBarrierRequest;
  ebCandidateBarrierResult: import("./ez-buddy/candidate.js").EbCandidateBarrierResult;
  ebSourceRef: import("./ez-buddy/candidate.js").EbSourceRef;
  ebBoardScope: import("./ez-buddy/board.js").EbBoardScope;
  ebBoardItem: import("./ez-buddy/board.js").EbBoardItem;
  ebBoardAdd: import("./ez-buddy/board.js").EbBoardChange & { op: "add" };
  ebBoardUpdate: import("./ez-buddy/board.js").EbBoardChange & { op: "update" };
  ebBoardMerge: import("./ez-buddy/board.js").EbBoardChange & { op: "merge" };
  ebBoardRetire: import("./ez-buddy/board.js").EbBoardChange & { op: "retire" };
  ebBoardProposal: import("./ez-buddy/board.js").EbBoardProposal;
  ebBoardSnapshot: import("./ez-buddy/board.js").EbBoardSnapshot;
  ebBoardCommitInput: import("./ez-buddy/board.js").EbBoardCommitInput;
  ebFinalizationPhase: EbFinalizationPhase;
  ebSealIntent: import("./ez-buddy/reporting.js").EbSealIntent;
  ebFinalizationState: import("./ez-buddy/reporting.js").EbFinalizationState;
  ebFinalizationReopenRequest: import("./ez-buddy/reporting.js").EbFinalizationReopenRequest;
  ebFinalizationQueryRequest: import("./ez-buddy/reporting.js").EbFinalizationQueryRequest;
  ebFinalizationQueryResult: import("./ez-buddy/reporting.js").EbFinalizationQueryResult;
  ebSourceEntry: import("./ez-buddy/reporting.js").EbSourceEntry;
  ebSourceTotals: import("./ez-buddy/reporting.js").EbSourceTotals;
  ebSourceWatermarks: import("./ez-buddy/reporting.js").EbSourceWatermarks;
  ebSourceSnapshot: import("./ez-buddy/reporting.js").EbSourceSnapshot;
  ebSourceManifest: import("./ez-buddy/reporting.js").EbSourceManifest;
  ebSourceOpenRequest: import("./ez-buddy/reporting.js").EbSourceOpenRequest;
  ebSourceOpenResult: import("./ez-buddy/reporting.js").EbSourceOpenResult;
  ebSourcePageRequest: import("./ez-buddy/reporting.js").EbSourcePageRequest;
  ebSourcePage: import("./ez-buddy/reporting.js").EbSourcePage;
  ebSourceFreezeRequest: import("./ez-buddy/reporting.js").EbSourceFreezeRequest;
  ebSourceQueryRequest: import("./ez-buddy/reporting.js").EbSourceQueryRequest;
  ebFinalReportRevision: import("./ez-buddy/reporting.js").EbFinalReportRevision;
  ebResidualDisposition: import("./ez-buddy/reporting.js").EbResidualDisposition;
  ebResidualQueryRequest: import("./ez-buddy/reporting.js").EbResidualQueryRequest;
  ebResidualQueryResult: import("./ez-buddy/reporting.js").EbResidualQueryResult;
  ebHypothesisStatus: import("./ez-buddy/hypothesis.js").EbHypothesisStatus;
  ebHypothesisCandidate: import("./ez-buddy/hypothesis.js").EbHypothesisCandidate;
  ebHypothesisSyncRequest: import("./ez-buddy/hypothesis.js").EbHypothesisSyncRequest;
  ebHypothesisSyncResult: import("./ez-buddy/hypothesis.js").EbHypothesisSyncResult;
  ebHypothesisItem: import("./ez-buddy/hypothesis.js").EbHypothesisItem;
  ebHypothesisClosure: import("./ez-buddy/hypothesis.js").EbHypothesisClosure;
  ebHypothesisQueryRequest: import("./ez-buddy/hypothesis.js").EbHypothesisQueryRequest;
  ebHypothesisQueryResult: import("./ez-buddy/hypothesis.js").EbHypothesisQueryResult;
  ebFinding: import("./ez-buddy/reporting.js").EbFinding;
  ebFinalReportIr: import("./ez-buddy/reporting.js").EbFinalReportIr;
  ebQaIssue: import("./ez-buddy/reporting.js").EbQaIssue;
  ebReportIrCommitRequest: import("./ez-buddy/reporting.js").EbReportIrCommitRequest;
  ebReportWriterCommitRequest: import("./ez-buddy/reporting.js").EbReportWriterCommitRequest;
  ebReportArtifactCommitRequest: import("./ez-buddy/reporting.js").EbReportArtifactCommitRequest;
  ebReportArtifactRecord: import("./ez-buddy/reporting.js").EbReportArtifactRecord;
  ebReportQaCommitRequest: import("./ez-buddy/reporting.js").EbReportQaCommitRequest;
  ebReportQaRecord: import("./ez-buddy/reporting.js").EbReportQaRecord;
  ebReportPublishRequest: import("./ez-buddy/reporting.js").EbReportPublishRequest;
  ebPublicationRecord: import("./ez-buddy/reporting.js").EbPublicationRecord;
  ebReportRevisionQueryRequest: import("./ez-buddy/reporting.js").EbReportRevisionQueryRequest;
  ebReportArtifactQueryRequest: import("./ez-buddy/reporting.js").EbReportArtifactQueryRequest;
  ebFinalizationPreflightRequest: import("./ez-buddy/reporting.js").EbFinalizationPreflightRequest;
  ebFinalizationPreflightResult: import("./ez-buddy/reporting.js").EbFinalizationPreflightResult;
  ebReportInputsQueryRequest: import("./ez-buddy/reporting.js").EbReportInputsQueryRequest;
  ebReportInputs: import("./ez-buddy/reporting.js").EbReportInputs;
  ebPublishedReportArtifact: import("./ez-buddy/reporting.js").EbPublishedReportArtifact;

  scope: Scope;
  scopeRevision: ScopeRevision;
  scopeInvalidation: ScopeInvalidation;
  engagement: Engagement;
  reportSnapshot: ReportSnapshot;
  closeDecision: CloseDecision;
  resource: Resource;
  resourceRevision: ResourceRevision;
  observation: Observation;
  relation: Relation;
  testHypothesis: TestHypothesis;
  attackPath: AttackPath;
  patchSet: PatchSet;
  conflict: Conflict;
  impactEvent: ImpactEvent;
  claim: Claim;
  workItem: WorkItem;
  evidence: Evidence;
  finding: Finding;
  coverageCell: CoverageCell;
  coverageManifest: CoverageManifest;
  negativeObservation: NegativeObservation;
  proposal: Proposal;
  proposalEnvelope: ProposalEnvelope;
  proposalCandidate: ProposalCandidate;
  proposalProvenance: ProposalProvenance;
  promotionL2: PromotionL2;
  review: Review;
  protectiveControl: ProtectiveControl;
  protectiveControlRevision: ProtectiveControlRevision;
  controlObservation: ControlObservation;
  accessDecisionObservation: AccessDecisionObservation;
  controlApplicabilityEvent: ControlApplicabilityEvent;
  attempt: Attempt;
  workRun: WorkRun;
  checkpoint: Checkpoint;
  actionIntent: ActionIntent;
  auditEvent: AuditEvent;
  apiSuccess: ApiSuccess;
  apiError: ApiErrorEnvelope;
  emptyRequest: EmptyRequest;
  ebProcessingAuthorizeRequest: EbProcessingAuthorizeRequest;
  ebProcessingAuthorizeResult: EbProcessingAuthorizeResult;
  ebChecklistResult: EbChecklistResult;
  ebEvidenceDeclaration: EbEvidenceDeclaration;
  ebReportHistoryWatermark: EbReportHistoryWatermark;
  ebReportContent: EbReportContent;
  ebRuntimeIdentity: EbRuntimeIdentity;
  ebPhysicalObservation: EbPhysicalObservation;
  ebPhysicalProof: EbPhysicalProof;
  ebEffectRequest: EbEffectRequest;
  ebEffectClaimRequest: EbEffectClaimRequest;
  ebEffectClaimResult: EbEffectClaimResult;
  ebEffectAckRequest: EbEffectAckRequest;
  ebEffectResult: EbEffectResult;
  ebExecutionReconcileRequest: EbExecutionReconcileRequest;
  ebExecutionReconcileResult: EbExecutionReconcileResult;
  ebCheckpointCommitRequest: EbCheckpointCommitRequest;
  ebCheckpointLatestRequest: EbCheckpointLatestRequest;
  ebCheckpointGetRequest: EbCheckpointGetRequest;
  ebModelProfile: import("./ez-buddy/engagement.js").ModelProfile;
  ebModelProfileAuthorization: import("./ez-buddy/planner.js").ModelProfileAuthorization;
  ebRunReclaimRequest: EbRunReclaimRequest;
  ebRunRelayRequest: EbRunRelayRequest;
  ebRunRelayQueryRequest: EbRunRelayQueryRequest;
  ebCandidateConsumerRecoverRequest: EbCandidateConsumerRecoverRequest;
  ebProcessingQueryRequest: EbProcessingQueryRequest;
  ebRecoveryEntry: EbRecoveryEntry;
  ebSpoolProof: EbSpoolProof;
  ebRecoveryIngestRequest: EbRecoveryIngestRequest;
  ebRecoveryIngestResult: EbRecoveryIngestResult;
  ebRecoveryCommitRequest: EbRecoveryCommitRequest;
  ebRecoveryCommitResult: EbRecoveryCommitResult;

  ebReportAcceptRequest: EbReportAcceptRequest;
  ebReportAcceptResult: EbReportAcceptResult;
  ebReportQueryRequest: EbReportQueryRequest;
  ebReviewFreezeRequest: EbReviewFreezeRequest;
  ebReviewFreezeResult: EbReviewFreezeResult;
  ebReviewQueryRequest: EbReviewQueryRequest;
  ebReviewQueryResult: EbReviewQueryResult;
  ebReviewSnapshot: EbReviewSnapshot;
  ebReviewAuditSummaryQueryRequest: EbReviewAuditSummaryQueryRequest;
  ebReviewAuditSummaryPrepareRequest: EbReviewAuditSummaryPrepareRequest;
  ebObservationSource: import("./ez-buddy/review-observation.js").ObservationSource;
  ebRecordObservation: import("./ez-buddy/review-observation.js").RecordObservation;
  ebDisposeObservation: import("./ez-buddy/review-observation.js").DisposeObservation;
  ebEvidencePosition: import("./ez-buddy/review-observation.js").EvidencePosition;
  ebQueryObservations: import("./ez-buddy/review-observation.js").QueryObservations;
  ebObservationReceipt: import("./ez-buddy/review-observation.js").ObservationReceipt;
  ebObservationItem: import("./ez-buddy/review-observation.js").ObservationItem;
  ebObservationPage: import("./ez-buddy/review-observation.js").ObservationPage;
  ebFrozenAuditSource: FrozenAuditSource;
  ebAuditSourceItem: AuditSourceItem;
  ebAuditSummary: AuditSummary;
  ebAuditSummaryQuery: AuditSummaryQuery;
  ebAuditSourcePageRequest: AuditSourcePageRequest;
  ebAuditSourceReadRequest: AuditSourceReadRequest;
  ebAuditSourcePageItem: AuditSourcePageItem;
  ebAuditSourcePage: AuditSourcePage;
  ebAuditSourceRead: AuditSourceRead;
  ebReviewerShardResult: EbReviewerShardResult;
  ebReviewerExecutionBeginRequest: EbReviewerExecutionBeginRequest;
  ebReviewerExecutionResultRequest: EbReviewerExecutionResultRequest;
  ebReviewerExecutionUnknownRequest: EbReviewerExecutionUnknownRequest;
  ebReviewerExecutionCancelRequest: EbReviewerExecutionCancelRequest;
  ebReviewerExecutionQueryRequest: EbReviewerExecutionQueryRequest;
  ebAssignmentDecision: EbAssignmentDecision;
  ebPhysicalStopProof: EbPhysicalStopProof;
  ebAssignmentDecisionApplyRequest: EbAssignmentDecisionApplyRequest;
  ebAssignmentQueryRequest: EbAssignmentQueryRequest;
  ebAssignmentQueryResult: EbAssignmentQueryResult;
  ebJobInput: EbJobInput;
  ebJobRef: EbJobRef;
  ebJobClaimRequest: EbJobClaimRequest;
  ebJobCommitRequest: EbJobCommitRequest;
  ebJobQueryRequest: EbJobQueryRequest;
  ebJobQueryResult: EbJobQueryResult;
  ebTaskManifest: EbTaskManifest;
  ebAssignmentCreateRequest: EbAssignmentCreateRequest;
  ebAssignmentCreateResult: EbAssignmentCreateResult;
  ebProcessingReadRequest: EbProcessingReadRequest;
  ebJobEnqueueRequest: EbJobEnqueueRequest;
  ebPrincipal: EbPrincipal;
  ebFence: EbFence;
  ebJobExecution: EbJobExecution;
  ebReconciliationReceipt: EbReconciliationReceipt;
  ebAuthorityActivateRequest: EbAuthorityActivateRequest;
  ebAuthorityReadyRequest: EbAuthorityReadyRequest;
  ebAuthorityResult: EbAuthorityResult;
  engagementInitRequest: EngagementInitRequest;
  engagementStatusRequest: EngagementStatusRequest;
  engagementIdRequest: EngagementIdRequest;
  adapterHostRequest: AdapterHostRequest;
  adapterConfigRequest: AdapterConfigRequest;
  contextRequest: ContextRequest;
  queryRequest: QueryRequest;
  proposalListRequest: ProposalListRequest;
  admissionRequest: AdmissionRequest;
  hostStateRequest: HostStateRequest;
  workClaimRequest: WorkClaimRequest;
  workRenewRequest: WorkRenewRequest;
  workReclaimRequest: WorkReclaimRequest;
  workResumeRequest: WorkResumeRequest;
  checkpointProposeRequest: CheckpointProposeRequest;
  auditReconcileRequest: AuditReconcileRequest;
  errorReportRequest: ErrorReportRequest;
  snapshotExportRequest: SnapshotExportRequest;
  resourceRevisionRequest: ResourceRevisionRequest;
  patchSetRequest: PatchSetRequest;
  relationRequest: RelationRequest;
  resourceImpactRequest: ResourceImpactRequest;
  proposalSubmitRequest: ProposalSubmitRequest;
  captureObservationRequest: CaptureObservationRequest;
  checkpointCommitContent: CheckpointCommitContent;
  checkpointProposeContent: CheckpointProposeContent;
  checkpointCommitRequest: CheckpointCommitRequest;
  actionRecommendRequest: ActionRecommendRequest;
  actionHostDecisionRequest: ActionHostDecisionRequest;
  actionHostResultRequest: ActionHostResultRequest;
  actionReconcileRequest: ActionReconcileRequest;
  controlObserveRequest: ControlObserveRequest;
  accessObserveRequest: AccessObserveRequest;
  coverageGateRequest: CoverageGateRequest;
  patchRelationCandidate: PatchRelationCandidate;
  ebCollabBoardMessage: import("./ez-buddy/collab.js").EbCollabBoardMessage;
  ebCollabBoardAppendRequest: import("./ez-buddy/collab.js").EbCollabBoardAppendRequest;
  ebCollabBoardAppendResult: import("./ez-buddy/collab.js").EbCollabBoardAppendResult;
  ebCollabBoardQueryRequest: import("./ez-buddy/collab.js").EbCollabBoardQueryRequest;
  ebCollabBoardQueryResult: import("./ez-buddy/collab.js").EbCollabBoardQueryResult;
  ebAuditObservation: import("./ez-buddy/audit-observation.js").EbAuditObservation;
  ebAuditObservationRecordRequest: import("./ez-buddy/audit-observation.js").EbAuditObservationRecordRequest;
  ebAuditObservationRecordResult: import("./ez-buddy/audit-observation.js").EbAuditObservationRecordResult;
  ebAuditObservationDisposeRequest: import("./ez-buddy/audit-observation.js").EbAuditObservationDisposeRequest;
  ebAuditObservationDisposeResult: import("./ez-buddy/audit-observation.js").EbAuditObservationDisposeResult;
  ebAuditObservationQueryRequest: import("./ez-buddy/audit-observation.js").EbAuditObservationQueryRequest;
  ebAuditObservationQueryResult: import("./ez-buddy/audit-observation.js").EbAuditObservationQueryResult;
  ebAuditObservationBarrierRequest: import("./ez-buddy/audit-observation.js").EbAuditObservationBarrierRequest;
  ebAuditObservationBarrierResult: import("./ez-buddy/audit-observation.js").EbAuditObservationBarrierResult;
  ebAuditObservationCompleteRequest: import("./ez-buddy/audit-observation.js").EbAuditObservationCompleteRequest;
  ebAuditObservationCompleteResult: import("./ez-buddy/audit-observation.js").EbAuditObservationCompleteResult;
  ebRosterMember: import("./ez-buddy/collab.js").EbRosterMember;
  ebRosterUpsertRequest: import("./ez-buddy/collab.js").EbRosterUpsertRequest;
  ebRosterUpsertResult: import("./ez-buddy/collab.js").EbRosterUpsertResult;
  ebRosterQueryRequest: import("./ez-buddy/collab.js").EbRosterQueryRequest;
  ebRosterQueryResult: import("./ez-buddy/collab.js").EbRosterQueryResult;
}


export type EbRuntimeIdentity = { state: "unbound" } | { state: "bound"; hostId: string; bootId: string; supervisorIncarnation: string; workerId: string; containerId: string; processStartIdentity: string | null };
export type EbPhysicalObservationBase = { identity: EbRuntimeIdentity; outcome: "running" | "exited" | "never_started" | "absent" | "unknown"; treeExited: boolean; channelsClosed: boolean; ownedJobsReconciled: boolean; ownedActionIds: string[]; unresolvedActionIds: string[]; inventoryDigest: string | null };
export type EbPhysicalObservation =
  | (EbPhysicalObservationBase & import("./ez-buddy/physical-stop.js").EbNonInheritIsolationFields)
  | (EbPhysicalObservationBase & import("./ez-buddy/physical-stop.js").EbInheritReadonlyStopFields);
export type EbPhysicalProof = { receiptId: string; observerHostId: string; observerBootId: string; observerSupervisorIncarnation: string; observedAt: string; expiresAt: string; observation: EbPhysicalObservation; signature: string };
export type EbCurrentManager = { engagementId: string; requestId: string; managerEpoch: number; recoveryIncarnation: string };
export type EbEffectTarget = { effectId: string; runId: string; kind: "launch" | "stop"; fence: EbFence };
export type EbEffectRequest = EbCurrentManager & EbEffectTarget & ({ mode: "ensure"; physicalIdentity: EbRuntimeIdentity } | { mode: "bind"; claimRef: string; physicalIdentity: Extract<EbRuntimeIdentity, { state: "bound" }>; bindingProof: EbPhysicalProof });
export type EbEffectClaimRequest = EbCurrentManager & EbEffectTarget;
export type EbEffectClaimResult = EbEffectTarget & { status: "applying"; claimRef: string; claimExpiresAt: string; physicalIdentity: EbRuntimeIdentity; identityHash: string };
export type EbEffectAckRequest = EbCurrentManager & EbEffectTarget & { claimRef: string; physicalIdentity: EbRuntimeIdentity; status: "applied" | "failed" | "unknown"; proof: EbPhysicalProof };
export type EbEffectResult = { effectId: string; status: "requested" | "applying" | "applied" | "failed" | "unknown"; physicalIdentity: EbRuntimeIdentity; receiptRef: string | null };
export type EbExecutionReconcileRequest = EbCurrentManager & { fence: EbFence; effectId: string; claimRef: string; observation: EbPhysicalProof; outcome: "failed" | "cancelled" | "lost" };
export type EbExecutionReconcileResult = { executionTerminal: true; launchAllowed: false; receiptRef: string; runStatus: "completed" | "failed" | "cancelled" | "lost" };
export type EbCheckpointCommitRequest = { engagementId: string; runId: string; generation: number; checkpoint: JsonObject };
export type EbCheckpointLatestRequest = { engagementId: string; runId: string };
/** 按检查点读取历史 ContextRevision（非 head）：只允许该 relay 的 successorJobId 读取。 */
export type EbCheckpointGetRequest = { engagementId: string; checkpointRef: string; successorJobId: string };
export type EbRunReclaimRequest = EbCurrentManager & { runId: string };
export type EbRunRelayRequest = EbCurrentManager & { predecessorRunId: string; decision: "relay" | "block"; reason: string };
export type EbRunRelayQueryRequest = { engagementId: string; predecessorRunId?: string; successorJobId?: string };
export type EbCandidateConsumerRecoverRequest = EbCurrentManager;
export type EbProcessingQueryRequest = { engagementId: string; authorizationRef: string };
export type EbRecoveryEntry = { entryId: string; kind: "envelope" | "report" | "history" | "action_receipt"; byteHash: string; byteLength: number; sourceSessionId: string; branchId: string | null; fromSequence: number | null; throughSequence: number | null; actionId: string | null };
export type EbSpoolProof = { engagementId: string; assignmentId: string; fence: EbFence; sourceRecoveryIncarnation: string; deliveryId: string; reportRequestId: string; payloadHash: string; capturedAt: string; hostId: string; bootId: string; supervisorIncarnation: string; entries: EbRecoveryEntry[]; receiptId: string; signature: string };
export type EbRecoveryIngestRequest = EbCurrentManager & { spoolProof: EbSpoolProof; entryId: string; path: string };
export type EbRecoveryIngestResult = { recoverySessionId: string; entryId: string; contentRef: string; byteHash: string; byteLength: number };
export type EbRecoveryCommitRequest = EbCurrentManager & { spoolProof: EbSpoolProof; entries: { entryId: string; recoverySessionId: string; contentRef: string }[] };
export type EbRecoveryCommitResult = { recoveryRef: string; disposition: "report_accepted" | "already_accepted" | "historical_material"; reportReceipt: JsonObject | null; unresolvedActionIds: string[] };

export type { BootstrapPrincipal, EngagementRecord, EngagementMetadata, EngagementSlot, CreateEngagementInput } from "./ez-buddy/engagement.js";
