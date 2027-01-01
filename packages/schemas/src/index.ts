import contractSchema from "../schemas/v1/core.schema.json" with { type: "json" };
import { SCHEMA_VERSION } from "./version.js";
import { ADAPTER_CONTRACT_VERSION, API_CONTRACT_VERSION } from "./registry.js";

export { SCHEMA_VERSION, EZ_BUDDY_LIFECYCLE_VERSION, EZ_BUDDY_WORKBENCH_VERSION } from "./version.js";
export * from "./registry.js";
export * from "./types.js";
export * from "./ez-buddy/engagement.js";
export * from "./ez-buddy/tool-effects.js";
export * from "./ez-buddy/planner.js";
export * from "./ez-buddy/state-fold.js";
export * from "./ez-buddy/candidate.js";
export * from "./ez-buddy/lead.js";
export * from "./ez-buddy/events.js";
export * from "./ez-buddy/collab.js";
export * from "./ez-buddy/audit-observation.js";
export * from "./ez-buddy/board.js";
export * from "./ez-buddy/reporting.js";
export * from "./ez-buddy/review-observation.js";
export * from "./ez-buddy/physical-stop.js";
export * from "./ez-buddy/retester.js";
export * from "./ez-buddy/evidence-refs.js";
export * from "./ez-buddy/finding-candidate.js";
export * from "./ez-buddy/hypothesis.js";

export const CORE_SCHEMA_ID = contractSchema.$id;
export const coreSchema = contractSchema;
export const contractNames = [
  "ebEngagementPauseRequest", "ebEngagementResumeBusinessRequest", "ebEngagementResumeRequest", "ebEngagementControlReceipt", "ebEngagementResumeQueryResult",
  "plannerAuthorizationQueryRequest", "plannerAuthorizationQueryResult",
  "plannerDecisionContent", "plannerModelEvidence", "plannerCommitRequest", "plannerCommitResult", "plannerStoredCommitResult", "plannerProgressObservation", "plannerProgressRequest", "plannerProgressReceipt", "plannerQueryRequest", "plannerQueryResult",
  "plannerSnapshotPolicy", "plannerBudgetAmounts", "plannerBudgetLimits", "plannerSnapshotScope", "plannerSnapshotPlan", "plannerSnapshotAsset", "plannerSnapshotTestItem", "plannerSnapshotCoverage", "plannerSnapshotAssignment", "plannerSnapshotJob", "plannerSnapshotRun", "plannerSnapshotEffect", "plannerSnapshotAction", "plannerSnapshotProvider", "plannerSnapshotReview", "plannerSnapshotBudget", "plannerSnapshotHistory", "plannerSnapshotLead", "plannerSnapshotCollabMessage", "plannerSnapshotRosterMember", "plannerLeadDisposition", "plannerLeadAssignment", "ebLeadBrief", "plannerSnapshotItem", "plannerCoverageProof", "plannerAdvisoryBrief", "plannerScratchpad", "plannerScratchpadUpdate", "plannerArchivedScratchpadEntry", "plannerScratchpadQueryRequest", "plannerScratchpadQueryResult", "plannerContextForkSource", "plannerAdaptiveBatchShard", "plannerSnapshotHeader", "ebPlannerSnapshotRequest", "ebPlannerSnapshotResult", "plannerDecision", "ebPlannerTickRequest", "plannerTickHoldReason", "ebPlannerTickResult", "plannerJobInput", "ebStateFoldPolicy", "ebStateFoldNodeKind", "ebStateFoldPlanGroup", "ebStateFoldNodeSource", "ebStateFoldPlanRequest", "ebStateFoldPlanResult", "ebStateFoldCommitGroup", "ebStateFoldCommitRequest", "ebStateFoldCommitResult", "ebStateFoldSummaryState", "ebStateFoldSummaryView", "ebStateFoldExpandRequest", "ebStateFoldExpandResult", "ebStateFoldResurrectRequest", "ebStateFoldResurrectResult", "ebStateFoldQueryRequest", "ebStateFoldQueryResult", "ebStateFoldSealRequest", "ebStateFoldSealResult", "ebPlannerCompactModelInput", "ebCandidateSourceRef", "ebFindingClaim", "ebFindingCandidate", "ebFindingCandidateSubmitRequest", "ebFindingCandidateSubmitResult", "ebFindingCandidateQueryRequest", "ebFindingCandidateQueryResult", "ebFindingCandidateDisposeRequest", "ebFindingCandidateDisposeResult", "ebRetesterRequestRequest", "ebRetesterRequestResult", "ebRetesterRequestStatus", "ebRetesterRequestSummary", "ebRetesterQueryRequest", "ebRetesterQueryResult", "ebEvidenceRefRegisterRequest", "ebEvidenceRefRegisterResult", "ebRetesterDispatchRequest", "ebRetesterDispatchResult", "ebCandidateIntakeRequest", "ebCandidateIntakeResult", "ebCandidateState", "ebCandidateGetRequest", "ebCandidateClaimInput", "ebCandidateStageRequest", "ebCandidateResolution", "ebCandidateExpireRequest", "ebCandidateDisposeRequest", "ebCandidateManifestItem", "ebCandidateManifestRequest", "ebCandidateManifestPage", "ebCandidateBarrierRequest", "ebCandidateBarrierResult", "ebSourceRef", "ebBoardScope", "ebBoardItem", "ebBoardAdd", "ebBoardUpdate", "ebBoardMerge", "ebBoardRetire", "ebBoardProposal", "ebBoardSnapshot", "ebBoardCommitInput",
  "ebSealIntent", "ebFinalizationState", "ebFinalizationReopenRequest", "ebFinalizationQueryRequest", "ebFinalizationQueryResult", "ebSourceEntry", "ebSourceTotals", "ebSourceWatermarks", "ebSourceSnapshot", "ebSourceManifest", "ebSourceOpenRequest", "ebSourceOpenResult", "ebSourcePageRequest", "ebSourcePage", "ebSourceFreezeRequest", "ebSourceQueryRequest", "ebFinalReportRevision", "ebResidualDisposition", "ebResidualQueryRequest", "ebResidualQueryResult",
  "ebFinding", "ebFinalReportIr", "ebQaIssue", "ebReportIrCommitRequest", "ebReportWriterCommitRequest", "ebReportArtifactCommitRequest", "ebReportArtifactRecord", "ebReportQaCommitRequest", "ebReportQaRecord", "ebReportPublishRequest", "ebPublicationRecord", "ebReportRevisionQueryRequest", "ebPublishedReportArtifact", "ebReportArtifactQueryRequest", "ebFinalizationPreflightRequest", "ebFinalizationPreflightResult", "ebReportInputsQueryRequest", "ebReportInputs",
  "ebScopePermitInput", "ebScopeAdmission", "ebScopeValidation", "ebToolEffectPermit", "ebToolEffectReceipt", "ebActionEntry", "ebActionBeginRequest", "ebActionIdentity", "ebActionResultRequest", "ebActionUnknownRequest", "ebActionQueryRequest", "ebActionWriteResult", "ebActionQueryResult",
  "ebEngagementArchiveQueryRequest", "ebEngagementArchiveQueryResult",
  "ebScopePolicyProjection",
  "ebArchiveReceipt", "ebEngagementArchiveRequest",
  "ebSystemJobKind", "ebFinalizationPhase", "ebJsonValue", "ebJsonObject", "ebAssetInput", "ebAsset", "ebTestItemInput", "ebTestItem", "ebTransportPolicy", "ebScopeInput", "ebScopeRevision", "ebPlanInput", "ebTestPlanRevision", "ebCoverageCellBinding", "ebAssetPutRequest", "ebAssetPutResult", "ebAssetQueryRequest", "ebAssetQueryResult", "ebTestItemPutRequest", "ebTestItemPutResult", "ebTestItemQueryRequest", "ebTestItemQueryResult", "ebScopeCommitRequest", "ebScopeCommitResult", "ebScopeQueryRequest", "ebScopeQueryResult", "ebPlanCommitRequest", "ebPlanCommitResult", "ebPlanQueryRequest", "ebPlanQueryResult", "ebCoverageProjectRequest", "ebCoverageProjectResult", "ebCoverageQueryRequest", "ebCoverageQueryResult", "ebEngagementActivateRequest",
  "ebEngagementMetadata", "ebEngagementRecord", "ebBootstrapPrincipal", "ebEngagementCreateRequest", "ebEngagementQueryRequest", "ebEngagementSlot", "ebEngagementQueryResult", "ebEngagementListRequest", "ebEngagementListResult",
  "ebApplicationCommand", "ebSystemJobInput", "ebAssignmentStateProjection",
  "ebRuntimeIdentity", "ebPhysicalObservation", "ebPhysicalProof", "ebEffectRequest", "ebEffectClaimRequest", "ebEffectClaimResult", "ebEffectAckRequest", "ebEffectResult", "ebExecutionReconcileRequest", "ebExecutionReconcileResult", "ebCheckpointCommitRequest", "ebCheckpointLatestRequest", "ebCheckpointGetRequest", "ebModelProfile", "ebModelProfileAuthorization", "ebRunReclaimRequest", "ebRunRelayRequest", "ebRunRelayQueryRequest", "ebCandidateConsumerRecoverRequest", "ebProcessingQueryRequest", "ebRecoveryEntry", "ebSpoolProof", "ebRecoveryIngestRequest", "ebRecoveryIngestResult", "ebRecoveryCommitRequest", "ebRecoveryCommitResult",
  "ebReviewAuditSummaryQueryRequest", "ebReviewAuditSummaryPrepareRequest", "ebFrozenAuditSource", "ebAuditSourceItem", "ebAuditSummary", "ebAuditSummaryQuery", "ebAuditSourcePageRequest",
  "ebHypothesisStatus", "ebHypothesisCandidate", "ebHypothesisSyncRequest", "ebHypothesisSyncResult", "ebHypothesisItem", "ebHypothesisClosure", "ebHypothesisQueryRequest", "ebHypothesisQueryResult",
  "ebLeadIntakeRequest", "ebLeadIntakeResult", "ebLeadItem", "ebLeadQueryRequest", "ebLeadQueryResult", "ebLeadDisposeRequest", "ebLeadDisposeResult", "ebReviewObservationEscalateRequest", "ebReviewObservationEscalateResult", "ebLeadRetentionRequest", "ebLeadProtectedEvidenceRef", "ebLeadRetentionResult", "ebDomainEvent", "ebDomainEventPageRequest", "ebDomainEventPageResult",
  "ebCollabBoardMessage", "ebCollabBoardAppendRequest", "ebCollabBoardAppendResult", "ebCollabBoardQueryRequest", "ebCollabBoardQueryResult", "ebRosterMember", "ebRosterUpsertRequest", "ebRosterUpsertResult", "ebRosterQueryRequest", "ebRosterQueryResult",
  "ebAuditObservation", "ebAuditObservationRecordRequest", "ebAuditObservationRecordResult", "ebAuditObservationDisposeRequest", "ebAuditObservationDisposeResult", "ebAuditObservationQueryRequest", "ebAuditObservationQueryResult", "ebAuditObservationBarrierRequest", "ebAuditObservationBarrierResult", "ebAuditObservationCompleteRequest", "ebAuditObservationCompleteResult",
  "ebObservationSource", "ebRecordObservation", "ebDisposeObservation", "ebEvidencePosition", "ebQueryObservations", "ebObservationReceipt", "ebObservationItem", "ebObservationPage",
  "ebAuditSourceReadRequest", "ebAuditSourcePageItem", "ebAuditSourcePage", "ebAuditSourceRead",
  "ebChecklistResult", "ebEvidenceDeclaration", "ebReportHistoryWatermark", "ebReportContent", "ebReportAcceptRequest", "ebReportAcceptResult", "ebReportQueryRequest", "ebReviewFreezeRequest", "ebReviewFreezeResult", "ebReviewQueryRequest", "ebReviewQueryResult", "ebReviewSnapshot", "ebReviewerShardResult", "ebReviewerExecutionBeginRequest", "ebReviewerExecutionResultRequest", "ebReviewerExecutionUnknownRequest", "ebReviewerExecutionCancelRequest", "ebReviewerExecutionQueryRequest", "ebAssignmentDecision", "ebPhysicalStopProof", "ebAssignmentDecisionApplyRequest", "ebAssignmentQueryRequest", "ebAssignmentQueryResult",
  "ebProcessingAuthorizeRequest", "ebProcessingAuthorizeResult", "ebJobInput", "ebJobRef", "ebJobClaimRequest", "ebJobCommitRequest", "ebJobQueryRequest", "ebJobQueryResult", "ebTaskManifest", "ebAssignmentCreateRequest", "ebAssignmentCreateResult", "ebProcessingReadRequest", "ebJobEnqueueRequest",
  "ebAuthorityActivateRequest", "ebAuthorityReadyRequest", "ebAuthorityResult", "ebAuthorityQueryRequest", "ebProviderApproval", "ebProviderBudget", "ebProviderBeginRequest", "ebProviderSettleRequest", "ebProviderUnknownRequest", "ebProviderQueryRequest", "ebManagerRecoveryQueryRequest", "ebAuditQueryRequest", "ebManagerRecoveryCommitRequest", "ebReconciliationReceipt", "ebPrincipal", "ebFence", "ebJobExecution",
  "ebHistoryAppendRequest", "ebHistoryAppendResult", "ebHistoryBarrierRequest", "ebHistoryBarrierResult", "ebContextInstallRequest", "ebContextInstallResult", "ebContextQueryRequest", "ebContextQueryResult", "ebHistorySourceRef", "ebHistorySessionOpenRequest", "ebHistorySessionOpenResult", "ebHistoryBranchCreateRequest", "ebHistoryBranchCreateResult", "ebHistoryFrontierRequest", "ebHistoryFrontierResult", "ebContextPrepareRequest", "ebContextPrepareResult", "ebSummaryManifest", "ebContextSummaryRecordRequest", "ebContextSummaryRecordResult", "ebContextCommitRequest", "ebContextCommitResult", "ebContextOperationGetRequest", "ebContextOperationState", "ebContextAbortRequest", "ebContextRecoveryListRequest", "ebContextRecoveryListResult", "ebHistoryRecallRequest", "ebHistoryRecallResult", "ebHistorySearchRequest", "ebHistorySearchResult", "ebHistorySearchItem", "ebHistoryDispositionRequest", "ebHistoryDispositionResult",
  "scope",
  "scopeRevision",
  "scopeInvalidation",
  "engagement",
  "reportSnapshot",
  "closeDecision",
  "resource",
  "resourceRevision",
  "observation",
  "relation",
  "testHypothesis",
  "attackPath",
  "patchSet",
  "conflict",
  "impactEvent",
  "claim",
  "workItem",
  "evidence",
  "finding",
  "coverageCell",
  "coverageManifest",
  "coverageManifestCommitRequest",
  "negativeObservation",
  "proposal",
  "proposalEnvelope",
  "proposalCandidate",
  "proposalProvenance",
  "promotionL2",
  "review",
  "reviewPackRequest",
  "reviewSubmitRequest",
  "protectiveControl",
  "protectiveControlRevision",
  "controlObservation",
  "accessDecisionObservation",
  "controlApplicabilityEvent",
  "attempt",
  "workRun",
  "workQueryRequest",
  "workTransitionRequest",
  "coverageGateResult",
  "coverageRecordRequest",
  "coverageQueryRequest",
  "coverageSnapshotRequest",
  "actionAuditQueryRequest",
  "scopeRevisionRequest",
  "scopeInvalidateRequest",
  "scopeQueryRequest",
  "reportSnapshotCommitRequest",
  "engagementCloseRequest",
  "engagementReopenRequest",
  "checkpoint",
  "actionIntent",
  "artifactSessionBinding",
  "artifactStoreBegin",
  "artifactIngestFile",
  "artifactStoreAppend",
  "artifactStoreCommit",
  "artifactContentRead",
  "artifactContentList",
  "artifactSessionOutput",
  "historyQueryRequest",
  "artifactSearchRequest",
  "artifactHistoryReadRequest",
  "auditEvent",
  "apiSuccess",
  "apiError",
  "emptyRequest",
  "engagementInitRequest",
  "engagementStatusRequest",
  "engagementIdRequest",
  "adapterHostRequest",
  "adapterConfigRequest",
  "contextRequest",
  "queryRequest",
  "proposalListRequest",
  "admissionRequest",
  "hostStateRequest",
  "workClaimRequest",
  "workRenewRequest",
  "workReclaimRequest",
  "workResumeRequest",
  "checkpointProposeRequest",
  "auditReconcileRequest",
  "errorReportRequest",
  "snapshotExportRequest",
  "resourceRevisionRequest",
  "patchSetRequest",
  "relationRequest",
  "resourceImpactRequest",
  "proposalSubmitRequest",
  "captureObservationRequest",
  "checkpointCommitContent",
  "checkpointProposeContent",
  "checkpointCommitRequest",
  "actionRecommendRequest",
  "actionHostDecisionRequest",
  "actionHostResultRequest",
  "actionReconcileRequest",
  "controlObserveRequest",
  "accessObserveRequest",
  "coverageGateRequest",
  "patchRelationCandidate",
] as const;
export type ContractName = (typeof contractNames)[number];

export const unsupportedCapabilities = [
  "remote_push",
  "full_quality_evaluation",
  "snapshot_import",
  "migration",
  "backup_restore",
  "target_execution",
] as const;
export type UnsupportedCapability = (typeof unsupportedCapabilities)[number];

export const supportedProfile = {
  deployment: "single_host",
  schema_version: SCHEMA_VERSION,
  core_api_version: API_CONTRACT_VERSION,
  adapter_api_version: ADAPTER_CONTRACT_VERSION,
  host: { name: "Pi", version: "unsupported-unpinned", commit: "unsupported-unpinned" },
  unsupported_capabilities: unsupportedCapabilities,
} as const;
