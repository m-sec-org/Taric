import { SCHEMA_VERSION, EZ_BUDDY_LIFECYCLE_VERSION, EZ_BUDDY_WORKBENCH_VERSION } from "./version.js";

/**
 * Phase 1 合同注册表（tasks 1.3）。
 *
 * 每个受支持操作都声明 request/response/error/unsupported 四类契约，Core、CLI、MCP
 * 与 adapter 都从这一份注册表派生，避免各处维护不同的支持名单。注册表只描述本期
 * 单机首发实际交付的操作；延期能力必须显式登记为 unsupported 并给出 follow-up。
 */

export const API_CONTRACT_VERSION = "1.5.0" as const;
export const ADAPTER_CONTRACT_VERSION = "1.1" as const;

export type OperationRole = "model" | "host" | "reviewer" | "writer" | "operator";
export type ContractRef = string;
/**
 * 稳定操作名：`domain.verb` 形式（`action.host-decision`）或单词形式（例如 `query`）。
 * 单词名同样是受支持的公开操作名，不能被点分约束误判为非法；复合词允许连字符。
 */
export const OPERATION_NAME_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

export function isValidOperationName(operation: string): boolean {
  return OPERATION_NAME_PATTERN.test(operation);
}

/** 稳定的 API 错误码；CLI/MCP/Pi 必须原样保留，不得改写为通用失败。 */
export const apiErrorCodes = [
  "invalid_input",
  "active_engagement_exists",
  "engagement_not_quiescent",
  "unapproved_build",
  "invalid_receipt",
  "validation_error",
  "authorization_error",
  "stale_version",
  "conflict",
  "unsupported_capability",
  "unsupported_schema_version",
  "unavailable_host",
  "internal_error",
  "idempotency_conflict",
  "invalid_cursor",
  "minimum_budget_required",
  "scope_violation",
  "candidate_watermark_conflict",
  "candidate_intake_gap",
  "candidate_incomplete",
  "board_cas_conflict",
  "source_acl_denied",
  "stale_board_item",
  "duplicate_board_item",
  "missing_supersession",
  "board_budget_exceeded",
  "job_not_found",
  "operation_unknown",
  "physical_stop_unknown",
  "physical_state_unresolved",
  "finalization_intent_required",
  "archive_pending",
  "source_incomplete",
  "source_snapshot_changed",
  "source_cursor_loop",
  "residual_incomplete",
  "coverage_incomplete",
  "artifact_integrity_failed",
  "qa_not_independent",
  "qa_required",
  "report_not_published",
  "history_ingest_gap",
  "invalid_compaction_boundary",
] as const;
export type ApiErrorCode = (typeof apiErrorCodes)[number];

export interface OperationContract {
  /** 稳定的点分操作名，例如 `proposal.submit`。 */
  operation: string;
  /** 允许调用该操作的角色；空数组表示任何已验证 principal 都不可调用。 */
  roles: OperationRole[];
  request: ContractRef;
  response: ContractRef;
  /** 该操作可能返回的错误码子集。 */
  errors: ApiErrorCode[];
  /** 该操作是否接受幂等键；接受时重试必须返回原始结果。 */
  idempotent: boolean;
  /** 该操作是否改变权威状态。 */
  mutates_authority: boolean;
  /** 需要 Engagement 归属校验。 */
  engagement_scoped: boolean;
  capability?: string;
  /** 扩展操作绑定其实际工作台合同版本。 */
  extension_contract_version?: typeof EZ_BUDDY_WORKBENCH_VERSION;
}

export interface UnsupportedContract {
  capability: string;
  /** 承接该能力的 follow-up change 名称。 */
  follow_up: string;
  reason: string;
}

const COMMON_READ_ERRORS: ApiErrorCode[] = ["validation_error", "authorization_error", "invalid_cursor", "minimum_budget_required", "internal_error"];
const COMMON_WRITE_ERRORS: ApiErrorCode[] = [
  "validation_error",
  "authorization_error",
  "stale_version",
  "conflict",
  "unsupported_schema_version",
  "internal_error",
  "idempotency_conflict",
];

/** 本期受支持的 Phase 1 操作目录。顺序即文档中的稳定顺序。 */
const builtinOperationContracts: OperationContract[] = [
  { operation: "eb.engagement.pause", roles: ["operator"], request: "ebEngagementPauseRequest", response: "ebEngagementControlReceipt", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.engagement.resume", roles: ["operator"], request: "ebEngagementResumeRequest", response: "ebEngagementControlReceipt", errors: [...COMMON_WRITE_ERRORS, "invalid_receipt", "engagement_not_quiescent"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.engagement.resume-query", roles: ["operator"], request: "ebEngagementResumeBusinessRequest", response: "ebEngagementResumeQueryResult", errors: [...COMMON_READ_ERRORS, "idempotency_conflict"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "operator" },
  { operation: "eb.engagement.archive-query", roles: ["operator"], request: "ebEngagementArchiveQueryRequest", response: "ebEngagementArchiveQueryResult", errors: [...COMMON_READ_ERRORS, "idempotency_conflict"], idempotent: false, mutates_authority: false, engagement_scoped: false, capability: "operator" },
  { operation: "eb.engagement.archive", roles: ["operator"], request: "ebEngagementArchiveRequest", response: "ebEngagementRecord", errors: [...COMMON_WRITE_ERRORS, "invalid_receipt", "engagement_not_quiescent"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.asset.put", roles: ["operator"], request: "ebAssetPutRequest", response: "ebAssetPutResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.asset.query", roles: ["operator", "host"], request: "ebAssetQueryRequest", response: "ebAssetQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.test-item.put", roles: ["operator"], request: "ebTestItemPutRequest", response: "ebTestItemPutResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.test-item.query", roles: ["operator", "host"], request: "ebTestItemQueryRequest", response: "ebTestItemQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.scope.commit", roles: ["operator"], request: "ebScopeCommitRequest", response: "ebScopeCommitResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.scope.validate", roles: ["host"], request: "ebScopePermitInput", response: "ebScopeValidation", errors: [...COMMON_READ_ERRORS, "stale_version", "scope_violation", "conflict"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "work" },
  { operation: "eb.action.begin", roles: ["host"], request: "ebActionBeginRequest", response: "ebActionWriteResult", errors: [...COMMON_WRITE_ERRORS, "scope_violation"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "work" },
  { operation: "eb.action.reject", roles: ["host"], request: "ebActionIdentity", response: "ebActionWriteResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "work" },
  { operation: "eb.action.result", roles: ["host"], request: "ebActionResultRequest", response: "ebActionWriteResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "work" },
  { operation: "eb.action.unknown", roles: ["host"], request: "ebActionUnknownRequest", response: "ebActionWriteResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "work" },
  { operation: "eb.action.query", roles: ["host"], request: "ebActionQueryRequest", response: "ebActionQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "work" },
  { operation: "eb.scope.query", roles: ["operator", "host"], request: "ebScopeQueryRequest", response: "ebScopeQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.plan.commit", roles: ["operator"], request: "ebPlanCommitRequest", response: "ebPlanCommitResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.plan.query", roles: ["operator", "host"], request: "ebPlanQueryRequest", response: "ebPlanQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.coverage.project", roles: ["operator"], request: "ebCoverageProjectRequest", response: "ebCoverageProjectResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.coverage.query", roles: ["operator", "host"], request: "ebCoverageQueryRequest", response: "ebCoverageQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.engagement.activate", roles: ["operator"], request: "ebEngagementActivateRequest", response: "ebEngagementRecord", errors: [...COMMON_WRITE_ERRORS, "active_engagement_exists"], idempotent: true, mutates_authority: true, engagement_scoped: false, capability: "operator" },
  { operation: "eb.engagement.create", roles: ["operator"], request: "ebEngagementCreateRequest", response: "ebEngagementRecord", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: false, capability: "operator" },
  { operation: "eb.engagement.query", roles: ["operator", "host"], request: "ebEngagementQueryRequest", response: "ebEngagementQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: false, capability: "read" },
  { operation: "eb.engagement.list", roles: ["operator"], request: "ebEngagementListRequest", response: "ebEngagementListResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: false, capability: "read" },
  { operation: "eb.effect.request", roles: ["host"], request: "ebEffectRequest", response: "ebEffectResult", errors: [...COMMON_WRITE_ERRORS, "invalid_receipt"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.effect.claim", roles: ["host"], request: "ebEffectClaimRequest", response: "ebEffectClaimResult", errors: [...COMMON_WRITE_ERRORS, "invalid_receipt"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.effect.ack", roles: ["host"], request: "ebEffectAckRequest", response: "ebEffectResult", errors: [...COMMON_WRITE_ERRORS, "invalid_receipt"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.execution.reconcile", roles: ["host"], request: "ebExecutionReconcileRequest", response: "ebExecutionReconcileResult", errors: [...COMMON_WRITE_ERRORS, "invalid_receipt"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.checkpoint.commit", roles: ["host"], request: "ebCheckpointCommitRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.checkpoint.latest", roles: ["host", "operator"], request: "ebCheckpointLatestRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.checkpoint.get", roles: ["host"], request: "ebCheckpointGetRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.run.reclaim", roles: ["host"], request: "ebRunReclaimRequest", response: "apiSuccess", errors: [...COMMON_WRITE_ERRORS, "physical_stop_unknown"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.run.relay", roles: ["host"], request: "ebRunRelayRequest", response: "apiSuccess", errors: [...COMMON_WRITE_ERRORS, "physical_stop_unknown"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.run.relay.query", roles: ["host", "operator"], request: "ebRunRelayQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.candidate.consumer.recover", roles: ["host"], request: "ebCandidateConsumerRecoverRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.processing.query", roles: ["host", "operator"], request: "ebProcessingQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.recovery.ingest", roles: ["host"], request: "ebRecoveryIngestRequest", response: "ebRecoveryIngestResult", errors: [...COMMON_WRITE_ERRORS, "invalid_receipt"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.recovery.commit", roles: ["host"], request: "ebRecoveryCommitRequest", response: "ebRecoveryCommitResult", errors: [...COMMON_WRITE_ERRORS, "invalid_receipt"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.planner.snapshot", roles: ["host"], request: "ebPlannerSnapshotRequest", response: "ebPlannerSnapshotResult", errors: [...COMMON_WRITE_ERRORS, "invalid_cursor"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.planner.commit", roles: ["host"], request: "plannerCommitRequest", response: "plannerStoredCommitResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.planner.authorization.query", roles: ["operator"], request: "plannerAuthorizationQueryRequest", response: "plannerAuthorizationQueryResult", errors: ["validation_error", "authorization_error", "internal_error"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "operator" },
  { operation: "eb.planner.query", roles: ["host"], request: "plannerQueryRequest", response: "plannerQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.planner.scratchpad.query", roles: ["host"], request: "plannerScratchpadQueryRequest", response: "plannerScratchpadQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.planner.progress", roles: ["host"], request: "plannerProgressRequest", response: "plannerProgressReceipt", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.planner.tick", roles: ["host"], request: "ebPlannerTickRequest", response: "ebPlannerTickResult", errors: [...COMMON_WRITE_ERRORS, "invalid_input", "stale_version"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.state.fold.plan", roles: ["host"], request: "ebStateFoldPlanRequest", response: "ebStateFoldPlanResult", errors: [...COMMON_READ_ERRORS, "conflict"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.state.fold.commit", roles: ["host"], request: "ebStateFoldCommitRequest", response: "ebStateFoldCommitResult", errors: [...COMMON_WRITE_ERRORS, "stale_version"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.state.fold.expand", roles: ["host"], request: "ebStateFoldExpandRequest", response: "ebStateFoldExpandResult", errors: [...COMMON_READ_ERRORS, "conflict"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.state.fold.resurrect", roles: ["host"], request: "ebStateFoldResurrectRequest", response: "ebStateFoldResurrectResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.state.fold.query", roles: ["host"], request: "ebStateFoldQueryRequest", response: "ebStateFoldQueryResult", errors: [...COMMON_READ_ERRORS, "conflict"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.state.fold.seal", roles: ["host"], request: "ebStateFoldSealRequest", response: "ebStateFoldSealResult", errors: [...COMMON_WRITE_ERRORS, "stale_version"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.retester.request", roles: ["host"], request: "ebRetesterRequestRequest", response: "ebRetesterRequestResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.retester.query", roles: ["host", "operator"], request: "ebRetesterQueryRequest", response: "ebRetesterQueryResult", errors: [...COMMON_READ_ERRORS], idempotent: true, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.evidence.ref.register", roles: ["host"], request: "ebEvidenceRefRegisterRequest", response: "ebEvidenceRefRegisterResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.retester.dispatch", roles: ["host"], request: "ebRetesterDispatchRequest", response: "ebRetesterDispatchResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.finding-candidate.submit", roles: ["host"], request: "ebFindingCandidateSubmitRequest", response: "ebFindingCandidateSubmitResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.finding-candidate.query", roles: ["host", "operator"], request: "ebFindingCandidateQueryRequest", response: "ebFindingCandidateQueryResult", errors: [...COMMON_READ_ERRORS], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.finding-candidate.dispose", roles: ["host", "operator"], request: "ebFindingCandidateDisposeRequest", response: "ebFindingCandidateDisposeResult", errors: [...COMMON_WRITE_ERRORS, "candidate_incomplete"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.candidate.intake", roles: ["host"], request: "ebCandidateIntakeRequest", response: "ebCandidateIntakeResult", errors: [...COMMON_WRITE_ERRORS, "candidate_watermark_conflict"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.candidate.manifest", roles: ["host"], request: "ebCandidateManifestRequest", response: "ebCandidateManifestPage", errors: [...COMMON_READ_ERRORS, "candidate_watermark_conflict", "candidate_intake_gap"], idempotent: true, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.candidate.barrier", roles: ["host", "operator"], request: "ebCandidateBarrierRequest", response: "ebCandidateBarrierResult", errors: [...COMMON_READ_ERRORS, "candidate_watermark_conflict", "candidate_intake_gap"], idempotent: true, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.candidate.get", roles: ["host"], request: "ebCandidateGetRequest", response: "ebCandidateState", errors: [...COMMON_READ_ERRORS], idempotent: true, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.candidate.claim", roles: ["host"], request: "ebCandidateClaimInput", response: "ebCandidateState", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.candidate.stage", roles: ["host"], request: "ebCandidateStageRequest", response: "ebCandidateState", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.candidate.resolve", roles: ["host"], request: "ebCandidateResolution", response: "ebCandidateState", errors: [...COMMON_WRITE_ERRORS, "candidate_incomplete"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.candidate.expire", roles: ["host"], request: "ebCandidateExpireRequest", response: "ebCandidateState", errors: [...COMMON_WRITE_ERRORS, "candidate_incomplete"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.candidate.dispose", roles: ["operator"], request: "ebCandidateDisposeRequest", response: "ebCandidateState", errors: [...COMMON_WRITE_ERRORS, "candidate_incomplete"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.board.open", roles: ["host"], request: "ebBoardScope", response: "ebBoardSnapshot", errors: [...COMMON_WRITE_ERRORS, "board_cas_conflict"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.board.get", roles: ["host"], request: "ebBoardScope", response: "ebBoardSnapshot", errors: [...COMMON_READ_ERRORS, "board_cas_conflict"], idempotent: true, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.board.patch", roles: ["host"], request: "ebBoardCommitInput", response: "ebBoardSnapshot", errors: [...COMMON_WRITE_ERRORS, "board_cas_conflict", "source_acl_denied", "stale_board_item", "duplicate_board_item", "missing_supersession", "board_budget_exceeded", "job_not_found"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.finalization.seal", roles: ["host"], request: "ebSealIntent", response: "ebFinalizationState", errors: [...COMMON_WRITE_ERRORS, "candidate_watermark_conflict", "candidate_intake_gap", "candidate_incomplete", "physical_stop_unknown", "finalization_intent_required", "source_incomplete", "source_snapshot_changed", "source_cursor_loop", "residual_incomplete", "coverage_incomplete"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.finalization.reopen", roles: ["operator"], request: "ebFinalizationReopenRequest", response: "ebFinalizationState", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.finalization.preflight", roles: ["host"], request: "ebFinalizationPreflightRequest", response: "ebFinalizationPreflightResult", errors: [...COMMON_READ_ERRORS, "stale_version"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.finalization.query", roles: ["host", "operator"], request: "ebFinalizationQueryRequest", response: "ebFinalizationQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.source.open", roles: ["host"], request: "ebSourceOpenRequest", response: "ebSourceOpenResult", errors: [...COMMON_READ_ERRORS, "source_incomplete", "source_snapshot_changed"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.source.page", roles: ["host"], request: "ebSourcePageRequest", response: "ebSourcePage", errors: [...COMMON_READ_ERRORS, "source_incomplete", "source_snapshot_changed", "source_cursor_loop"], idempotent: true, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.source.freeze", roles: ["host"], request: "ebSourceFreezeRequest", response: "ebSourceManifest", errors: [...COMMON_READ_ERRORS, "source_incomplete", "source_snapshot_changed"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.source.query", roles: ["host", "operator"], request: "ebSourceQueryRequest", response: "ebSourceManifest", errors: [...COMMON_READ_ERRORS, "source_incomplete", "source_snapshot_changed"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.residual.disposition", roles: ["operator"], request: "ebResidualDisposition", response: "ebResidualQueryResult", errors: [...COMMON_WRITE_ERRORS, "physical_stop_unknown", "residual_incomplete"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.residual.query", roles: ["host", "operator"], request: "ebResidualQueryRequest", response: "ebResidualQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.report.writer.commit", roles: ["host"], request: "ebReportWriterCommitRequest", response: "ebFinalReportRevision", errors: [...COMMON_WRITE_ERRORS, "invalid_input", "artifact_integrity_failed", "qa_not_independent"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.report.qa.commit", roles: ["host"], request: "ebReportQaCommitRequest", response: "ebReportQaRecord", errors: [...COMMON_WRITE_ERRORS, "invalid_input", "artifact_integrity_failed", "qa_not_independent"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.report.publish", roles: ["operator"], request: "ebReportPublishRequest", response: "ebPublicationRecord", errors: [...COMMON_WRITE_ERRORS, "invalid_input", "artifact_integrity_failed", "qa_required"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.report.revision.query", roles: ["host", "operator"], request: "ebReportRevisionQueryRequest", response: "ebFinalReportRevision", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.report.inputs.query", roles: ["host"], request: "ebReportInputsQueryRequest", response: "ebReportInputs", errors: [...COMMON_READ_ERRORS, "stale_version", "source_snapshot_changed", "artifact_integrity_failed"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.report.artifact.query", roles: ["host", "operator"], request: "ebReportArtifactQueryRequest", response: "ebPublishedReportArtifact", errors: [...COMMON_READ_ERRORS, "report_not_published", "artifact_integrity_failed"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.processing.authorize", roles: ["operator"], request: "ebProcessingAuthorizeRequest", response: "ebProcessingAuthorizeResult", errors: [...COMMON_WRITE_ERRORS, "invalid_input", "qa_not_independent"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.processing.read", roles: ["host"], request: "ebProcessingReadRequest", response: "apiSuccess", errors: [...COMMON_WRITE_ERRORS, "invalid_input", "unavailable_host"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.report.accept", roles: ["host"], request: "ebReportAcceptRequest", response: "ebReportAcceptResult", errors: [...COMMON_WRITE_ERRORS, "invalid_input"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.report.query", roles: ["host"], request: "ebReportQueryRequest", response: "ebReportAcceptResult", errors: [...COMMON_WRITE_ERRORS, "invalid_input"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.review.audit-summary.prepare", roles: ["operator"], request: "ebReviewAuditSummaryPrepareRequest", response: "ebAuditSummary", errors: [...COMMON_WRITE_ERRORS, "archive_pending", "source_incomplete", "source_snapshot_changed", "source_acl_denied"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.review.audit-summary.query", roles: ["operator"], request: "ebReviewAuditSummaryQueryRequest", response: "ebAuditSummaryQuery", errors: [...COMMON_READ_ERRORS, "archive_pending", "source_incomplete", "source_snapshot_changed", "source_acl_denied"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "operator" },
  { operation: "eb.review.audit-source.page", roles: ["operator"], request: "ebAuditSourcePageRequest", response: "ebAuditSourcePage", errors: [...COMMON_READ_ERRORS, "archive_pending", "source_incomplete", "source_snapshot_changed", "source_acl_denied"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "operator" },
  { operation: "eb.review.audit-source.read", roles: ["operator"], request: "ebAuditSourceReadRequest", response: "ebAuditSourceRead", errors: [...COMMON_READ_ERRORS, "archive_pending", "source_incomplete", "source_snapshot_changed", "source_acl_denied"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "operator" },
  { operation: "eb.review.observation.record", roles: ["operator"], request: "ebRecordObservation", response: "ebObservationReceipt", errors: [...COMMON_WRITE_ERRORS, "archive_pending", "source_incomplete", "source_snapshot_changed", "source_acl_denied"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.review.observation.dispose", roles: ["operator"], request: "ebDisposeObservation", response: "ebObservationReceipt", errors: [...COMMON_WRITE_ERRORS, "archive_pending", "source_incomplete", "source_snapshot_changed", "source_acl_denied"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.review.observation.query", roles: ["operator"], request: "ebQueryObservations", response: "ebObservationPage", errors: [...COMMON_READ_ERRORS, "unapproved_build", "archive_pending", "source_incomplete", "source_snapshot_changed", "source_acl_denied"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "operator" },
  { operation: "eb.lead.intake", roles: ["host"], request: "ebLeadIntakeRequest", response: "ebLeadIntakeResult", errors: [...COMMON_WRITE_ERRORS, "candidate_watermark_conflict"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.lead.query", roles: ["host", "operator"], request: "ebLeadQueryRequest", response: "ebLeadQueryResult", errors: [...COMMON_READ_ERRORS, "unapproved_build"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.lead.dispose", roles: ["operator"], request: "ebLeadDisposeRequest", response: "ebLeadDisposeResult", errors: [...COMMON_WRITE_ERRORS, "candidate_incomplete"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.hypothesis.sync", roles: ["host"], request: "ebHypothesisSyncRequest", response: "ebHypothesisSyncResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.hypothesis.query", roles: ["host", "operator"], request: "ebHypothesisQueryRequest", response: "ebHypothesisQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.lead.retention", roles: ["host", "operator"], request: "ebLeadRetentionRequest", response: "ebLeadRetentionResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.domain-event.page", roles: ["host", "operator"], request: "ebDomainEventPageRequest", response: "ebDomainEventPageResult", errors: [...COMMON_READ_ERRORS, "unapproved_build"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.collab.board.append", roles: ["host", "operator"], request: "ebCollabBoardAppendRequest", response: "ebCollabBoardAppendResult", errors: [...COMMON_WRITE_ERRORS, "unapproved_build"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "propose" },
  { operation: "eb.collab.board.query", roles: ["host", "operator"], request: "ebCollabBoardQueryRequest", response: "ebCollabBoardQueryResult", errors: [...COMMON_READ_ERRORS, "unapproved_build"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.audit.observation.record", roles: ["host"], request: "ebAuditObservationRecordRequest", response: "ebAuditObservationRecordResult", errors: [...COMMON_WRITE_ERRORS, "unapproved_build"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.audit.observation.dispose", roles: ["operator"], request: "ebAuditObservationDisposeRequest", response: "ebAuditObservationDisposeResult", errors: [...COMMON_WRITE_ERRORS, "unapproved_build"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.audit.observation.query", roles: ["host", "operator"], request: "ebAuditObservationQueryRequest", response: "ebAuditObservationQueryResult", errors: [...COMMON_READ_ERRORS, "unapproved_build"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.audit.observation.barrier", roles: ["host", "operator"], request: "ebAuditObservationBarrierRequest", response: "ebAuditObservationBarrierResult", errors: [...COMMON_READ_ERRORS, "unapproved_build"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.audit.observation.complete", roles: ["host"], request: "ebAuditObservationCompleteRequest", response: "ebAuditObservationCompleteResult", errors: [...COMMON_WRITE_ERRORS, "job_not_found", "unapproved_build"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "propose" },
  { operation: "eb.roster.upsert", roles: ["host", "operator"], request: "ebRosterUpsertRequest", response: "ebRosterUpsertResult", errors: [...COMMON_WRITE_ERRORS, "unapproved_build"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "propose" },
  { operation: "eb.roster.query", roles: ["host", "operator"], request: "ebRosterQueryRequest", response: "ebRosterQueryResult", errors: [...COMMON_READ_ERRORS, "unapproved_build"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.review.observation.escalate", roles: ["operator"], request: "ebReviewObservationEscalateRequest", response: "ebReviewObservationEscalateResult", errors: [...COMMON_WRITE_ERRORS, "archive_pending", "source_incomplete", "source_snapshot_changed", "source_acl_denied"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "eb.review.freeze", roles: ["host"], request: "ebReviewFreezeRequest", response: "ebReviewFreezeResult", errors: [...COMMON_WRITE_ERRORS, "invalid_input"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.review.query", roles: ["host"], request: "ebReviewQueryRequest", response: "ebReviewQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.review.execution.begin", roles: ["host"], request: "ebReviewerExecutionBeginRequest", response: "apiSuccess", errors: [...COMMON_WRITE_ERRORS, "operation_unknown", "invalid_input"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.review.execution.result", roles: ["host"], request: "ebReviewerExecutionResultRequest", response: "apiSuccess", errors: [...COMMON_WRITE_ERRORS, "operation_unknown", "invalid_input"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.review.execution.unknown", roles: ["host"], request: "ebReviewerExecutionUnknownRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.review.execution.cancel", roles: ["host"], request: "ebReviewerExecutionCancelRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.review.execution.query", roles: ["host"], request: "ebReviewerExecutionQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.assignment.query", roles: ["host"], request: "ebAssignmentQueryRequest", response: "ebAssignmentQueryResult", errors: [...COMMON_WRITE_ERRORS, "invalid_input"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.assignment.decision.apply", roles: ["host"], request: "ebAssignmentDecisionApplyRequest", response: "apiSuccess", errors: [...COMMON_WRITE_ERRORS, "physical_stop_unknown", "invalid_input"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.assignment.create", roles: ["host"], request: "ebAssignmentCreateRequest", response: "ebAssignmentCreateResult", errors: [...COMMON_WRITE_ERRORS, "invalid_input"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.job.enqueue", roles: ["host"], request: "ebJobEnqueueRequest", response: "ebJobRef", errors: [...COMMON_WRITE_ERRORS, "invalid_input"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.job.claim", roles: ["host"], request: "ebJobClaimRequest", response: "ebJobExecution", errors: [...COMMON_WRITE_ERRORS, "invalid_input"], idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.job.commit", roles: ["host"], request: "ebJobCommitRequest", response: "apiSuccess", errors: [...COMMON_WRITE_ERRORS, "invalid_input"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.job.query", roles: ["host"], request: "ebJobQueryRequest", response: "ebJobQueryResult", errors: [...COMMON_WRITE_ERRORS, "invalid_input"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.provider.begin", roles: ["host"], request: "ebProviderBeginRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "provider_request" },
  { operation: "eb.provider.settle", roles: ["host"], request: "ebProviderSettleRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "provider_settle" },
  { operation: "eb.provider.unknown", roles: ["host"], request: "ebProviderUnknownRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "provider_settle" },
  { operation: "eb.provider.query", roles: ["host"], request: "ebProviderQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "provider_read" },
  { operation: "eb.authority.query", roles: ["host", "operator"], request: "ebAuthorityQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.manager.recovery.query", roles: ["host"], request: "ebManagerRecoveryQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.audit.query", roles: ["host", "operator"], request: "ebAuditQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "read" },
  { operation: "eb.manager.recovery.commit", roles: ["host"], request: "ebManagerRecoveryCommitRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "work" },
  { operation: "eb.authority.activate", roles: ["host"], request: "ebAuthorityActivateRequest", response: "ebAuthorityResult", errors: [...COMMON_WRITE_ERRORS, "unapproved_build"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.authority.ready", roles: ["host"], request: "ebAuthorityReadyRequest", response: "ebAuthorityResult", errors: [...COMMON_WRITE_ERRORS, "unapproved_build", "invalid_receipt"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.history.append", roles: ["host"], request: "ebHistoryAppendRequest", response: "ebHistoryAppendResult", errors: [...COMMON_WRITE_ERRORS], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.history.barrier", roles: ["host"], request: "ebHistoryBarrierRequest", response: "ebHistoryBarrierResult", errors: [...COMMON_READ_ERRORS, "conflict"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.context.install", roles: ["host"], request: "ebContextInstallRequest", response: "ebContextInstallResult", errors: [...COMMON_WRITE_ERRORS], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.history.session.open", roles: ["host"], request: "ebHistorySessionOpenRequest", response: "ebHistorySessionOpenResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.history.branch.create", roles: ["host"], request: "ebHistoryBranchCreateRequest", response: "ebHistoryBranchCreateResult", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.history.frontier", roles: ["host"], request: "ebHistoryFrontierRequest", response: "ebHistoryFrontierResult", errors: [...COMMON_READ_ERRORS, "history_ingest_gap"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.context.prepare", roles: ["host"], request: "ebContextPrepareRequest", response: "ebContextPrepareResult", errors: [...COMMON_WRITE_ERRORS, "history_ingest_gap", "invalid_compaction_boundary"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.context.summary.record", roles: ["host"], request: "ebContextSummaryRecordRequest", response: "ebContextSummaryRecordResult", errors: [...COMMON_WRITE_ERRORS, "invalid_compaction_boundary"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.context.commit", roles: ["host"], request: "ebContextCommitRequest", response: "ebContextCommitResult", errors: [...COMMON_WRITE_ERRORS, "history_ingest_gap"], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.context.operation.get", roles: ["host"], request: "ebContextOperationGetRequest", response: "ebContextOperationState", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.context.abort", roles: ["host"], request: "ebContextAbortRequest", response: "ebContextOperationState", errors: [...COMMON_WRITE_ERRORS], idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.context.recovery.list", roles: ["host"], request: "ebContextRecoveryListRequest", response: "ebContextRecoveryListResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.context.query", roles: ["host"], request: "ebContextQueryRequest", response: "ebContextQueryResult", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.history.recall", roles: ["host"], request: "ebHistoryRecallRequest", response: "ebHistoryRecallResult", errors: [...COMMON_READ_ERRORS, "unavailable_host", "conflict"], idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "eb.history.search", roles: ["host"], request: "ebHistorySearchRequest", response: "ebHistorySearchResult", errors: [...COMMON_READ_ERRORS, "unavailable_host"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "eb.history.disposition", roles: ["operator"], request: "ebHistoryDispositionRequest", response: "ebHistoryDispositionResult", errors: [...COMMON_WRITE_ERRORS, "unavailable_host"], idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "operator" },
  { operation: "engagement.init", roles: ["operator"], request: "engagementInitRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: false },
  { operation: "engagement.status", roles: ["model", "host", "operator"], request: "engagementStatusRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "engagement.close", roles: ["operator"], request: "engagementCloseRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "engagement.reopen", roles: ["operator"], request: "engagementReopenRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "scope.revise", roles: ["operator"], request: "scopeRevisionRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "scope.invalidate", roles: ["operator"], request: "scopeInvalidateRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "scope.query", roles: ["host", "operator"], request: "scopeQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "report.snapshot.commit", roles: ["host", "operator"], request: "reportSnapshotCommitRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "capability.status", roles: ["model", "host", "reviewer", "operator"], request: "emptyRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: false },
  { operation: "adapter.status", roles: ["host", "operator"], request: "emptyRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: false },
  { operation: "adapter.install", roles: ["operator"], request: "adapterHostRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: false, engagement_scoped: false },
  { operation: "adapter.remove", roles: ["operator"], request: "adapterHostRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: false, engagement_scoped: false },
  { operation: "adapter.config", roles: ["operator"], request: "adapterConfigRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: false, engagement_scoped: false },
  { operation: "context.build", roles: ["model", "host", "operator"], request: "contextRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "context.query", roles: ["model", "host", "operator"], request: "contextRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "query", roles: ["model", "host", "operator"], request: "queryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "resource.query", roles: ["model", "host", "operator"], request: "queryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "evidence.query", roles: ["model", "host", "operator"], request: "queryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "proposal.submit", roles: ["model", "host", "operator"], request: "proposalSubmitRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "proposal.list", roles: ["model", "host", "operator"], request: "proposalListRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "capture.observation", roles: ["host", "operator"], request: "captureObservationRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "review.pack", roles: ["host", "operator"], request: "reviewPackRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "review.submit", roles: ["reviewer"], request: "reviewSubmitRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "admission.evaluate", roles: ["host", "writer", "operator"], request: "admissionRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "admission.commit", roles: ["host", "writer", "operator"], request: "admissionRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "admission.promote_l2", roles: ["writer", "operator"], request: "promotionL2", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true, capability: "writer" },
  { operation: "control.observe", roles: ["host", "operator"], request: "controlObserveRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "access.observe", roles: ["host", "operator"], request: "accessObserveRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "control.list", roles: ["model", "host", "operator"], request: "engagementIdRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "host.state", roles: ["host", "operator"], request: "hostStateRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "work.claim", roles: ["host"], request: "workClaimRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "work.renew", roles: ["host"], request: "workRenewRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "work.reclaim", roles: ["host"], request: "workReclaimRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "work.transition", roles: ["host"], request: "workTransitionRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "work.resume", roles: ["host"], request: "workResumeRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "work.query", roles: ["model", "host", "operator"], request: "workQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "coverage.gate", roles: ["host", "operator"], request: "coverageGateRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "coverage.manifest.commit", roles: ["operator"], request: "coverageManifestCommitRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "coverage.record", roles: ["host", "operator"], request: "coverageRecordRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "coverage.query", roles: ["model", "host", "operator"], request: "coverageQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "coverage.snapshot", roles: ["host", "operator"], request: "coverageSnapshotRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "checkpoint.propose", roles: ["model", "host", "operator"], request: "checkpointProposeRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "checkpoint.commit", roles: ["host"], request: "checkpointCommitRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "action.recommend", roles: ["model", "host", "operator"], request: "actionRecommendRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "action.host-decision", roles: ["host"], request: "actionHostDecisionRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "action.host-result", roles: ["host"], request: "actionHostResultRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "action.reconcile", roles: ["host"], request: "actionReconcileRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "action.audit.query", roles: ["host", "operator"], request: "actionAuditQueryRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "artifact.session.bind", roles: ["host", "operator"], request: "artifactSessionBinding", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "artifact.store.begin", roles: ["host", "operator"], request: "artifactStoreBegin", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "artifact.ingest_file", roles: ["host", "operator"], request: "artifactIngestFile", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "artifact.store.append", roles: ["host", "operator"], request: "artifactStoreAppend", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "artifact.store.commit", roles: ["host", "operator"], request: "artifactStoreCommit", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: true, mutates_authority: true, engagement_scoped: true },
  { operation: "artifact.metadata", roles: ["host", "operator"], request: "artifactContentRead", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "artifact.content.read", roles: ["host", "operator"], request: "artifactContentRead", response: "apiSuccess", errors: [...COMMON_READ_ERRORS, "unavailable_host"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "content_read" },
  { operation: "artifact.content.list", roles: ["host", "operator"], request: "artifactContentList", response: "apiSuccess", errors: [...COMMON_READ_ERRORS, "unavailable_host"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "artifact.session.output", roles: ["host", "operator"], request: "artifactSessionOutput", response: "apiSuccess", errors: [...COMMON_READ_ERRORS, "unavailable_host"], idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "history.query", roles: ["model"], request: "historyQueryRequest", response: "apiSuccess", errors: [...COMMON_READ_ERRORS, "unavailable_host"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "history_read" },
  { operation: "artifact.search", roles: ["model"], request: "artifactSearchRequest", response: "apiSuccess", errors: [...COMMON_READ_ERRORS, "unavailable_host"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "history_read" },
  { operation: "artifact.history.read", roles: ["model"], request: "artifactHistoryReadRequest", response: "apiSuccess", errors: [...COMMON_READ_ERRORS, "unavailable_host"], idempotent: false, mutates_authority: false, engagement_scoped: true, capability: "history_read" },
  { operation: "audit.verify", roles: ["operator"], request: "emptyRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: false },
  { operation: "audit.doctor", roles: ["operator"], request: "emptyRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: false },
  { operation: "audit.reconcile", roles: ["operator"], request: "auditReconcileRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: false },
  { operation: "error.report", roles: ["host"], request: "errorReportRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "snapshot.export", roles: ["operator"], request: "snapshotExportRequest", response: "apiSuccess", errors: COMMON_READ_ERRORS, idempotent: false, mutates_authority: false, engagement_scoped: true },
  { operation: "resource.revise", roles: ["host", "writer", "operator"], request: "resourceRevisionRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "resource.patch", roles: ["host", "writer", "operator"], request: "patchSetRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "resource.relation", roles: ["host", "writer", "operator"], request: "relationRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
  { operation: "resource.impact", roles: ["host", "writer", "operator"], request: "resourceImpactRequest", response: "apiSuccess", errors: COMMON_WRITE_ERRORS, idempotent: false, mutates_authority: true, engagement_scoped: true },
];

export const operationContracts: OperationContract[] = builtinOperationContracts.map((contract) =>
  contract.operation.startsWith("eb.") ? { ...contract, errors: [...new Set<ApiErrorCode>([...contract.errors, "unapproved_build"])], extension_contract_version: EZ_BUDDY_WORKBENCH_VERSION } : contract,
);

/** 本期不交付、必须返回 unsupported_capability 的能力。 */
export const unsupportedContracts: UnsupportedContract[] = [
  { capability: "snapshot.import", follow_up: "evolve-engagement-memory", reason: "公开快照导入不是宿主迁移 API；仅隔离后端 backup/restore/conformance 保留" },
  { capability: "migration", follow_up: "evolve-engagement-memory", reason: "升级迁移属于后续变更" },
  { capability: "backup.restore", follow_up: "evolve-engagement-memory", reason: "备份/恢复属于后续变更" },
  { capability: "remote.push", follow_up: "evolve-engagement-memory", reason: "远端 push 与外部 secrets scan 属于后续变更" },
  { capability: "full_quality_evaluation", follow_up: "validate-memory-quality", reason: "precision/recall 与 95% CI 属于后续变更" },
];

/**
 * 永久非目标：本期和后续变更都不实现，因此没有 follow-up 承接。
 * 与 `unsupportedContracts` 区分，避免把非目标伪装成待交付能力。
 */
export const permanentNonGoals: Array<{ capability: string; reason: string }> = [
  { capability: "target_execution", reason: "Taric 不执行目标系统动作，也不发放授权；始终由宿主负责" },
  { capability: "hitl_identity", reason: "Taric 不建立人的身份或 HITL 审批系统" },
  { capability: "agent_loop", reason: "Taric 不实现 agent loop 或 worker 调度" },
  { capability: "audit_signing_keys", reason: "Taric 不托管审计签名密钥" },
  { capability: "artifact_redaction", reason: "Taric may store task-target authentication material as opaque Artifact bytes after explicit host authorization, but does not redact payloads" },
  { capability: "secret_scanning", reason: "Taric does not inspect opaque Artifact bytes for secrets; task-target credentials may be stored and read as raw bytes" },
  { capability: "credential_lifecycle", reason: "Taric does not issue, validate, refresh, rotate, revoke, or manage credential lifecycles; host-managed Taric transport/runtime credentials are separate from task-target credentials stored as opaque Artifacts" },
  { capability: "content_retention", reason: "Retention and expiry remain host/operator policy" },
];

const operationsByName = new Map(operationContracts.map((contract) => [contract.operation, contract]));
const unsupportedByName = new Map(unsupportedContracts.map((contract) => [contract.capability, contract]));

export function operationContract(operation: string): OperationContract | undefined {
  return operationsByName.get(operation);
}

export function unsupportedContract(capability: string): UnsupportedContract | undefined {
  return unsupportedByName.get(capability);
}

export function isSupportedOperation(operation: string): boolean {
  return operationsByName.has(operation);
}

export function supportedOperations(): string[] {
  return operationContracts.map((contract) => contract.operation);
}

/** follow-up 变更集合，用于校验注册表指向的 change 真实存在。 */
export const followUpChanges = [
  "integrate-native-host-adapters",
  "evolve-engagement-memory",
  "validate-memory-quality",
  "add-shared-authority-backend",
] as const;
export type FollowUpChange = (typeof followUpChanges)[number];

export const contractRegistry = {
  extensions: [EZ_BUDDY_LIFECYCLE_VERSION, EZ_BUDDY_WORKBENCH_VERSION],
  schema_version: SCHEMA_VERSION,
  api_contract_version: API_CONTRACT_VERSION,
  adapter_contract_version: ADAPTER_CONTRACT_VERSION,
  error_codes: apiErrorCodes,
  operations: operationContracts,
  unsupported: unsupportedContracts,
  permanent_non_goals: permanentNonGoals,
  follow_ups: followUpChanges,
} as const;
