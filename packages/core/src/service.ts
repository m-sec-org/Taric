import { registerEvidenceRef } from "./ez-buddy/evidence-refs.js";
import { commitPlannerDecision, queryPlannerDecision, recordPlannerProgress } from "./ez-buddy/planner-decision.js";
import { readDomainEventPage } from "./ez-buddy/events.js";
import { appendCollabBoardMessage, queryCollabBoardMessages, upsertRosterMember, queryRosterMembers } from "./ez-buddy/collab.js";
import { recordAuditObservation, disposeAuditObservation, queryAuditObservations, queryAuditObservationBarrier, completeAuditObservation } from "./ez-buddy/audit-observations.js";
import { assertTenantBinding, isValidTenantId, withTenantContext, EZ_DEFAULT_TENANT_ID } from "./ez-buddy/tenant.js";
import { plannerTick } from "./ez-buddy/planner-tick.js";
import { claimCandidate, disposeCandidate, expireCandidate, getCandidateState, intakeCandidate, readCandidateBarrier, readCandidateManifest, resolveCandidate, stageCandidate } from "./ez-buddy/candidates.js";
import { commitBoard, openBoard, readBoardSnapshot } from "./ez-buddy/board.js";
import { syncHypotheses, queryHypotheses } from "./ez-buddy/hypotheses.js";
import { commitReportQa, commitReportWriter, finalizationPreflight, prepareReportInputs, readReportInputs, assertSameReportInputs, freezeSource, openSource, pageSource, publishReport, queryFinalization, queryReportArtifact, queryReportRevision, queryResidual, querySource, recordResidualDisposition, reopenFinalization, sealFinalization } from "./ez-buddy/reporting.js";
import { plannerSnapshot } from "./ez-buddy/planner-snapshot.js";
import { queryPlannerScratchpad } from "./ez-buddy/planner-scratchpad.js";
import { submitFindingCandidate, queryFindingCandidates, disposeFindingCandidate } from "./ez-buddy/finding-candidates.js";
import { requestRetest, dispatchRetester, queryRetests } from "./ez-buddy/retester.js";
import { planStateFold, commitStateFold, expandStateFold, resurrectStateFold, queryStateFold, sealStateFold } from "./ez-buddy/state-fold.js";
import { validateScope } from "./ez-buddy/scope-admission.js";
import { beginToolAction, unknownToolAction, queryToolAction, rejectToolAction, prepareToolResult, verifyToolResult, prepareToolEvidence, verifyToolEvidence, commitToolResult } from "./ez-buddy/tool-effects.js";
import { controlEngagement, queryResumeReceipt } from "./ez-buddy/engagement-control.js";
import { archiveEngagement, queryArchiveReceipt } from "./ez-buddy/engagement-archive.js";
import { putAssets, queryAssets, putTestItems, queryTestItems, commitScope, queryScope, commitPlan, queryPlan, queryScopeProjection } from "./ez-buddy/engagement-scope.js";
import { projectCoverage, queryCoverage } from "./ez-buddy/engagement-coverage.js";
import { createEngagement, productEngagement, engagementSlot, activateEngagement, listTenantEngagements } from "./ez-buddy/engagement.js";
import type { CreateEngagementInput } from "@taric/schemas";
import { recoveryBinding, prepareRecoveryIngest, completeRecoveryIngest, prepareRecoveryCommit, verifyRecoveryBytes, commitRecovery } from "./ez-buddy/recovery.js";
import type { EbRecoveryIngestRequest, EbRecoveryCommitRequest } from "@taric/schemas";
import { requestEffect, claimEffect, ackEffect, reconcileExecution } from "./ez-buddy/effects.js";
import { commitEbCheckpoint, getEbCheckpoint, latestEbCheckpoint } from "./ez-buddy/checkpoint.js";
import { reclaimExpiredRun, decideRunRelay, queryRunRelay, recoverCandidateConsumers, queryProcessingAuthorization } from "./ez-buddy/control.js";
import type { EbEffectRequest, EbEffectClaimRequest, EbEffectAckRequest, EbExecutionReconcileRequest } from "@taric/schemas";
import { queryAssignment } from "./ez-buddy/assignments.js";
import { prepareReport, verifyReportBytes, acceptReport, queryReport, type ReportTestHooks, type VerifiedReport } from "./ez-buddy/reports.js";
import { prepareReview, verifyReviewBytes, freezeReview, queryReview, type ReviewPreparation } from "./ez-buddy/reviews.js";
import { assertAuditSourcesUnchanged, buildAuditSummary, loadAuditSummary, readAuditHistoryEvent, saveAuditSummary, type ReadArtifactPage } from "./ez-buddy/review-audit-summary.js";
import { readReviewAuditSources } from "./ez-buddy/review-audit-source.js";
import { disposeObservation, queryObservations, recordObservation } from "./ez-buddy/review-observations.js";
import { intakeLead, disposeLead, queryLeads, escalateObservation, leadRetentionProtection } from "./ez-buddy/leads.js";
import type { DisposeObservation, ObservationPage, ObservationReceipt, QueryObservations, RecordObservation } from "@taric/schemas";
import { applyAssignmentDecision, beginReviewerExecution, cancelReviewerExecution, commitReviewerExecutionResult, queryReviewerExecution, unknownReviewerExecution } from "./ez-buddy/reviewers.js";
import type { EbReviewFreezeRequest, EbReviewQueryRequest, EbReviewAuditSummaryPrepareRequest } from "@taric/schemas";
import type { EbTransaction } from "./ez-buddy/transaction.js";
import type { EbReportAcceptRequest } from "@taric/schemas";
import { authorizeProcessing } from "./ez-buddy/processing-authorization.js";
import { enqueueJob, claimJob, commitJob, queryJob, createAssignment, authorizeProcessingRead } from "./ez-buddy/jobs.js";
import type { EbProcessingAuthorizeRequest, EbJobEnqueueRequest, EbJobCommitRequest, EbAssignmentCreateRequest, EbProcessingReadRequest, EbJobExecution } from "@taric/schemas";
import { activateAuthority, readyAuthority, trustedEzBuddyConfiguration } from "./ez-buddy/activation.js";
import { beginProvider, queryProvider, settleProvider, unknownProvider, prepareProviderSettlement, verifyProviderUsage } from "./ez-buddy/provider.js";
import { commitRecovery as commitManagerRecovery, queryAudit, queryAuthority, queryRecovery } from "./ez-buddy/manager.js";
import type { EzBuddyConfiguration } from "./ez-buddy/types.js";
import type { EbPrincipal, EbAuthorityActivateRequest, EbAuthorityReadyRequest } from "@taric/schemas";
import { AuthorityStore, type CanonicalRecord, type TrustLevel } from "./store.js";
import { homedir } from "node:os";
import { join, resolve, isAbsolute, sep } from "node:path";
import { constants, closeSync, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { uuidv7 } from "./identity.js";
import { buildContextPack, ContextBudgetError, type ContextPack } from "./context.js";
import { InvalidCursorError, loadAuthorityCursorKey } from "./cursor-key.js";
import { TARIC_COMPATIBILITY_MANIFEST } from "./compatibility.js";
import { ContractValidationError, normalizeDiagnosticDetails, schemaValidator, UUID_V7_PATTERN, validateContract, validateProposalEnvelope, type DiagnosticDetails } from "./validation.js";
import { EZ_BUDDY_WORKBENCH_VERSION, API_CONTRACT_VERSION, coreSchema, operationContract, operationContracts, SCHEMA_VERSION, type ActionNetworkProvenance, type ContractName, type ProposalEnvelope, type ProposalCandidate, type PromotionL2 } from "@taric/schemas";
import { createAccessDecisionObservation, createControlObservation, validateCoverageCellInput, type AccessDecisionObservationInput, type ControlObservationInput, type CoverageCellInput, coverageGateSnapshot } from "./coverage.js";
import { ArtifactContentStore, ARTIFACT_CHUNK_BYTES, type ArtifactBeginInput, type ArtifactAppendInput, type ArtifactBinaryAppendStreamInput, type ArtifactCommitInput } from "./artifact-content-store.js";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { loadPinnedQualityReleaseActivation } from "./quality-release-activation.js";
import { abortContext, appendHistory, bindSearchEventIds, commitContext, commitHistoryRecall, createHistoryBranch, disposeHistoryRecall, getContextOperation, historyBarrier, historyFrontier, installContext, openHistorySession, prepareContext, prepareHistoryRecall, queryContext, recordContextSummary, recoveryListContext, searchHistoryCandidates } from "./ez-buddy/history.js";
import type { EbContextInstallRequest, EbContextQueryRequest, EbHistoryAppendRequest, EbHistoryBarrierRequest, JsonObject } from "@taric/schemas";
export { API_CONTRACT_VERSION };
export type PrincipalRole = "model" | "host" | "reviewer" | "writer" | "operator";
/** principal 只能由 transport 创建，不能由请求 body 自行声明权限。 */
export type PrincipalCapability = "read" | "propose" | "review" | "admit" | "work" | "checkpoint" | "action" | "audit" | "operator" | "writer" | "content" | "content_read" | "history_read" | "provider_request" | "provider_settle" | "provider_read";
export interface ReviewerAttestation {
    capability: "deterministic" | "model" | "human";
    model?: string;
    prompt_digest?: string;
    ruleset_digest?: string;
}
export interface Principal {
    id: string;
    role: PrincipalRole;
    engagement_id?: string;
    /** 由可信 transport 配置的企业租户绑定；本地单租户模式缺省。请求体不得自行声明。 */
    tenant_id?: string;
    /** Configured by a trusted transport; request bodies never populate this value. */
    transport_session_id?: string;
    capabilities?: readonly PrincipalCapability[];
    reviewer_attestation?: Readonly<ReviewerAttestation>;
    transport_verified: true;
}
export interface OperationAccessDescription {
    operation: string;
    request_contract: string;
    request_schema: Readonly<Record<string, unknown>>;
    roles: readonly PrincipalRole[];
    required_capability?: PrincipalCapability;
    engagement_scoped: boolean;
    idempotent: boolean;
    mutates_authority: boolean;
}
// Transport adapters register principals here; callers cannot make an arbitrary
// object trusted by merely adding `transport_verified: true`.
const verifiedPrincipals = new WeakSet<object>();
const verifiedReviewerAttestations = new WeakMap<object, Readonly<ReviewerAttestation>>();
const verifiedTransportSessions = new WeakMap<object, string>();
export function registerTransportPrincipal<T extends Principal>(principal: T): T {
    if (principal.transport_session_id !== undefined) {
        if (principal.role !== "host" || typeof principal.transport_session_id !== "string" || !principal.transport_session_id.trim() || principal.transport_session_id.length > 256)
            throw new ContractValidationError("validation_error", "transport session association requires a host principal and a bounded session id");
        verifiedTransportSessions.set(principal, principal.transport_session_id);
    }
    const attestation = principal.reviewer_attestation;
    if (attestation) {
        if (principal.role !== "reviewer" || !["deterministic", "model", "human"].includes(attestation.capability))
            throw new ContractValidationError("validation_error", "reviewer attestation requires a reviewer transport identity");
        if (attestation.model !== undefined && (typeof attestation.model !== "string" || !attestation.model.trim()))
            throw new ContractValidationError("validation_error", "reviewer model attestation must be a nonempty string");
        for (const field of ["prompt_digest", "ruleset_digest"] as const)
            if (attestation[field] !== undefined && !/^sha256:[a-f0-9]{64}$/.test(attestation[field]!))
                throw new ContractValidationError("validation_error", "reviewer attestation digests must be SHA-256");
        verifiedReviewerAttestations.set(principal, Object.freeze({ ...attestation }));
    }
    verifiedPrincipals.add(principal as unknown as object);
    return principal;
}
export type ApiErrorCode = import("@taric/schemas").ApiErrorCode;
export interface ApiError {
    code: ApiErrorCode;
    message: string;
    follow_up?: string;
    details?: DiagnosticDetails;
}
export interface ApiEnvelope<T> {
    ok: true;
    data: T;
    request_id?: string;
}
export interface ErrorEnvelope {
    ok: false;
    error: ApiError;
}
export type ApiResponse<T> = ApiEnvelope<T> | ErrorEnvelope;
export async function createCoreServiceForPath(filename = ":memory:", configuredContentRoot?: string): Promise<CoreService> { return (await createCoreService(new AuthorityStore(filename), configuredContentRoot ?? process.env.TARIC_CONTENT_ROOT ?? (filename === ":memory:" ? join(tmpdir(), "taric-content", uuidv7()) : join(dirname(filename), "content")))); }
export function createAuthorityStoreForCli(filename = ":memory:"): AuthorityStore { return new AuthorityStore(filename); }
const deferred = {
    "snapshot.import": "evolve-engagement-memory",
    "storage.backup": "evolve-engagement-memory",
    "storage.restore": "evolve-engagement-memory",
} as const;
const modelAllowed = new Set(["context.build", "context.query", "query", "resource.query", "evidence.query", "proposal.submit", "proposal.list", "checkpoint.propose", "action.recommend", "capability.status"]);
const hostRequired = new Set(["work.claim", "work.renew", "work.reclaim", "work.transition", "checkpoint.commit", "action.host-decision", "action.host-result", "action.reconcile"]);
const hostErrors = new Set(["error.report"]);
const auditRequired = new Set(["audit.verify", "audit.doctor", "audit.reconcile", "snapshot.export", "engagement.init", "engagement.status", "capability.status"]);
const hostScoped = new Set(["engagement.status", "context.build", "context.query", "query", "resource.query", "evidence.query", "proposal.submit", "proposal.list", "action.recommend"]);
const operatorScoped = new Set(["engagement.status", "context.build", "context.query", "query", "resource.query", "evidence.query", "proposal.list", "proposal.submit", "capture.observation", "admission.evaluate", "capability.status"]);
const reviewerScoped = new Set(["review.submit", "review.get"]);
const checkpointReasoningFields = new Set(["reasoning", "hidden_reasoning", "chain_of_thought", "thoughts", "internal_reasoning", "private_reasoning"]);
const operationRequestValidators = new Map<string, ReturnType<typeof schemaValidator.compile>>();
const adapterConfigPath = () => process.env.TARIC_ADAPTER_CONFIG ?? join(homedir(), ".taric", "adapters.json");
function readAdapterConfig(): Record<string, unknown> { try {
    const value = JSON.parse(readFileSync(adapterConfigPath(), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
catch {
    return {};
} }
function saveAdapterConfig(value: Record<string, unknown>) { const path = adapterConfigPath(); mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }); }
function stableJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stableJsonValue);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stableJsonValue(item)]));
}
function requestDigest(value: unknown): string { return `sha256:${createHash("sha256").update(JSON.stringify(stableJsonValue(value))).digest("hex")}`; }
function containsCheckpointReasoning(value: unknown): boolean {
    if (Array.isArray(value))
        return value.some(containsCheckpointReasoning);
    if (!value || typeof value !== "object")
        return false;
    return Object.entries(value as Record<string, unknown>).some(([key, item]) => checkpointReasoningFields.has(key) || containsCheckpointReasoning(item));
}
function publicArtifactMetadata(row: import("./artifact-content-store.js").ArtifactRow): Record<string, unknown> {
    const { relative_dir: _relativeDir, manifest_path: _manifestPath, ...metadata } = row;
    return Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined));
}
function sanitizeModelValue(value: unknown): unknown {
    if (Array.isArray(value))
        return value.map(sanitizeModelValue).filter((item) => item !== undefined);
    if (!value || typeof value !== "object")
        return value;
    const record = value as Record<string, unknown>;
    if (typeof record.content_ref === "string") {
        const allowed = new Set(["content_ref", "artifact_id", "version", "storage_mode", "content_status", "integrity_status", "payload_kind", "media_type", "byte_length", "chunk_count", "content_hash", "manifest_hash", "captured_at", "stored_at", "provenance_ref", "derived_from", "child_refs"]);
        return Object.fromEntries(Object.entries(record).filter(([key]) => allowed.has(key)).map(([key, item]) => [key, sanitizeModelValue(item)]));
    }
    if (Object.prototype.hasOwnProperty.call(record, "host_ref"))
        return undefined;
    return Object.fromEntries(Object.entries(record).filter(([key]) => !/(?:location|summary|cookie|header|url|token|secret|credential|private_path|artifact_body|raw_artifact)/i.test(key)).map(([key, item]) => [key, sanitizeModelValue(item)]));
}
function sanitizeModelRecord(record: CanonicalRecord): CanonicalRecord {
    return sanitizeModelValue(record) as CanonicalRecord;
}
function projectModelWorkItem(record: CanonicalRecord): CanonicalRecord {
    const allowed = ["id", "engagement_id", "kind", "version", "status", "title", "scope_ref", "target_version", "acceptance_criteria", "goal", "acceptance", "depends_on", "resource_refs", "risk_class", "risk_budget"] as const;
    const projected = Object.fromEntries(allowed.filter((field) => Object.hasOwn(record, field)).map((field) => [field, record[field]])) as CanonicalRecord;
    return sanitizeModelRecord(projected);
}
export interface CoreService {
    close(): Promise<void>;
    init(engagement: {
        name?: string;
        tenant_id?: string;
        scope?: {
            allowed_targets: string[];
            excluded_targets: string[];
            rules_of_engagement_ref: string;
        };
    }): Promise<ApiResponse<CanonicalRecord>>;
    status(): Promise<ApiResponse<Record<string, unknown>>>;
    reviseScope(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    invalidateScope(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    scopeQuery(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    coverageSnapshot(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    coverageManifestCommit(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    actionAuditQuery(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    reportSnapshotCommit(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    engagementClose(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    engagementReopen(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    buildContext(principal: Principal, input: {
        engagement_id: string;
        budget?: number;
        include_candidates?: boolean;
        work_item_id?: string;
        worker_role?: string;
        policy_version?: string;
        read_seq?: number;
        cursor?: string;
        filters?: Record<string, unknown>;
        ordering?: string;
        checkpoint?: Record<string, unknown>;
        resume_from_seq?: number;
        pending_actions?: Array<Record<string, unknown>>;
    }): Promise<ApiResponse<ContextPack>>;
    query(principal: Principal, input: {
        engagement_id: string;
        as_of?: number;
        trust_level?: TrustLevel;
        include_candidates?: boolean;
        cursor?: string;
        page_size?: number;
        kind?: string;
    }): Promise<ApiResponse<Awaited<ReturnType<AuthorityStore["recordsPage"]>>>>;
    submitProposal(principal: Principal, input: ProposalEnvelope & {
        work_run_id?: string;
        generation?: number;
        idempotency_key?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    captureObservation(principal: Principal, input: {
        engagement_id: string;
        observation?: ProposalCandidate;
        subject_type?: string;
        expected_version?: number;
        target_id?: string;
        content?: ProposalCandidate;
        work_run_id?: string;
        generation?: number;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    submitReview(principal: Principal, input: {
        engagement_id: string;
        proposal_id: string;
        reviewer_id: string;
        reviewer_kind: "reviewer";
        input_hash: string;
        verdict: "pass" | "reject" | "needs_evidence" | "defer";
        policy_digest: string;
        evidence_snapshot_hash?: string;
        rubric_hash?: string;
        limitations?: string[];
        idempotency_key?: string;
        reviewer_capability?: "deterministic" | "model" | "human";
        reviewer_model?: string;
        prompt_digest?: string;
        ruleset_digest?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    reviewPack(principal: Principal, input: { engagement_id: string; proposal_id: string }): Promise<ApiResponse<Record<string, unknown>>>;
    admitProposal(principal: Principal, input: {
        engagement_id: string;
        proposal_id: string;
        policy_digest: string;
        expected_version: number;
        idempotency_key?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    promoteFinding(principal: Principal, input: PromotionL2): Promise<ApiResponse<Record<string, unknown>>>;
    listProposals(principal: Principal, input: {
        engagement_id: string;
        cursor?: string;
        page_size?: number;
    }): Promise<ApiResponse<Awaited<ReturnType<AuthorityStore["proposalsPage"]>>>>;
    workClaim(principal: Principal, input: {
        engagement_id: string;
        work_item_id: string;
        host_id: string;
        agent_id: string;
        ttl_ms?: number;
        task_session_ref?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    workRenew(principal: Principal, input: {
        engagement_id: string;
        work_run_id: string;
        generation: number;
        ttl_ms?: number;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    workReclaim(principal: Principal, input: {
        engagement_id: string;
        work_run_id: string;
        agent_id: string;
        ttl_ms?: number;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    coverageRecord(principal: Principal, input: CoverageCellInput & {
        cell_id?: string;
        expected_version: number;
        idempotency_key?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    workTransition(principal: Principal, input: {
        engagement_id: string;
        work_run_id: string;
        generation: number;
        status: "running" | "checkpointed" | "blocked" | "completed" | "failed" | "cancelled";
        idempotency_key?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    auditReconcile(principal: Principal, input?: {
        action?: "preview" | "replay" | "rebuild" | "reconcile";
    }): Promise<ApiResponse<Record<string, unknown>>>;
    errorReport(principal: Principal, input: {
        engagement_id: string;
        work_run_id?: string;
        generation?: number;
        error_ref?: string;
        message?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    checkpointPropose(principal: Principal, input: {
        engagement_id: string;
        work_run_id: string;
        generation: number;
        checkpoint: Record<string, unknown>;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    checkpointCommit(principal: Principal, input: {
        engagement_id: string;
        work_run_id: string;
        host_id: string;
        generation: number;
        checkpoint: Record<string, unknown>;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    actionRecommend(principal: Principal, input: {
        engagement_id: string;
        work_run_id?: string;
        generation?: number;
        target: string;
        method: string;
        rationale: string;
        uncertainty?: string;
        scope?: string;
        constraints?: string[];
        limitations?: string[];
        memory_refs?: string[];
        evidence_refs?: string[];
    }): Promise<ApiResponse<Record<string, unknown>>>;
    actionHostDecision(principal: Principal, input: {
        engagement_id: string;
        work_run_id: string;
        action_id: string;
        generation: number;
        mode: "llm_recommend" | "authorized_autonomous" | "host_hitl";
        host_decision_ref?: string;
        status: "authorized" | "denied";
    }): Promise<ApiResponse<Record<string, unknown>>>;
    actionHostResult(principal: Principal, input: {
        engagement_id: string;
        work_run_id: string;
        action_id: string;
        generation: number;
        mode: "llm_recommend" | "authorized_autonomous" | "host_hitl";
        status: "executed" | "failed" | "unknown";
        result_ref?: string;
        host_decision_ref?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    actionReconcile(principal: Principal, input: {
        engagement_id: string;
        work_run_id: string;
        action_id: string;
        generation: number;
        result_ref: string;
        status: "executed" | "failed";
    }): Promise<ApiResponse<Record<string, unknown>>>;
    observeControl(principal: Principal, input: ControlObservationInput): Promise<ApiResponse<Record<string, unknown>>>;
    observeAccess(principal: Principal, input: AccessDecisionObservationInput): Promise<ApiResponse<Record<string, unknown>>>;
    controlList(principal: Principal, input: {
        engagement_id: string;
    }): Promise<ApiResponse<Array<Record<string, unknown>>>>;
    hostState(principal: Principal, input: { engagement_id: string; limit?: number }): Promise<ApiResponse<Record<string, unknown>>>;
    resume(principal: Principal, input: {
        engagement_id: string;
        work_run_id: string;
        host_id: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    auditVerify(principal: Principal): Promise<ApiResponse<Awaited<ReturnType<AuthorityStore["verifyAudit"]>>>>;
    auditDoctor(principal: Principal): Promise<ApiResponse<Record<string, unknown>>>;
    snapshotExport(principal: Principal, input: {
        engagement_id: string;
        as_of?: number;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    snapshotImport(principal: Principal, input: {
        engagement_id: string;
        snapshot: unknown;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    adapterStatus(principal: Principal): Promise<ApiResponse<Record<string, unknown>>>;
    resourceRevise(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    resourcePatch(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    resourceRelation(principal: Principal, input: Record<string, unknown>): Promise<ApiResponse<Record<string, unknown>>>;
    resourceImpact(principal: Principal, input: {
        engagement_id: string;
        source_id: string;
        limit?: number;
        continuation?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    artifactSessionBind(principal: Principal, input: {
        engagement_id: string;
        session_id: string;
        root: string;
        mode: "host-session" | "run-bound";
        work_run_id?: string;
        attempt_id?: string;
        generation?: number;
        owner_host?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    artifactStoreBegin(principal: Principal, input: ArtifactBeginInput): Promise<ApiResponse<Record<string, unknown>>>;
    artifactStoreAppend(principal: Principal, input: ArtifactAppendInput): Promise<ApiResponse<Record<string, unknown>>>;
    artifactStoreAppendBinaryStream(principal: Principal, input: ArtifactBinaryAppendStreamInput, source: AsyncIterable<Uint8Array>): Promise<ApiResponse<Record<string, unknown>>>;
    artifactStoreCommit(principal: Principal, input: ArtifactCommitInput): Promise<ApiResponse<Record<string, unknown>>>;
    artifactMetadata(principal: Principal, input: {
        engagement_id: string;
        session_id: string;
        content_ref: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    artifactContentRead(principal: Principal, input: {
        engagement_id: string;
        session_id: string;
        content_ref: string;
        offset?: number;
        length?: number;
        chunk_cursor?: string;
        max_response_bytes?: number;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    artifactContentList(principal: Principal, input: {
        engagement_id: string;
        session_id: string;
        cursor?: string;
        page_size?: number;
        category?: string;
        media_type?: string;
        work_run_id?: string;
        include_content?: boolean;
        max_response_bytes?: number;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    artifactSessionOutput(principal: Principal, input: {
        engagement_id: string;
        session_id: string;
        cursor?: string;
        execution_cursor?: string;
        page_size?: number;
        include_content?: boolean;
        max_response_bytes?: number;
        work_run_id?: string;
        attempt_id?: string;
    }): Promise<ApiResponse<Record<string, unknown>>>;
    historyQuery(principal: Principal, input: { engagement_id: string; session_id: string; work_run_id?: string; attempt_id?: string; kind?: "checkpoint" | "action" | "result" | "error"; cursor?: string; page_size?: number }): Promise<ApiResponse<Record<string, unknown>>>;
    artifactSearch(principal: Principal, input: { engagement_id: string; session_id: string; query: string; work_run_id?: string; attempt_id?: string; cursor?: string; page_size?: number; max_response_bytes?: number }): Promise<ApiResponse<Record<string, unknown>>>;
    artifactHistoryRead(principal: Principal, input: { engagement_id: string; session_id: string; content_ref: string; offset?: number; length?: number; chunk_cursor?: string; max_response_bytes?: number }): Promise<ApiResponse<Record<string, unknown>>>;
    capabilityStatus(principal?: Principal): Promise<ApiResponse<Record<string, unknown>>>;
    dispatch(operation: string, principal: Principal, request: Record<string, unknown>): Promise<ApiResponse<unknown>>;
    /** 网关托管的 Artifact 会话根需要 engagement 的租户绑定（与 ArtifactContentStore.bind 同一解析），在调用主体的租户上下文内读取。 */
    resolveEngagementTenantId?(engagementId: string, principal?: Principal): Promise<string | undefined>;
    /** 宿主面（host/operator）进程内订阅：信号无内容，投递前重鉴权，漏信号由权威状态读取恢复。 */
    subscribe(principal: Principal, options: {
        engagement_id: string;
        since_read_seq?: number;
        topics?: readonly string[];
        debounce_ms?: number;
        l1_backlog_threshold?: number;
    }, onSignal: (signal: { topic: string; engagement_id: string; read_seq: number; emitted_at: string }) => void): Promise<{ unsubscribe(): void }>;
}
export async function createCoreService(store: AuthorityStore, contentRoot = process.env.TARIC_CONTENT_ROOT ?? defaultContentRoot(store), ezBuddyConfiguration?: EzBuddyConfiguration, testHooks?: ReportTestHooks): Promise<CoreService> {
    const ezBuddy = trustedEzBuddyConfiguration(ezBuddyConfiguration);
    await store.ready;
    const artifactStore = new ArtifactContentStore(contentRoot, store);
    const readReviewArtifact = (actor: EbPrincipal): ReadArtifactPage => (source, chunk_cursor) => artifactStore.read({
        engagement_id: actor.engagementId, session_id: source.sessionId, content_ref: source.ref, chunk_cursor, principal_id: actor.id,
    }, false);
    const recoveryContentRoot = resolve(contentRoot);
    await artifactStore.initialize();
    /** 行政会话只允许读取明确批准的精确来源；旧会话仍保留绑定，不能退回基础权限。 */
    async function readWithProcessingAuthorization<T>(principal: Principal, engagementId: string, sourceRef: string | undefined, read: () => Promise<T>): Promise<T> {
        const session = verifiedTransportSessions.get(principal);
        if (!session || principal.role !== "host") return read();
        const binding = (await store.artifactSessions({ engagement_id: engagementId, session_id: session }))[0];
        if (binding?.mode !== "run-bound") return read();
        const actor: EbPrincipal = { role: "host", id: principal.id, engagementId, ...(principal.tenant_id !== undefined ? { tenantId: principal.tenant_id } : {}) };
        return store.withEzBuddyTransaction(actor, "eb.processing.read", async (tx) => {
            const job = await tx.sql.get<{ job_id: string; work_item_id: string; kind: EbJobExecution["kind"]; input_body: string }>("SELECT j.job_id,j.work_item_id,j.kind,j.input_body FROM eb_jobs j JOIN eb_processing_bindings b ON b.job_id=j.job_id JOIN work_runs w ON w.work_item_id=j.work_item_id WHERE w.run_id=?", binding.work_run_id);
            if (job) {
                if (!sourceRef) throw new ContractValidationError("authorization_error", "行政处理必须逐个读取明确批准的来源");
                const run = await store.getWorkRun(String(binding.work_run_id));
                const execution: EbJobExecution = { jobId: job.job_id, workItemId: job.work_item_id, kind: job.kind, input: JSON.parse(job.input_body), fence: { workItemId: job.work_item_id, runId: String(binding.work_run_id), attemptId: String(binding.attempt_id), generation: Number(binding.generation), owner: principal.id, managerEpoch: Number(run?.eb_manager_epoch) } };
                await authorizeProcessingRead(tx, actor, execution, sourceRef);
            }
            return read();
        });
    }
    async function ingestArtifactFile(principal: Principal, input: Record<string, unknown>, internalRecovery = false) {
            const access = authorize(principal, "artifact.ingest_file", typeof input.engagement_id === "string" ? input.engagement_id : undefined);
            if (!access.ok)
                return access;
            const sessionError = internalRecovery ? undefined : checkArtifactTransportSession(principal, typeof input.session_id === "string" ? input.session_id : "");
            if (sessionError)
                return sessionError;
            return (await safe(async () => {
                const { path, delete_source, authorize_spool_access, idempotency_key, contract_version: _ignored, ...fence } = input as Record<string, unknown>;
                if (authorize_spool_access !== true)
                    throw new ContractValidationError("authorization_error", "host must explicitly authorize access to this task-session spool file");
                if (typeof path !== "string" || !path.trim() || path.length > 4096 || path.includes("\0"))
                    throw new ContractValidationError("validation_error", "path must be a bounded non-empty string");
                if (delete_source !== undefined && typeof delete_source !== "boolean")
                    throw new ContractValidationError("validation_error", "delete_source must be a boolean");
                if (fence.storage_mode === "external")
                    throw new ContractValidationError("validation_error", "ingest_file stores bytes; external registration is the zero-copy alternative and the modes are mutually exclusive");
                const engagementId = String(fence.engagement_id);
                const sessionId = String(fence.session_id);
                const binding = (await store.artifactSessions({ engagement_id: engagementId, session_id: sessionId }))[0];
                if (!binding || binding.engagement_id !== engagementId)
                    throw new ContractValidationError("authorization_error", "no registered task-session binding for this engagement and session");
                if (typeof constants.O_NOFOLLOW !== "number")
                    throw new ContractValidationError("unsupported_capability", "this runtime cannot open spool files without following symlinks");
                const rootReal = realpathSync(binding.root);
                if (rootReal !== binding.root)
                    throw new ContractValidationError("authorization_error", "registered task-session root identity changed");
                const ingestRequestHash = requestDigest({ ...fence, path, delete_source, authorize_spool_access });
                if (typeof idempotency_key === "string") {
                  const prior = await store.artifactIdempotencyResult(idempotency_key, "artifact.ingest_file", principal.id, engagementId, ingestRequestHash) as Record<string, unknown> | undefined;
                  if (prior) return { ok: true as const, data: prior };
                }
                if ((path as string).split(/[\\/]+/).includes(".."))
                    throw new ContractValidationError("validation_error", "ingest path cannot contain parent traversal");
                const candidate = isAbsolute(path as string) ? resolve(path as string) : resolve(join(rootReal, path as string));
                let sourceFd: number;
                try { sourceFd = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW); }
                catch { throw new ContractValidationError("validation_error", "ingest source file is unavailable or is a symlink"); }
                try {
                  const initial = fstatSync(sourceFd, { bigint: true });
                  const sameObject = (left: typeof initial, right: typeof initial) => left.dev === right.dev && left.ino === right.ino;
                  const sameFileState = (left: typeof initial, right: typeof initial) => sameObject(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
                  if (!initial.isFile()) throw new ContractValidationError("validation_error", "ingest path must reference a regular file");
                  const targetReal = realpathSync(candidate);
                  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep))
                    throw new ContractValidationError("validation_error", "ingest path escapes the session binding root");
                  const entry = lstatSync(candidate, { bigint: true });
                  if (entry.isSymbolicLink() || !sameObject(entry, initial))
                    throw new ContractValidationError("conflict", "ingest source identity changed before reading");
                  const sourceBytes = Number(initial.size);
                  if (!Number.isSafeInteger(sourceBytes))
                    throw new ContractValidationError("validation_error", "ingest source size exceeds the supported integer range");
                  const configuredCap = process.env.TARIC_INGEST_MAX_BYTES;
                  const cap = configuredCap === undefined || configuredCap === "" ? 2 * 1024 * 1024 * 1024 : Number(configuredCap);
                  if (!Number.isSafeInteger(cap) || cap < 1)
                    throw new ContractValidationError("validation_error", "TARIC_INGEST_MAX_BYTES must be a positive safe integer");
                  if (sourceBytes < 1 || sourceBytes > cap)
                    throw new ContractValidationError("validation_error", `ingest file must contain 1 byte to ${cap} bytes`);
                  if (fence.expected_bytes !== undefined && fence.expected_bytes !== sourceBytes)
                    throw new ContractValidationError("conflict", "expected byte count does not match the opened source");
                // 幂等键按操作阶段派生：同键重放时 begin/append/commit 各自命中既有结果。
                  const stageKeys = typeof idempotency_key === "string"
                    ? { begin: `${idempotency_key}#begin`, append: (ordinal: number) => `${idempotency_key}#append:${ordinal}`, commit: `${idempotency_key}#commit` }
                    : undefined;
                  const begun = (await artifactStore.begin({
                    ...fence,
                    engagement_id: engagementId,
                    session_id: sessionId,
                    expected_bytes: sourceBytes,
                    ...(stageKeys ? { idempotency_key: stageKeys.begin } : {}),
                } as unknown as ArtifactBeginInput, principal.id)) as Record<string, unknown>;
                // 顺序分块：appendBinaryStream 单次承载一个 ≤ ARTIFACT_CHUNK_BYTES 的块。
                const uploadId = String(begun.upload_id);
                let ordinal = 0;
                let buffer = Buffer.alloc(0);
                let totalBytes = 0;
                const digest = createHash("sha256");
                const appendChunk = async (chunk: Buffer) => {
                    totalBytes += chunk.length;
                    if (totalBytes > cap) throw new ContractValidationError("validation_error", `ingest file exceeds the ${cap} byte limit`);
                    digest.update(chunk);
                    const chunkHash = `sha256:${createHash("sha256").update(chunk).digest("hex")}`;
                    await artifactStore.appendBinaryStream({
                        engagement_id: engagementId, session_id: sessionId, upload_id: uploadId,
                        ordinal, byte_length: chunk.length, chunk_hash: chunkHash,
                        ...(stageKeys ? { idempotency_key: stageKeys.append(ordinal) } : {}),
                    }, principal.id, (async function* singleton() { yield chunk; })());
                    ordinal += 1;
                };
                  try {
                    for await (const raw of createReadStream(candidate, { fd: sourceFd, autoClose: false, highWaterMark: ARTIFACT_CHUNK_BYTES })) {
                      buffer = buffer.length === 0 ? Buffer.from(raw as Buffer) : Buffer.concat([buffer, raw as Buffer]);
                      while (buffer.length >= ARTIFACT_CHUNK_BYTES) {
                        const chunk = buffer.subarray(0, ARTIFACT_CHUNK_BYTES);
                        await appendChunk(chunk);
                        buffer = buffer.subarray(ARTIFACT_CHUNK_BYTES);
                      }
                    }
                  } catch (cause) {
                    if (cause instanceof ContractValidationError) throw cause;
                    throw new ContractValidationError("conflict", "ingest source changed or could not be read completely");
                  }
                  if (buffer.length > 0) await appendChunk(buffer);
                  if (ordinal === 0 || totalBytes !== sourceBytes)
                    throw new ContractValidationError("conflict", "ingest source byte count changed while reading");
                  const finalDescriptor = fstatSync(sourceFd, { bigint: true });
                  let finalEntry: typeof initial;
                  try { finalEntry = lstatSync(candidate, { bigint: true }); }
                  catch { throw new ContractValidationError("conflict", "ingest source directory entry disappeared while reading"); }
                  if (!sameFileState(initial, finalDescriptor) || finalEntry.isSymbolicLink() || !sameObject(finalEntry, initial))
                    throw new ContractValidationError("conflict", "ingest source identity or contents changed while reading");
                  const contentHash = `sha256:${digest.digest("hex")}`;
                  if (typeof fence.expected_hash === "string" && fence.expected_hash !== contentHash)
                    throw new ContractValidationError("conflict", "expected content hash does not match the opened source");
                  const row = (await artifactStore.commit({
                    engagement_id: engagementId, session_id: sessionId, upload_id: uploadId,
                    total_bytes: totalBytes, content_hash: contentHash,
                    ...(stageKeys ? { idempotency_key: stageKeys.commit } : {}),
                  }, principal.id)) as unknown as Record<string, unknown>;
                  const resultData: Record<string, unknown> = { ...begun, ...row, byte_length: totalBytes, content_hash: contentHash, delete_source_requested: delete_source === true, source_deleted: false };
                  if (typeof idempotency_key === "string")
                    await store.saveArtifactIdempotency(idempotency_key, "artifact.ingest_file", principal.id, engagementId, ingestRequestHash, resultData);
                  // 删除只作用于仍指向已读 descriptor 的目录项；替换后保留当前文件。
                  let sourceDeleted = false;
                  let sourceDeleteReason: string | undefined;
                  if (delete_source === true) {
                    try {
                      const deletionEntry = lstatSync(candidate, { bigint: true });
                      const deletionDescriptor = fstatSync(sourceFd, { bigint: true });
                      if (deletionEntry.isSymbolicLink() || !sameObject(deletionEntry, initial) || !sameFileState(initial, deletionDescriptor)) {
                        sourceDeleteReason = "source directory entry or file identity changed; source preserved";
                      } else {
                        sourceDeleteReason = "runtime lacks atomic identity-safe unlink; source preserved for host/operator cleanup";
                      }
                    } catch { sourceDeleteReason = "source directory entry could not be verified; source preserved"; }
                  }
                  resultData.source_deleted = sourceDeleted;
                  if (sourceDeleteReason) resultData.source_delete_reason = sourceDeleteReason;
                  if (delete_source === true && typeof idempotency_key === "string")
                    await store.updateArtifactIdempotencyResult(idempotency_key, "artifact.ingest_file", principal.id, engagementId, ingestRequestHash, resultData);
                  return {
                    ok: true as const,
                    data: resultData,
                  };
                } finally {
                  closeSync(sourceFd);
                }
            }));
            }
    const qualityReleaseActivation = loadPinnedQualityReleaseActivation(process.env.TARIC_QUALITY_RELEASE_REPORT, process.env.TARIC_QUALITY_RELEASE_REPORT_SHA256);
    const api = {
        async init(engagement: {
            name?: string;
            tenant_id?: string;
            scope?: {
                allowed_targets: string[];
                excluded_targets: string[];
                rules_of_engagement_ref: string;
            };
        }) {
            return (await safe(async () => ({ ok: true as const, data: (await store.initializeEngagement(engagement)) })));
        },
        async status() { return { ok: true as const, data: { schema_version: SCHEMA_VERSION, api_contract_version: API_CONTRACT_VERSION, schema_supported: true } }; },
        async reviseScope(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "scope.revise", String(input.engagement_id ?? ""));
            if (!response.ok) return response;
            return safe(async () => ({ ok: true as const, data: await store.reviseScope({ ...input, principal: principal.id } as never) as unknown as Record<string, unknown> }));
        },
        async invalidateScope(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "scope.invalidate", String(input.engagement_id ?? ""));
            if (!response.ok) return response;
            return safe(async () => ({ ok: true as const, data: await store.invalidateScope({ ...input, principal: principal.id } as never) as unknown as Record<string, unknown> }));
        },
        async scopeQuery(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "scope.query", String(input.engagement_id ?? ""));
            if (!response.ok) return response;
            return safe(async () => ({ ok: true as const, data: await store.scopeQuery({ ...input, principal_id: principal.id, cursor_key_root: contentRoot } as never) as unknown as Record<string, unknown> }));
        },
        async coverageSnapshot(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "coverage.snapshot", String(input.engagement_id ?? ""));
            if (!response.ok) return response;
            return safe(async () => ({ ok: true as const, data: await store.coverageSnapshotPage({ ...input, principal_id: principal.id, cursor_key_root: contentRoot } as never) as unknown as Record<string, unknown> }));
        },
        async coverageManifestCommit(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "coverage.manifest.commit", String(input.engagement_id ?? ""));
            if (!response.ok) return response;
            return safe(async () => ({ ok: true as const, data: await store.commitCoverageManifest({ ...input, principal: principal.id } as never) as unknown as Record<string, unknown> }));
        },
        async actionAuditQuery(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "action.audit.query", String(input.engagement_id ?? ""));
            if (!response.ok) return response;
            return safe(async () => ({ ok: true as const, data: await store.actionAuditQuery({ ...input, principal_id: principal.id, cursor_key_root: contentRoot } as never) as unknown as Record<string, unknown> }));
        },
        async reportSnapshotCommit(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "report.snapshot.commit", String(input.engagement_id ?? ""));
            if (!response.ok) return response;
            return safe(async () => ({ ok: true as const, data: await store.commitReportSnapshot({ ...input, principal: principal.id } as never) as unknown as Record<string, unknown> }));
        },
        async engagementClose(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "engagement.close", String(input.engagement_id ?? ""));
            if (!response.ok) return response;
            return safe(async () => ({ ok: true as const, data: await store.closeEngagement({ ...input, principal: principal.id } as never) as unknown as Record<string, unknown> }));
        },
        async engagementReopen(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "engagement.reopen", String(input.engagement_id ?? ""));
            if (!response.ok) return response;
            return safe(async () => ({ ok: true as const, data: await store.reopenEngagement({ ...input, principal: principal.id } as never) as unknown as Record<string, unknown> }));
        },
        async artifactSessionBind(principal: Principal, input: {
            engagement_id: string;
            session_id: string;
            root: string;
            mode: "host-session" | "run-bound";
            work_run_id?: string;
            attempt_id?: string;
            generation?: number;
            owner_host?: string;
        }) {
            const reservedRoot = join(recoveryContentRoot, ".ez-buddy-recovery");
            const requestedRoot = resolve(input.root);
            if (input.session_id.startsWith("eb-recovery-") || requestedRoot === reservedRoot || requestedRoot.startsWith(reservedRoot + sep)) return error("authorization_error", "恢复命名空间与根目录为专用受保护绑定");
            const access = authorize(principal, "artifact.session.bind", input.engagement_id);
            if (!access.ok)
                return access;
            const transportSession = verifiedTransportSessions.get(principal);
            if (transportSession !== undefined && input.session_id !== transportSession)
                return error("authorization_error", "session binding must match the trusted transport session");
            if (input.mode === "run-bound" && input.owner_host !== principal.id)
                return error("authorization_error", "run-bound session owner must match the transport principal");
            return (await safe(async () => { const { root: _root, ...binding } = (await artifactStore.bind(input, principal.id)); return { ok: true as const, data: binding as unknown as Record<string, unknown> }; }));
        },
        async artifactStoreBegin(principal: Principal, input: ArtifactBeginInput) {
            if (input.session_id.startsWith("eb-recovery-")) return error("authorization_error", "恢复会话仅允许专用恢复操作写入");
            const access = authorize(principal, "artifact.store.begin", input.engagement_id);
            if (!access.ok)
                return access;
            const sessionError = checkArtifactTransportSession(principal, input.session_id);
            if (sessionError)
                return sessionError;
            return (await safe(async () => ({ ok: true as const, data: (await artifactStore.begin(input, principal.id)) })));
        },
        async artifactIngestFile(principal: Principal, input: Record<string, unknown>) {
            if (String(input.session_id).startsWith("eb-recovery-")) return error("authorization_error", "恢复会话仅允许专用恢复操作写入");
            return ingestArtifactFile(principal, input);
        },
        async artifactStoreAppend(principal: Principal, input: ArtifactAppendInput) {
            if (input.session_id.startsWith("eb-recovery-")) return error("authorization_error", "恢复会话仅允许专用恢复操作写入");
            const access = authorize(principal, "artifact.store.append", input.engagement_id);
            if (!access.ok)
                return access;
            const sessionError = checkArtifactTransportSession(principal, input.session_id);
            if (sessionError)
                return sessionError;
            return (await safe(async () => ({ ok: true as const, data: (await artifactStore.append(input, principal.id)) })));
        },
        async artifactStoreAppendBinaryStream(principal: Principal, input: ArtifactBinaryAppendStreamInput, source: AsyncIterable<Uint8Array>) {
            if (input.session_id.startsWith("eb-recovery-")) return error("authorization_error", "恢复会话仅允许专用恢复操作写入");
            const access = authorize(principal, "artifact.store.append", input.engagement_id);
            if (!access.ok)
                return access;
            const sessionError = checkArtifactTransportSession(principal, input.session_id);
            if (sessionError)
                return sessionError;
            return (await safe(async () => ({ ok: true as const, data: (await artifactStore.appendBinaryStream(input, principal.id, source)) })));
        },
        async artifactStoreCommit(principal: Principal, input: ArtifactCommitInput) {
            if (input.session_id.startsWith("eb-recovery-")) return error("authorization_error", "恢复会话仅允许专用恢复操作写入");
            const access = authorize(principal, "artifact.store.commit", input.engagement_id);
            if (!access.ok)
                return access;
            const sessionError = checkArtifactTransportSession(principal, input.session_id);
            if (sessionError)
                return sessionError;
            return (await safe(async () => ({ ok: true as const, data: publicArtifactMetadata((await artifactStore.commit(input, principal.id))) })));
        },
        async artifactMetadata(principal: Principal, input: {
            engagement_id: string;
            session_id: string;
            content_ref: string;
        }) {
            const access = authorize(principal, "artifact.metadata", input.engagement_id);
            if (!access.ok)
                return access;
            const sessionError = checkArtifactTransportSession(principal, input.session_id);
            if (sessionError)
                return sessionError;
            return (await safe(async () => ({ ok: true as const, data: (await artifactStore.metadata(input)) })));
        },
        async artifactContentRead(principal: Principal, input: {
            engagement_id: string;
            session_id: string;
            content_ref: string;
            offset?: number;
            length?: number;
            chunk_cursor?: string;
            max_response_bytes?: number;
        }) {
            const access = authorize(principal, "artifact.content.read", input.engagement_id);
            if (!access.ok)
                return access;
            const sessionError = checkArtifactTransportSession(principal, input.session_id);
            if (sessionError)
                return sessionError;
            return safe(async () => {
                const data = await readWithProcessingAuthorization(principal, input.engagement_id, input.content_ref, () => artifactStore.readBounded({ ...input, principal_id: principal.id }));
                return { ok: true as const, data };
            });
        },
        async artifactContentList(principal: Principal, input: {
            engagement_id: string;
            session_id: string;
            cursor?: string;
            page_size?: number;
            category?: string;
            media_type?: string;
            work_run_id?: string;
            include_content?: boolean;
        max_response_bytes?: number;
        }) {
            const access = authorize(principal, "artifact.content.list", input.engagement_id);
            if (!access.ok)
                return access;
            if ((input as typeof input & {
                include_content?: boolean;
            }).include_content) {
                const rawAccess = authorize(principal, "artifact.content.read", input.engagement_id);
                if (!rawAccess.ok)
                    return rawAccess;
            }
            const sessionError = checkArtifactTransportSession(principal, input.session_id);
            if (sessionError)
                return sessionError;
            return (await safe(async () => ({ ok: true as const, data: (await (input.include_content ? readWithProcessingAuthorization(principal, input.engagement_id, undefined, () => artifactStore.list({ ...input, principal_id: principal.id })) : artifactStore.list({ ...input, principal_id: principal.id }))) })));
        },
        async artifactSessionOutput(principal: Principal, input: {
            engagement_id: string;
            session_id: string;
            cursor?: string;
            execution_cursor?: string;
            page_size?: number;
            include_content?: boolean;
            max_response_bytes?: number;
            work_run_id?: string;
            attempt_id?: string;
        }) {
            const access = authorize(principal, "artifact.session.output", input.engagement_id);
            if (!access.ok)
                return access;
            if (input.include_content) {
                const rawAccess = authorize(principal, "artifact.content.read", input.engagement_id);
                if (!rawAccess.ok)
                    return rawAccess;
            }
            const sessionError = checkArtifactTransportSession(principal, input.session_id);
            if (sessionError)
                return sessionError;
            return (await safe(async () => ({ ok: true as const, data: (await (input.include_content ? readWithProcessingAuthorization(principal, input.engagement_id, undefined, () => artifactStore.output({ ...input, principal_id: principal.id })) : artifactStore.output({ ...input, principal_id: principal.id }))) })));
        },
        async historyQuery(principal: Principal, input: { engagement_id: string; session_id: string; work_run_id?: string; attempt_id?: string; kind?: "checkpoint" | "action" | "result" | "error"; cursor?: string; page_size?: number }) {
            const access = authorize(principal, "history.query", input.engagement_id); if (!access.ok) return access;
            return safe(async () => ({ ok: true as const, data: await store.executionHistoryPage({ ...input, principal_id: principal.id, cursor_key_root: contentRoot }) as unknown as Record<string, unknown> }));
        },
        async artifactSearch(principal: Principal, input: { engagement_id: string; session_id: string; query: string; work_run_id?: string; attempt_id?: string; cursor?: string; page_size?: number; max_response_bytes?: number }) {
            const access = authorize(principal, "artifact.search", input.engagement_id); if (!access.ok) return access;
            return safe(async () => ({ ok: true as const, data: await artifactStore.searchHistory({ ...input, principal_id: principal.id }) }));
        },
        async artifactHistoryRead(principal: Principal, input: { engagement_id: string; session_id: string; content_ref: string; offset?: number; length?: number; chunk_cursor?: string; max_response_bytes?: number }) {
            const access = authorize(principal, "artifact.history.read", input.engagement_id); if (!access.ok) return access;
            return safe(async () => ({ ok: true as const, data: await artifactStore.readHistory({ ...input, principal_id: principal.id }) }));
        },
        async buildContext(principal: Principal, input: {
            engagement_id: string;
            budget?: number;
            include_candidates?: boolean;
            work_item_id?: string;
            worker_role?: string;
            policy_version?: string;
            read_seq?: number;
            cursor?: string;
            filters?: Record<string, unknown>;
            ordering?: string;
            checkpoint?: Record<string, unknown>;
            resume_from_seq?: number;
            pending_actions?: Array<Record<string, unknown>>;
        }) {
            const response = authorize(principal, "context.build", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await buildContextPack(store, input.engagement_id, input.budget ?? 4000, { includeCandidates: Boolean(input.include_candidates), principalId: principal.id, workItemId: input.work_item_id, workerRole: input.worker_role, policyVersion: input.policy_version, readSeq: input.read_seq, cursor: input.cursor, filters: input.filters, ordering: input.ordering, checkpoint: input.checkpoint, resumeFromSeq: input.resume_from_seq, pendingActions: input.pending_actions, cursorKeyRoot: contentRoot } as never)) })));
        },
        async query(principal: Principal, input: {
            engagement_id: string;
            as_of?: number;
            trust_level?: TrustLevel;
            include_candidates?: boolean;
            cursor?: string;
            page_size?: number;
            kind?: string;
        }) {
            const response = authorize(principal, "query", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => { const page = (await store.recordsPage({ ...input, principal_id: principal.id, cursor_key_root: contentRoot, trust_level: principal.role === "model" ? undefined : input.trust_level, include_candidates: principal.role === "model" ? false : input.include_candidates })); return { ok: true as const, data: principal.role === "model" ? { ...page, records: page.records.map(sanitizeModelRecord) } : page }; }));
        },
        async submitProposal(principal: Principal, input: ProposalEnvelope & {
            work_run_id?: string;
            generation?: number;
            idempotency_key?: string;
        }) {
            const response = authorize(principal, "proposal.submit", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const allowed = new Set(["engagement_id", "subject_type", "expected_version", "proposal_id", "client_request_id", "target_id", "subject_ref", "content", "work_run_id", "generation", "idempotency_key", "contract_version"]);
                if (Object.keys(input).some((field) => !allowed.has(field)))
                    return error("validation_error", "proposal envelope contains unsupported fields");
                const { work_run_id, generation, idempotency_key, contract_version: _contractVersion, ...envelope } = input as typeof input & {
                    contract_version?: string;
                };
                validateProposalEnvelope(envelope);
                const sessionError = await checkHostTransportSession(store, principal, input.engagement_id, {
                    work_run_id: work_run_id ?? (typeof input.content.work_run_ref === "string" ? input.content.work_run_ref : undefined),
                    generation: generation ?? (typeof input.content.generation === "number" ? input.content.generation : undefined),
                    content: input.content as Record<string, unknown>,
                    request: input as unknown as Record<string, unknown>,
                });
                if (sessionError)
                    return sessionError;
                const content = { ...input.content, provenance: { ...(input.content.provenance ?? {}), host_id: principal.id, producer_id: principal.id, source_kind: principal.role === "model" ? "model" : "host" } } as ProposalCandidate;
                const attribution = await hostTransportAttribution(store, principal, input.engagement_id, work_run_id ?? (typeof content.work_run_ref === "string" ? content.work_run_ref : undefined), generation ?? (typeof content.generation === "number" ? content.generation : undefined));
                return { ok: true as const, data: (await store.submitProposal({ ...envelope, content }, { idempotencyKey: idempotency_key, operation: "proposal.submit", principal: principal.id, engagement_id: input.engagement_id, workRunId: work_run_id ?? (typeof content.work_run_ref === "string" ? content.work_run_ref : undefined), attemptId: attribution?.attempt_id ?? (typeof content.attempt_ref === "string" ? content.attempt_ref : undefined), sessionId: attribution?.session_id, generation: generation ?? (typeof content.generation === "number" ? content.generation : undefined), principalRole: principal.role })) as unknown as Record<string, unknown> };
            }));
        },
        async captureObservation(principal: Principal, input: {
            engagement_id: string;
            observation?: ProposalCandidate;
            subject_type?: string;
            expected_version?: number;
            target_id?: string;
            content?: ProposalCandidate;
            work_run_id?: string;
            generation?: number;
        }) {
            const response = authorize(principal, "capture.observation", input.engagement_id);
            if (!response.ok)
                return response;
            const sessionError = await checkHostTransportSession(store, principal, input.engagement_id, { work_run_id: input.work_run_id, generation: input.generation, content: input.observation ?? input.content as Record<string, unknown>, request: input as unknown as Record<string, unknown> });
            if (sessionError)
                return sessionError;
            const content = input.observation ?? input.content;
            if (!content || typeof content !== "object")
                return error("validation_error", "observation is required");
            return (await api.submitProposal(principal, {
                engagement_id: input.engagement_id,
                subject_type: input.subject_type ?? "observation",
                expected_version: input.expected_version ?? 0,
                target_id: input.target_id,
                content,
                work_run_id: input.work_run_id,
                generation: input.generation,
            }));
        },
        async submitReview(principal: Principal, input: {
            engagement_id: string;
            proposal_id: string;
            reviewer_id: string;
            reviewer_kind: "reviewer";
            input_hash: string;
            verdict: "pass" | "reject" | "needs_evidence" | "defer";
            policy_digest: string;
            evidence_snapshot_hash?: string;
            rubric_hash?: string;
            limitations?: string[];
            idempotency_key?: string;
            reviewer_capability?: "deterministic" | "model" | "human";
            reviewer_model?: string;
            prompt_digest?: string;
            ruleset_digest?: string;
        }) {
            const response = authorize(principal, "review.submit", input.engagement_id);
            if (!response.ok)
                return response;
            if (input.reviewer_id !== principal.id || input.reviewer_kind !== "reviewer")
                return error("authorization_error", "reviewer identity is bound to the authenticated principal");
            if (["reviewer_capability", "reviewer_model", "prompt_digest", "ruleset_digest"].some((field) => Object.prototype.hasOwnProperty.call(input, field)))
                return error("authorization_error", "reviewer attestation is assigned by the authenticated transport");
            return (await safe(async () => {
                const proposal = (await store.proposals(input.engagement_id)).find((item) => item.id === input.proposal_id);
                if (!proposal)
                    return error("conflict", "proposal not found in this engagement");
                const attestation = verifiedReviewerAttestations.get(principal);
                return { ok: true as const, data: (await store.submitReview({ proposal_id: input.proposal_id, reviewer_id: principal.id, reviewer_kind: "reviewer", input_hash: input.input_hash, verdict: input.verdict, policy_digest: input.policy_digest, evidence_snapshot_hash: input.evidence_snapshot_hash, rubric_hash: input.rubric_hash, limitations: input.limitations, idempotencyKey: input.idempotency_key, principal: principal.id, reviewer_capability: attestation?.capability ?? "model", reviewer_model: attestation?.model, prompt_digest: attestation?.prompt_digest, ruleset_digest: attestation?.ruleset_digest })) };
            }));
        },
        async reviewPack(principal: Principal, input: { engagement_id: string; proposal_id: string }) {
            const response = authorize(principal, "review.pack", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: await store.reviewPack(input.engagement_id, input.proposal_id) })));
        },
        async admitProposal(principal: Principal, input: {
            engagement_id: string;
            proposal_id: string;
            policy_digest: string;
            expected_version: number;
            idempotency_key?: string;
        }) {
            const response = authorize(principal, "admission.evaluate", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                if (!(await store.proposals(input.engagement_id)).some((item) => item.id === input.proposal_id))
                    return error("conflict", "proposal not found in this engagement");
                if (!Number.isInteger(input.expected_version) || input.expected_version < 0 || !/^sha256:[a-f0-9]{64}$/.test(input.policy_digest))
                    return error("validation_error", "admission requires expected_version and a policy digest");
                const result = (await store.admitProposal(input.proposal_id, input.policy_digest, { expectedBaseVersion: input.expected_version, idempotencyKey: input.idempotency_key, operation: "admission.evaluate", principal: principal.id, engagement_id: input.engagement_id }));
                return { ok: true as const, data: result as unknown as Record<string, unknown> };
            }));
        },
        async promoteFinding(principal: Principal, input: PromotionL2) {
            const response = authorize(principal, "admission.promote_l2", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const validate = schemaValidator.compile({ $defs: coreSchema.$defs, $ref: "#/$defs/promotionL2" });
                if (!validate(input))
                    return error("validation_error", "invalid L2 promotion request");
                if (!(await store.proposals(input.engagement_id)).some((proposal) => proposal.id === input.proposal_id))
                    return error("conflict", "proposal not found in this engagement");
                const result = (await store.promoteFinding(input.proposal_id, { expectedBaseVersion: input.expected_version, policyDigest: input.policy_digest, targetId: input.target_id, inputHash: input.input_hash, evidenceSnapshotHash: input.evidence_snapshot_hash, reviewRefs: input.review_refs, idempotencyKey: input.idempotency_key, principal: principal.id }));
                if (!result.ok)
                    return error("validation_error", result.reason ?? "L2 policy gates rejected promotion");
                return { ok: true as const, data: result as unknown as Record<string, unknown> };
            }));
        },
        async listProposals(principal: Principal, input: {
            engagement_id: string;
            cursor?: string;
            page_size?: number;
        }) {
            const response = authorize(principal, "proposal.list", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.proposalsPage({ ...input, principal_id: principal.id, cursor_key_root: contentRoot })) })));
        },
        async workQuery(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "work.query", typeof input.engagement_id === "string" ? input.engagement_id : undefined);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const allowed = new Set(["engagement_id", "resource_refs", "status", "include_active_runs", "page_size", "cursor", "contract_version"]);
                if (Object.keys(input).some((field) => !allowed.has(field)))
                    return error("validation_error", "work query contains unsupported fields");
                const engagementId = String(input.engagement_id);
                const statuses = ["queued", "claimed", "in_progress", "checkpointed", "blocked", "completed", "failed", "cancelled", "lost"];
                const stringList = (value: unknown, name: string, bound: number, vocabulary?: readonly string[]): string[] | undefined => {
                    if (value === undefined)
                        return undefined;
                    if (!Array.isArray(value) || value.length === 0 || value.length > bound || value.some((item) => typeof item !== "string"))
                        throw new ContractValidationError("validation_error", `${name} must be a non-empty string array of at most ${bound} items`);
                    if (vocabulary && value.some((item) => !vocabulary.includes(item)))
                        throw new ContractValidationError("validation_error", `${name} contains an unsupported work status`);
                    return value as string[];
                };
                const resourceRefs = stringList(input.resource_refs, "resource_refs", 16);
                resourceRefs?.forEach((ref) => {
                    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ref))
                        throw new ContractValidationError("validation_error", "resource_refs entries must be record ids");
                });
                const status = stringList(input.status, "status", 9, statuses);
                if (input.include_active_runs !== undefined && typeof input.include_active_runs !== "boolean")
                    throw new ContractValidationError("validation_error", "include_active_runs must be a boolean");
                if (input.page_size !== undefined && (!Number.isSafeInteger(input.page_size) || (input.page_size as number) < 1 || (input.page_size as number) > 200))
                    throw new ContractValidationError("validation_error", "page_size must be an integer between 1 and 200");
                if (input.cursor !== undefined && (typeof input.cursor !== "string" || input.cursor.length > 4096))
                    throw new ContractValidationError("validation_error", "cursor must be a bounded string");
                const page = (await store.workItemsPage({
                    engagement_id: engagementId,
                    principal_id: principal.id,
                    cursor_key_root: contentRoot,
                    ...(input.cursor === undefined ? {} : { cursor: input.cursor as string }),
                    ...(input.page_size === undefined ? {} : { page_size: input.page_size as number }),
                    ...(resourceRefs === undefined ? {} : { resource_refs: resourceRefs }),
                    ...(status === undefined ? {} : { status }),
                    include_active_runs: input.include_active_runs === true,
                }));
                return {
                    ok: true as const,
                    data: {
                        engagement_id: engagementId,
                        items: principal.role === "model" ? page.items.map(projectModelWorkItem) : page.items,
                        has_more: page.has_more,
                        ...(page.next_cursor === undefined ? {} : { next_cursor: page.next_cursor }),
                        read_seq: page.read_seq,
                        scan_stats: { scanned_rows: page.scanned_rows, returned_rows: page.returned_rows },
                    },
                };
            }));
        },
        async coverageGate(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "coverage.gate", typeof input.engagement_id === "string" ? input.engagement_id : undefined);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const allowed = new Set(["engagement_id", "as_of", "resource_refs", "manifest_ref", "manifest_digest", "scope_revision_ref", "policy_digest", "test_category", "contract_version"]);
                if (Object.keys(input).some((field) => !allowed.has(field)))
                    return error("validation_error", "coverage gate contains unsupported fields");
                const engagementId = String(input.engagement_id);
                const options = Object.fromEntries(Object.entries(input).filter(([key]) => key !== "engagement_id" && key !== "contract_version"));
                const snapshot = await coverageGateSnapshot(store, engagementId, options as never);
                return {
                    ok: true as const,
                    data: snapshot,
                };
            }));
        },
        async coverageRecord(principal: Principal, input: CoverageCellInput & {
            cell_id?: string;
            expected_version: number;
            idempotency_key?: string;
        }) {
            const response = authorize(principal, "coverage.record", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const request = input as unknown as Record<string, unknown>;
                const allowed = new Set([
                    "engagement_id", "cell_id", "expected_version", "resource_ref", "resource_revision_ref", "scope_revision_ref", "policy_digest", "test_category",
                    "identity_ref", "operation", "parameter", "conditions", "status", "tested_at", "limitations", "evidence_refs",
                    "control_observation_ref", "origin_reached", "external_result_state", "role", "tenant_ref", "path",
                    "network_condition", "method", "not_applicable_reason", "counter_evidence_refs", "idempotency_key", "contract_version",
                ]);
                if (Object.keys(request).some((field) => !allowed.has(field)))
                    throw new ContractValidationError("validation_error", "coverage record contains unsupported fields");
                if (!Number.isSafeInteger(input.expected_version) || input.expected_version < 0)
                    throw new ContractValidationError("validation_error", "expected_version must be a non-negative safe integer");
                if (input.expected_version === 0 && input.cell_id !== undefined)
                    throw new ContractValidationError("validation_error", "cell_id is assigned by Core for a new coverage cell");
                if (input.expected_version > 0 && (typeof input.cell_id !== "string" || !UUID_V7_PATTERN.test(input.cell_id)))
                    throw new ContractValidationError("validation_error", "updates require a UUIDv7 cell_id");
                const { cell_id, expected_version, idempotency_key, contract_version: _contractVersion, ...cellInput } = input as CoverageCellInput & { cell_id?: string; expected_version: number; idempotency_key?: string; contract_version?: string };
                validateCoverageCellInput(cellInput);
                const existing = cell_id ? await store.get(cell_id) : undefined;
                if (cell_id && (!existing || existing.kind !== "coverage" || existing.engagement_id !== input.engagement_id))
                    throw new ContractValidationError("conflict", "coverage cell not found in this engagement");
                const normalizedInput = {
                    ...cellInput,
                    conditions: [...new Set(cellInput.conditions ?? [])].sort(),
                    evidence_refs: [...(cellInput.evidence_refs ?? [])],
                    counter_evidence_refs: [...(cellInput.counter_evidence_refs ?? [])],
                };
                if (!existing) {
                    const result = await store.createRecord({
                        ...normalizedInput,
                        schema_version: SCHEMA_VERSION,
                        kind: "coverage",
                        provenance: { host_id: principal.id, producer_id: principal.id, source_kind: "host" },
                    }, "L1", idempotency_key, { operation: "coverage.record", principal: principal.id, engagement_id: input.engagement_id });
                    return { ok: true as const, data: result as unknown as Record<string, unknown> };
                }
                const update = {
                    ...Object.fromEntries(Object.entries(existing).filter(([field]) => !["version", "trust_level", "display_id", "commit_seq"].includes(field))),
                    ...normalizedInput,
                    id: existing.id,
                    kind: "coverage",
                    schema_version: SCHEMA_VERSION,
                } as CanonicalRecord;
                const result = await store.commit(update, "L1", idempotency_key, { operation: "coverage.record", principal: principal.id, engagement_id: input.engagement_id }, false, expected_version);
                return { ok: true as const, data: result as unknown as Record<string, unknown> };
            }));
        },
        async coverageQuery(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "coverage.query", typeof input.engagement_id === "string" ? input.engagement_id : undefined);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const allowed = new Set(["engagement_id", "resource_ref", "test_category", "status", "include_candidates", "page_size", "cursor", "contract_version"]);
                if (Object.keys(input).some((field) => !allowed.has(field)))
                    return error("validation_error", "coverage query contains unsupported fields");
                const engagementId = String(input.engagement_id);
                const statuses = ["not_tested", "queued", "in_progress", "tested_no_observation", "positive", "inconclusive", "blocked", "blocked_by_control", "not_applicable"];
                if (input.resource_ref !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(input.resource_ref)))
                    throw new ContractValidationError("validation_error", "resource_ref must be a record id");
                if (input.test_category !== undefined && (typeof input.test_category !== "string" || input.test_category.length > 128))
                    throw new ContractValidationError("validation_error", "test_category must be a bounded string");
                if (input.status !== undefined && (typeof input.status !== "string" || !statuses.includes(input.status)))
                    throw new ContractValidationError("validation_error", "status contains an unsupported coverage status");
                if (input.include_candidates !== undefined && typeof input.include_candidates !== "boolean")
                    throw new ContractValidationError("validation_error", "include_candidates must be a boolean");
                if (input.page_size !== undefined && (!Number.isSafeInteger(input.page_size) || (input.page_size as number) < 1 || (input.page_size as number) > 200))
                    throw new ContractValidationError("validation_error", "page_size must be an integer between 1 and 200");
                if (input.cursor !== undefined && (typeof input.cursor !== "string" || input.cursor.length > 4096))
                    throw new ContractValidationError("validation_error", "cursor must be a bounded string");
                const page = (await store.coverageCellsPage({
                    engagement_id: engagementId,
                    principal_id: principal.id,
                    cursor_key_root: contentRoot,
                    ...(input.cursor === undefined ? {} : { cursor: input.cursor as string }),
                    ...(input.page_size === undefined ? {} : { page_size: input.page_size as number }),
                    ...(input.resource_ref === undefined ? {} : { resource_ref: String(input.resource_ref) }),
                    ...(input.test_category === undefined ? {} : { test_category: input.test_category as string }),
                    ...(input.status === undefined ? {} : { status: input.status as string }),
                    // 模型主体永不接收候选 cell；host/operator 显式请求才包含。
                    include_candidates: principal.role === "model" ? false : input.include_candidates === true,
                }));
                return {
                    ok: true as const,
                    data: {
                        engagement_id: engagementId,
                        cells: page.cells,
                        has_more: page.has_more,
                        ...(page.next_cursor === undefined ? {} : { next_cursor: page.next_cursor }),
                        read_seq: page.read_seq,
                        scan_stats: { scanned_rows: page.scanned_rows, returned_rows: page.returned_rows },
                    },
                };
            }));
        },
        async workClaim(principal: Principal, input: {
            engagement_id: string;
            work_item_id: string;
            host_id: string;
            agent_id: string;
            ttl_ms?: number;
            task_session_ref?: string;
        }) {
            const response = authorize(principal, "work.claim", input.engagement_id);
            if (!response.ok)
                return response;
            const sessionId = verifiedTransportSessions.get(principal);
            if (input.task_session_ref !== undefined && input.task_session_ref !== sessionId)
                return error("authorization_error", "task session association is assigned by the trusted transport");
            return (await safe(async () => ({ ok: true as const, data: (await store.claimWorkRun({ ...input, task_session_ref: sessionId, host_id: principal.id })) })));
        },
        async workRenew(principal: Principal, input: {
            engagement_id: string;
            work_run_id: string;
            generation: number;
            ttl_ms?: number;
        }) {
            const response = authorize(principal, "work.renew", input.engagement_id);
            if (!response.ok)
                return response;
            const run = await store.getWorkRun(input.work_run_id);
            if (!run || run.engagement_id !== input.engagement_id)
                return error("conflict", "work run not found in this engagement");
            return (await safe(async () => ({ ok: true as const, data: (await store.renewWorkRun(input.work_run_id, input.generation, principal.id, input.ttl_ms)) })));
        },
        async workReclaim(principal: Principal, input: {
            engagement_id: string;
            work_run_id: string;
            agent_id: string;
            ttl_ms?: number;
        }) {
            const response = authorize(principal, "work.reclaim", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const run = (await store.getWorkRun(input.work_run_id));
                if (!run || run.engagement_id !== input.engagement_id)
                    return error("conflict", "work run not found");
                return { ok: true as const, data: (await store.reclaimWorkRun(input.work_run_id, principal.id, input.agent_id, input.ttl_ms)) };
            }));
        },
        async workTransition(principal: Principal, input: {
            engagement_id: string;
            work_run_id: string;
            generation: number;
            status: "running" | "checkpointed" | "blocked" | "completed" | "failed" | "cancelled";
            idempotency_key?: string;
        }) {
            const response = authorize(principal, "work.transition", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const request = input as Record<string, unknown>;
                const allowed = new Set(["engagement_id", "work_run_id", "generation", "status", "idempotency_key", "contract_version"]);
                if (Object.keys(request).some((field) => !allowed.has(field)))
                    return error("validation_error", "work transition contains unsupported fields");
                if (typeof input.work_run_id !== "string" || !UUID_V7_PATTERN.test(input.work_run_id))
                    return error("validation_error", "work_run_id must be a UUIDv7");
                if (!Number.isSafeInteger(input.generation) || input.generation < 1)
                    return error("validation_error", "generation must be a positive safe integer");
                if (!["running", "checkpointed", "blocked", "completed", "failed", "cancelled"].includes(input.status))
                    return error("validation_error", "status is not a legal WorkRun transition target");
                if (input.idempotency_key !== undefined && (typeof input.idempotency_key !== "string" || !input.idempotency_key.trim() || input.idempotency_key.length > 256))
                    return error("validation_error", "idempotency_key must be a non-empty string of at most 256 characters");
                return {
                    ok: true as const,
                    data: await store.transitionWorkRun(input.work_run_id, input.generation, principal.id, input.status, {
                        engagement_id: input.engagement_id,
                        idempotency_key: input.idempotency_key,
                    }),
                };
            }));
        },
        async auditReconcile(principal: Principal, input: {
            action?: "preview" | "replay" | "rebuild" | "reconcile";
        } = {}) {
            const response = authorize(principal, "audit.reconcile");
            if (!response.ok)
                return response;
            return (await safe<Record<string, unknown>>(async () => {
                if (input.action !== undefined && !["preview", "replay", "rebuild", "reconcile"].includes(input.action))
                    return error("validation_error", "audit reconcile action must be preview, replay, rebuild, or reconcile");
                if (input.action === "preview")
                    return { ok: true as const, data: (await store.maintenanceRead(async () => ({ ...(await store.previewRecovery()), artifacts: (await artifactStore.reconcile({ read_only: true })) }))) };
                const source = (await store.maintenanceRead((watermarks) => watermarks));
                const result = input.action ? (await store.reconcileDerived(input.action)) : { applied: (await store.consumeOutbox()) };
                const artifacts = input.action === "reconcile" || !input.action ? (await artifactStore.reconcile()) : undefined;
                return { ok: true as const, data: (await store.maintenanceRead((watermarks) => ({ ...result, artifacts, source_read_seq: source.read_seq, read_seq: watermarks.read_seq, watermarks: { committed_seq: watermarks.committed_seq, projected_seq: watermarks.projected_seq } }))) };
            }));
        },
        async errorReport(principal: Principal, input: {
            engagement_id: string;
            work_run_id?: string;
            generation?: number;
            error_ref?: string;
            message?: string;
        }) {
            const response = authorize(principal, "error.report", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.recordHostError({ ...input, host_id: principal.id })) })));
        },
        async checkpointPropose(principal: Principal, input: {
            engagement_id: string;
            work_run_id: string;
            generation: number;
            checkpoint: Record<string, unknown>;
        }) {
            const response = authorize(principal, "checkpoint.propose", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const sessionError = await checkHostTransportSession(store, principal, input.engagement_id, { work_run_id: input.work_run_id, generation: input.generation, request: input as unknown as Record<string, unknown> });
                if (sessionError)
                    return sessionError;
                if (!Number.isInteger(input.generation) || input.generation < 1)
                    return error("validation_error", "current generation is required");
                const run = (await store.getWorkRun(input.work_run_id));
                if (!run || run.engagement_id !== input.engagement_id)
                    return error("conflict", "work run not found");
                if (containsCheckpointReasoning(input.checkpoint))
                    return error("validation_error", "checkpoint proposal cannot contain hidden reasoning");
                const workItem = (await store.get(String(run.work_item_id)));
                if (!workItem || workItem.engagement_id !== input.engagement_id)
                    return error("conflict", "WorkItem is unavailable");
                const content = {
                    ...input.checkpoint,
                    id: uuidv7(),
                    schema_version: SCHEMA_VERSION,
                    engagement_id: input.engagement_id,
                    created_at: new Date().toISOString(),
                    provenance: { host_id: String((run.owner as Record<string, unknown>).host_id), producer_id: principal.id, source_kind: "worker" },
                    kind: "checkpoint",
                    work_item_ref: run.work_item_id,
                    work_run_ref: input.work_run_id,
                    attempt_ref: run.attempt_ref,
                    generation: input.generation,
                    scope_ref: run.scope_ref,
                    target_version: run.target_version,
                    work_item_version: run.work_item_version,
                    scope_version: run.scope_version,
                    owner: run.owner,
                    lease_expires_at: run.lease_expires_at,
                } as CanonicalRecord;
                validateContract("checkpoint", content);
                const { id: _id, ...candidate } = content;
                return { ok: true as const, data: (await store.submitProposal({ engagement_id: input.engagement_id, subject_type: "checkpoint", expected_version: 0, content: candidate as ProposalCandidate }, { operation: "checkpoint.propose", principal: principal.id, engagement_id: input.engagement_id, workRunId: input.work_run_id, generation: input.generation, principalRole: principal.role })) as unknown as Record<string, unknown> };
            }));
        },
        async checkpointCommit(principal: Principal, input: {
            engagement_id: string;
            work_run_id: string;
            host_id: string;
            generation: number;
            checkpoint: Record<string, unknown>;
        }) {
            const response = authorize(principal, "checkpoint.commit", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const sessionError = await checkHostTransportSession(store, principal, input.engagement_id, { work_run_id: input.work_run_id, generation: input.generation, request: input as unknown as Record<string, unknown> });
                if (sessionError)
                    return sessionError;
                return { ok: true as const, data: (await store.commitCheckpoint(input.work_run_id, input.generation, principal.id, input.checkpoint)) };
            }));
        },
        async actionRecommend(principal: Principal, input: {
            engagement_id: string;
            work_run_id?: string;
            generation?: number;
            target: string;
            method: string;
            rationale: string;
            uncertainty?: string;
            scope?: string;
            scope_revision_ref?: string;
            policy_digest?: string;
            constraints?: string[];
            limitations?: string[];
            memory_refs?: string[];
            evidence_refs?: string[];
        }) {
            const response = authorize(principal, "action.recommend", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const allowed = new Set(["engagement_id", "work_run_id", "generation", "target", "method", "rationale", "uncertainty", "scope", "scope_revision_ref", "policy_digest", "constraints", "limitations", "memory_refs", "evidence_refs"]);
                if (Object.keys(input as unknown as Record<string, unknown>).some((key) => !allowed.has(key)))
                    return error("validation_error", "action recommendation contains unsupported fields");
                if (![input.target, input.method, input.rationale].every((value) => typeof value === "string" && value.trim().length > 0))
                    return error("validation_error", "target, method and rationale are required");
                for (const field of ["constraints", "limitations", "memory_refs", "evidence_refs"] as const) {
                    if (input[field] !== undefined && (!Array.isArray(input[field]) || input[field]!.some((value) => typeof value !== "string")))
                        return error("validation_error", `${field} must be a string array`);
                }
                const sessionError = await checkHostTransportSession(store, principal, input.engagement_id, { work_run_id: input.work_run_id, generation: input.generation, request: input as unknown as Record<string, unknown> });
                if (sessionError)
                    return sessionError;
                const run = input.work_run_id ? (await store.getWorkRun(input.work_run_id)) : undefined;
                if (input.work_run_id && (!run || run.engagement_id !== input.engagement_id))
                    return error("conflict", "work run not found");
                if (input.work_run_id && (!Number.isInteger(input.generation) || input.generation !== run!.generation))
                    return error("stale_version", "action recommendation requires the active generation");
                const workRunId = typeof run?.run_id === "string" ? run.run_id : undefined;
                const generation = typeof run?.generation === "number" ? run.generation : undefined;
                const content = {
                    id: uuidv7(), engagement_id: input.engagement_id, kind: "action_intent", status: "recommended",
                    target: input.target, method: input.method, rationale: input.rationale, uncertainty: input.uncertainty, scope: input.scope ?? input.engagement_id,
                    scope_revision_ref: input.scope_revision_ref ?? (typeof run?.scope_revision_ref === "string" ? run.scope_revision_ref : undefined), policy_digest: input.policy_digest ?? (typeof run?.policy_digest === "string" ? run.policy_digest : undefined),
                    constraints: input.constraints ?? [], limitations: input.limitations ?? [], memory_refs: input.memory_refs ?? [], evidence_refs: input.evidence_refs ?? [],
                    work_run_ref: workRunId, attempt_ref: run?.attempt_ref, generation,
                } as CanonicalRecord;
                if (run) {
                    const action = (await store.recordActionIntent({ action_id: content.id, run_id: workRunId!, generation: generation!, mode: "llm_recommend", target: input.target, method: input.method, rationale: input.rationale, uncertainty: input.uncertainty, scope: input.scope ?? input.engagement_id, scope_revision_ref: input.scope_revision_ref ?? (typeof run?.scope_revision_ref === "string" ? run.scope_revision_ref : undefined), policy_digest: input.policy_digest ?? (typeof run?.policy_digest === "string" ? run.policy_digest : undefined), constraints: input.constraints ?? [], limitations: input.limitations ?? [], memory_refs: input.memory_refs ?? [], evidence_refs: input.evidence_refs ?? [], status: "recommended", host_id: principal.id, actor_role: principal.role === "model" ? "model" : "host" }));
                    return { ok: true as const, data: { recommendation_id: action.action_id, target: input.target, method: input.method, rationale: input.rationale, uncertainty: input.uncertainty, scope: input.scope ?? input.engagement_id, constraints: input.constraints ?? [], limitations: input.limitations ?? [], memory_refs: input.memory_refs ?? [], evidence_refs: input.evidence_refs ?? [] } };
                }
                const { id: _id, ...candidate } = content;
                const proposal = (await store.submitProposal({ engagement_id: input.engagement_id, subject_type: "action_recommendation", expected_version: 0, content: { schema_version: SCHEMA_VERSION, ...candidate } as ProposalCandidate }, {
                    operation: "action.recommend", principal: principal.id, engagement_id: input.engagement_id,
                    workRunId, generation, principalRole: principal.role,
                }));
                return { ok: true as const, data: { recommendation_id: proposal.id, target: input.target, method: input.method, rationale: input.rationale, uncertainty: input.uncertainty, scope: input.scope ?? input.engagement_id, constraints: input.constraints ?? [], limitations: input.limitations ?? [], memory_refs: input.memory_refs ?? [], evidence_refs: input.evidence_refs ?? [] } };
            }));
        },
        async actionHostDecision(principal: Principal, input: {
            engagement_id: string;
            work_run_id: string;
            action_id: string;
            generation: number;
            mode: "llm_recommend" | "authorized_autonomous" | "host_hitl";
            host_decision_ref?: string;
            status: "authorized" | "denied";
        }) {
            const response = authorize(principal, "action.host-decision", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const sessionError = await checkHostTransportSession(store, principal, input.engagement_id, { work_run_id: input.work_run_id, generation: input.generation, request: input as unknown as Record<string, unknown> });
                if (sessionError)
                    return sessionError;
                const { action_id, work_run_id, generation, mode, status, host_decision_ref } = input;
                return { ok: true as const, data: await store.recordActionIntent({ action_id, run_id: work_run_id, generation, mode, status, host_decision_ref, host_id: principal.id }) };
            }));
        },
        async actionHostResult(principal: Principal, input: {
            engagement_id: string;
            work_run_id: string;
            action_id: string;
            generation: number;
            mode: "llm_recommend" | "authorized_autonomous" | "host_hitl";
            status: "executed" | "failed" | "unknown";
            result_ref?: string;
            host_decision_ref?: string;
            network_provenance?: ActionNetworkProvenance;
            scope_revision_ref?: string;
            policy_digest?: string;
        }) {
            const response = authorize(principal, "action.host-result", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const { engagement_id, action_id, work_run_id, generation, mode, status, result_ref, host_decision_ref, network_provenance, scope_revision_ref, policy_digest } = input;
                const currentRun = await store.getWorkRun(work_run_id);
                if (currentRun?.engagement_id === engagement_id && generation < Number(currentRun.generation)) {
                    return { ok: true as const, data: await store.recordLateResult({ engagement_id, action_id, work_run_id, generation, status, result_ref, network_provenance, host_id: principal.id }) };
                }
                const sessionError = await checkHostTransportSession(store, principal, engagement_id, { work_run_id, generation, request: input as unknown as Record<string, unknown> });
                if (sessionError)
                    return sessionError;
                return { ok: true as const, data: await store.recordActionIntent({ action_id, run_id: work_run_id, generation, mode, status, result_ref, host_decision_ref, network_provenance, scope_revision_ref, policy_digest, host_id: principal.id }) };
            }));
        },
        async actionReconcile(principal: Principal, input: {
            engagement_id: string;
            work_run_id: string;
            action_id: string;
            generation: number;
            result_ref: string;
            status: "executed" | "failed";
        }) {
            const response = authorize(principal, "action.reconcile", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => {
                const sessionError = await checkHostTransportSession(store, principal, input.engagement_id, { work_run_id: input.work_run_id, generation: input.generation, request: input as unknown as Record<string, unknown> });
                if (sessionError)
                    return sessionError;
                return { ok: true as const, data: (await store.reconcileAction(input.work_run_id, input.generation, input.result_ref, input.status, input.action_id, principal.id)) };
            }));
        },
        async observeControl(principal: Principal, input: ControlObservationInput) {
            const response = authorize(principal, "control.observe", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await createControlObservation(store, input)) as unknown as Record<string, unknown> })));
        },
        async observeAccess(principal: Principal, input: AccessDecisionObservationInput) {
            const response = authorize(principal, "access.observe", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await createAccessDecisionObservation(store, input)) as unknown as Record<string, unknown> })));
        },
        async controlList(principal: Principal, input: {
            engagement_id: string;
        }) {
            const response = authorize(principal, "control.list", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.snapshot(input.engagement_id, { includeCandidates: true })).records.filter((record) => ["protective_control", "control_observation", "access_decision_observation"].includes(String(record.kind))) as Array<Record<string, unknown>> })));
        },
        async hostState(principal: Principal, input: { engagement_id: string; limit?: number }) {
            const response = authorize(principal, "host.state", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.hostStateView(input.engagement_id, input.limit)) })));
        },
        async resume(principal: Principal, input: {
            engagement_id: string;
            work_run_id: string;
            host_id: string;
        }) {
            const response = authorize(principal, "work.resume", input.engagement_id);
            if (!response.ok)
                return response;
            const run = await store.getWorkRun(input.work_run_id);
            if (!run || run.engagement_id !== input.engagement_id)
                return error("conflict", "work run not found in this engagement");
            return (await safe(async () => ({ ok: true as const, data: (await store.resumePacket(input.work_run_id, principal.id)) })));
        },
        async auditVerify(principal: Principal) {
            const response = authorize(principal, "audit.verify");
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.verifyAudit()) })));
        },
        async auditDoctor(principal: Principal) {
            const response = authorize(principal, "audit.doctor");
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.maintenanceRead(async () => ({ ...(await store.doctor()), artifacts: (await artifactStore.reconcile({ read_only: true })) }))) as unknown as Record<string, unknown> })));
        },
        async snapshotExport(principal: Principal, input: {
            engagement_id: string;
            as_of?: number;
        }) {
            const response = authorize(principal, "snapshot.export", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.exportSnapshot(input.engagement_id, input.as_of)) as unknown as Record<string, unknown> })));
        },
        async snapshotImport(principal: Principal, input: {
            engagement_id: string;
            snapshot: unknown;
        }) {
            return error("unsupported_capability", "public snapshot import is unsupported; use isolated backend backup/restore", "evolve-engagement-memory");
        },
        async adapterStatus(principal: Principal) {
            const response = authorize(principal, "adapter.status");
            if (!response.ok)
                return response;
            const configured = readAdapterConfig().adapters;
            const adapters = (["pi", "deepseek-harness", "hermes"] as const).map((host) => {
                const manifest = TARIC_COMPATIBILITY_MANIFEST.hosts[host];
                const capabilityId = host === "pi" ? "pi_native_adapter" : host === "deepseek-harness" ? "deepseek_native_adapter" : "hermes_native_adapter";
                const manifestCapability = TARIC_COMPATIBILITY_MANIFEST.capabilities.find((capability) => capability.id === capabilityId);
                const entry = configured && typeof configured === "object" && !Array.isArray(configured)
                    ? (configured as Record<string, unknown>)[host]
                    : undefined;
                const config = entry && typeof entry === "object" && !Array.isArray(entry)
                    ? entry as Record<string, unknown>
                    : undefined;
                const expectedVersion = "version" in manifest ? manifest.version : "1.5.0";
                const expectedCommit = "commit" in manifest ? manifest.commit : "f9a26365568127461c47a07a37dcb42c140a3ac5";
                const version = typeof config?.version === "string" ? config.version : undefined;
                const commit = typeof config?.commit === "string" ? config.commit : undefined;
                return {
                    host_id: host,
                    support_state: manifestCapability?.state ?? manifest.state,
                    manifest_capability: manifestCapability,
                    configured: config?.enabled === true,
                    configured_version: version,
                    configured_commit: commit,
                    configuration_matches_manifest: config?.enabled === true && version === expectedVersion && commit === expectedCommit,
                    instance_registration_state: "not_observed",
                    runtime_health_state: "not_observed",
                };
            });
            return { ok: true as const, data: { adapters } };
        },
        async resourceRevise(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "resource.revise", typeof input.engagement_id === "string" ? input.engagement_id : undefined);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.createResourceRevision({ ...input, principal: principal.id } as never)) as unknown as Record<string, unknown> })));
        },
        async resourcePatch(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "resource.patch", typeof input.engagement_id === "string" ? input.engagement_id : undefined);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.applyPatchSet({ ...input, principal: principal.id } as never)) as unknown as Record<string, unknown> })));
        },
        async resourceRelation(principal: Principal, input: Record<string, unknown>) {
            const response = authorize(principal, "resource.relation", typeof input.engagement_id === "string" ? input.engagement_id : undefined);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.addRelation({ ...input, provenance: { host_id: principal.id, producer_id: principal.id, source_kind: "host" } } as never)) as unknown as Record<string, unknown> })));
        },
        async resourceImpact(principal: Principal, input: {
            engagement_id: string;
            source_id: string;
            limit?: number;
            continuation?: string;
        }) {
            const response = authorize(principal, "resource.impact", input.engagement_id);
            if (!response.ok)
                return response;
            return (await safe(async () => ({ ok: true as const, data: (await store.impact(input.source_id, input)) as unknown as Record<string, unknown> })));
        },
        async capabilityStatus(principal?: Principal) {
            if (principal) {
                const access = authorize(principal, "capability.status");
                if (!access.ok)
                    return access;
            }
            // 诊断必须与 compat manifest 同源，避免 CLI/MCP/Pi 各自维护支持名单。
        const postgresEnabled = (store as AuthorityStore & { manifest?: () => { runtime_state: string } }).manifest?.().runtime_state === "enabled";
        const compatibilityManifest = {
            ...TARIC_COMPATIBILITY_MANIFEST,
            capabilities: TARIC_COMPATIBILITY_MANIFEST.capabilities.map((item) => {
                if (item.id === "storage.postgresql" && postgresEnabled) return { ...item, runtime_state: "enabled" as const };
                if (item.id === "quality.full_statistical_evaluation" && qualityReleaseActivation.activatable) return {
                    ...item, state: "supported" as const, runtime_state: "enabled" as const, evidence_state: "verified" as const,
                    evidence: [...item.evidence, "digest-pinned-quality-release-report"], follow_up_state: "none" as const,
                    detail: "Stratified quality evaluation is enabled by a digest-pinned, current release report with complete human annotation provenance.",
                    follow_up: undefined, follow_up_detail: undefined,
                };
                return item;
            }),
        };
        const unsupported = Object.fromEntries(compatibilityManifest.capabilities.filter((item) => item.state === "unsupported").map((item) => [item.id, item.follow_up ?? "complete-taric-runtime-gaps"]));
            return { ok: true as const, data: {
                    schema_version: SCHEMA_VERSION,
                    api_contract_version: API_CONTRACT_VERSION,
                compatibility_manifest: compatibilityManifest,
                    quality_release_evidence: qualityReleaseActivation,
                    // 支持名单必须来自统一操作注册表，避免 Core、CLI、MCP 与 Pi 各维护一份。
                    supported_operations: operationContracts.map((contract) => contract.operation),
                    unsupported_capabilities: { ...unsupported, ...deferred },
                } };
        },
        async adapterInstall(principal: Principal, input: Record<string, unknown>) {
            const access = authorize(principal, "adapter.install");
            if (!access.ok)
                return access;
            const host = input.host;
            if (host !== "pi" && host !== "deepseek-harness" && host !== "hermes")
                return error("validation_error", "host must be pi, deepseek-harness, or hermes");
            const manifestHost = host === "deepseek-harness" ? "deepseek-harness" : host;
            const evidence = TARIC_COMPATIBILITY_MANIFEST.hosts[manifestHost];
            if (evidence.state !== "supported")
                return error("unsupported_capability", `${host} has no verified native hooks`, "MCP/CLI fallback remains available");
            const config = readAdapterConfig();
            const adapters = (config.adapters && typeof config.adapters === "object" ? config.adapters : {}) as Record<string, unknown>;
            adapters[host] = { enabled: true, version: "version" in evidence ? evidence.version : "1.5.0", commit: "commit" in evidence ? evidence.commit : "f9a26365568127461c47a07a37dcb42c140a3ac5" };
            config.adapters = adapters;
            saveAdapterConfig(config);
            return { ok: true as const, data: { host, installed: true, config_path: adapterConfigPath() } };
        },
        async adapterRemove(principal: Principal, input: Record<string, unknown>) {
            const access = authorize(principal, "adapter.remove");
            if (!access.ok)
                return access;
            const host = input.host;
            if (host !== "pi" && host !== "deepseek-harness" && host !== "hermes")
                return error("validation_error", "host must be pi, deepseek-harness, or hermes");
            const config = readAdapterConfig();
            const adapters = (config.adapters && typeof config.adapters === "object" ? config.adapters : {}) as Record<string, unknown>;
            delete adapters[host];
            config.adapters = adapters;
            saveAdapterConfig(config);
            return { ok: true as const, data: { host, installed: false, config_path: adapterConfigPath() } };
        },
        async adapterConfig(principal: Principal, input: Record<string, unknown>) {
            const access = authorize(principal, "adapter.config");
            if (!access.ok)
                return access;
            const host = input.host;
            if (host !== "pi" && host !== "deepseek-harness" && host !== "hermes")
                return error("validation_error", "host must be pi, deepseek-harness, or hermes");
            const patch = input.config;
            if (!patch || typeof patch !== "object" || Array.isArray(patch))
                return error("validation_error", "config must be an object");
            const config = readAdapterConfig();
            const adapters = (config.adapters && typeof config.adapters === "object" ? config.adapters : {}) as Record<string, unknown>;
            const current = (adapters[host] && typeof adapters[host] === "object" ? adapters[host] : {}) as Record<string, unknown>;
            adapters[host] = { ...current, ...(patch as Record<string, unknown>) };
            config.adapters = adapters;
            saveAdapterConfig(config);
            return { ok: true as const, data: { host, config: adapters[host], config_path: adapterConfigPath() } };
        }
    };
    // ── 宿主面订阅信号（L0）──────────────────────────────────────────────
    // 触发机制：内部定时器轮询驱动水位（dataVersion），零提交路径侵入。
    // 信号无内容（topic + 水位）；每次投递前重鉴权，失效即静默退订。
    const subscriptionTopics = ["delta", "l1_backlog", "impact_pending", "lease_expiry", "artifact_integrity"] as const;
    type SubscriptionTopicState = Awaited<ReturnType<AuthorityStore["subscriptionTopicStates"]>>;
    interface HostSubscription {
        principal: Principal;
        engagementId: string;
        topics: Set<string>;
        debounceMs: number;
        l1BacklogThreshold: number;
        topicStates: SubscriptionTopicState;
        lastReadSeq: number;
        onSignal: (signal: { topic: string; engagement_id: string; read_seq: number; emitted_at: string }) => void;
        pendingEmission?: NodeJS.Timeout;
        closed: boolean;
    }
    const hostSubscriptions = new Set<HostSubscription>();
    let watermarkTimer: NodeJS.Timeout | undefined;
    let leaseWakeTimer: NodeJS.Timeout | undefined;
    let lastWatermarkVersion: number | string | undefined;
    const stopSubscriptionTimers = (): void => {
        if (watermarkTimer) { clearInterval(watermarkTimer); watermarkTimer = undefined; }
        if (leaseWakeTimer) { clearInterval(leaseWakeTimer); leaseWakeTimer = undefined; }
        lastWatermarkVersion = undefined;
    };
    const deliverSubscription = async (subscription: HostSubscription): Promise<void> => {
        if (subscription.closed) return;
        // 投递前重鉴权：权限失效即静默退订（不向 onSignal 抛错）。
        const access = authorize(subscription.principal, "context.query", subscription.engagementId);
        if (!access.ok) { removeSubscription(subscription); return; }
        const states = await store.subscriptionTopicStates(subscription.engagementId, subscription.l1BacklogThreshold);
        if (subscription.closed) return;
        const due: string[] = [];
        if (subscription.topics.has("delta") && states.committed_seq > subscription.lastReadSeq) due.push("delta");
        for (const topic of ["l1_backlog", "impact_pending", "lease_expiry", "artifact_integrity"] as const)
            if (subscription.topics.has(topic) && states[topic] !== subscription.topicStates[topic]) due.push(topic);
        subscription.topicStates = states;
        subscription.lastReadSeq = Math.max(subscription.lastReadSeq, states.committed_seq);
        if (due.length === 0) return;
        const emittedAt = new Date().toISOString();
        for (const topic of due) {
            try { subscription.onSignal({ topic, engagement_id: subscription.engagementId, read_seq: states.committed_seq, emitted_at: emittedAt }); }
            catch { /* Notification callbacks are best-effort; host polling remains authoritative. */ }
        }
    };
    const removeSubscription = (subscription: HostSubscription): void => {
        subscription.closed = true;
        if (subscription.pendingEmission) clearTimeout(subscription.pendingEmission);
        hostSubscriptions.delete(subscription);
        if (hostSubscriptions.size === 0) stopSubscriptionTimers();
        else if (![...hostSubscriptions].some((candidate) => candidate.topics.has("lease_expiry")) && leaseWakeTimer) {
            clearInterval(leaseWakeTimer);
            leaseWakeTimer = undefined;
        }
    };
    const scheduleEvaluation = (subscription: HostSubscription): void => {
        if (subscription.closed || subscription.pendingEmission) return;
        // A single trailing evaluation merges state changes during the debounce window.
        subscription.pendingEmission = setTimeout(() => {
            subscription.pendingEmission = undefined;
            void deliverSubscription(subscription).catch(() => undefined);
        }, subscription.debounceMs);
    };
    const pollWatermark = (): void => {
        void (async () => {
            const version = await store.dataVersion();
            if (Number.isNaN(version)) return; // NaN 后端（PG）：订阅在注册时已拒绝
            if (version === lastWatermarkVersion) return;
            lastWatermarkVersion = version;
            for (const subscription of [...hostSubscriptions]) scheduleEvaluation(subscription);
        })().catch(() => undefined);
    };
    const wakeLeaseSubscriptions = (): void => {
        for (const subscription of [...hostSubscriptions])
            if (subscription.topics.has("lease_expiry")) scheduleEvaluation(subscription);
    };
    const subscribe: CoreService["subscribe"] = async (principal, options, onSignal) => {
        // 订阅是宿主面能力：模型主体永不订阅（即便 context.query 对其开放）。
        if (principal.role !== "host" && principal.role !== "operator")
            throw new ContractValidationError("authorization_error", "subscription is a host/operator surface");
        const access = authorize(principal, "context.query", typeof options.engagement_id === "string" ? options.engagement_id : undefined);
        if (!access.ok) throw new ContractValidationError("authorization_error", access.error.message);
        const debounceMs = options.debounce_ms ?? 1000;
        if (!Number.isSafeInteger(debounceMs) || debounceMs < 10 || debounceMs > 10_000)
            throw new ContractValidationError("validation_error", "debounce_ms must be an integer between 10 and 10000");
        const requested = options.topics === undefined ? ["delta"] : options.topics;
        if (!Array.isArray(requested) || requested.length === 0 || requested.some((topic) => typeof topic !== "string" || !(subscriptionTopics as readonly string[]).includes(topic)))
            throw new ContractValidationError("validation_error", `topics must be a non-empty subset of ${subscriptionTopics.join("|")}`);
        const topics = new Set(requested);
        const l1BacklogThreshold = options.l1_backlog_threshold ?? 1;
        if (topics.has("l1_backlog")) {
            if (!Number.isSafeInteger(options.l1_backlog_threshold) || (options.l1_backlog_threshold as number) < 1 || (options.l1_backlog_threshold as number) > 100_000)
                throw new ContractValidationError("validation_error", "l1_backlog_threshold must be an integer between 1 and 100000");
        } else if (options.l1_backlog_threshold !== undefined) {
            throw new ContractValidationError("validation_error", "l1_backlog_threshold is only valid for the l1_backlog topic");
        }
        const initialStates = await store.subscriptionTopicStates(options.engagement_id, l1BacklogThreshold);
        if (options.since_read_seq !== undefined && (!Number.isSafeInteger(options.since_read_seq) || options.since_read_seq < 0 || options.since_read_seq > initialStates.committed_seq))
            throw new InvalidCursorError("since_read_seq must be a committed non-negative watermark");
        // 后端水印不可用（如 PostgreSQL dataVersion=NaN）时如实拒绝，不假装支持。
        const version = await store.dataVersion();
        if (Number.isNaN(version))
            throw new ContractValidationError("unsupported_capability", "backend watermark is unavailable; polling remains the recovery path");
        if (hostSubscriptions.size >= 256)
            throw new ContractValidationError("unavailable_host", "subscription capacity is full; use host.state polling");
        const subscription: HostSubscription = {
            principal, engagementId: options.engagement_id, topics, debounceMs, l1BacklogThreshold,
            topicStates: initialStates, lastReadSeq: options.since_read_seq ?? initialStates.committed_seq,
            onSignal, closed: false,
        };
        hostSubscriptions.add(subscription);
        if (!watermarkTimer) {
            watermarkTimer = setInterval(pollWatermark, 200);
            watermarkTimer.unref?.();
        }
        if (topics.has("lease_expiry") && !leaseWakeTimer) {
            // Time-driven lease state is checked on a bounded timer even when no SQL commit occurs.
            leaseWakeTimer = setInterval(wakeLeaseSubscriptions, 250);
            leaseWakeTimer.unref?.();
        }
        // Register between two reads: changes during registration and any caller watermark lag
        // become a delta hint, then the host resumes from the last authoritative sequence.
        const afterRegistration = await store.subscriptionTopicStates(options.engagement_id, l1BacklogThreshold);
        if (afterRegistration.committed_seq > subscription.lastReadSeq) scheduleEvaluation(subscription);
        return { unsubscribe: () => removeSubscription(subscription) };
    };
    const runtime = {
        ...api,
        close: async () => {
            for (const subscription of [...hostSubscriptions]) removeSubscription(subscription);
            stopSubscriptionTimers();
            await store.close();
        },
        subscribe,
        async dispatch(operation: string, principal: Principal, request: Record<string, unknown>): Promise<ApiResponse<unknown>> {
            if (Object.prototype.hasOwnProperty.call(deferred, operation))
                return error("unsupported_capability", `operation is deferred to ${deferred[operation as keyof typeof deferred]}`, deferred[operation as keyof typeof deferred]);
            if (!operationContract(operation))
                return error("unsupported_capability", "operation is not supported", "complete-taric-runtime-gaps");
            if (!request || typeof request !== "object" || Array.isArray(request))
                return error("validation_error", "request must be an object");
            if (request.contract_version !== undefined && request.contract_version !== API_CONTRACT_VERSION)
                return error("unsupported_schema_version", "unsupported API contract version");
            const lifecycleOperation = operation.startsWith("eb.");
            if (lifecycleOperation && operationContract(operation)?.extension_contract_version !== EZ_BUDDY_WORKBENCH_VERSION)
                return error("unapproved_build", "工作台操作未绑定当前扩展合同");
            if (lifecycleOperation) {
                const invalidRequest = validateOperationRequest(operation, request);
                if (invalidRequest) return invalidRequest;
            }
            const requestedEngagement = lifecycleOperation ? (typeof request.engagementId === "string" ? request.engagementId : undefined) : (typeof request.engagement_id === "string" ? request.engagement_id : undefined);
            const access = authorize(principal, operation, requestedEngagement);
            if (!access.ok)
                return access;
            if (requestedEngagement && operationContract(operation)?.mutates_authority && !["eb.engagement.archive", "eb.engagement.pause", "eb.engagement.resume", "eb.provider.settle", "eb.provider.unknown"].includes(operation)) {
                const engagement = await store.get(requestedEngagement);
                if (engagement?.status === "archived") return error("conflict", "归档项目只读，旧会话不能继续写入");
            }
            if (operation === "eb.planner.authorization.query") {
                if (principal.engagement_id !== requestedEngagement) return error("authorization_error", "principal is not authorized for this engagement");
                return safe(async () => ({ ok: true as const, data: await store.queryPlannerAuthorizationSelection(requestedEngagement!, principal.tenant_id) }));
            }
            // 领域事件分页是只读查询，走读事务避免 PG schema 级 advisory 写锁争用（评审 M4）。
            if (operation === "eb.domain-event.page") {
                if (!requestedEngagement || principal.engagement_id !== requestedEngagement) return error("authorization_error", "领域事件分页只允许同项目身份");
                const eventActor: EbPrincipal = { id: principal.id, role: principal.role, engagementId: requestedEngagement, ...(principal.tenant_id !== undefined ? { tenantId: principal.tenant_id } : {}) };
                return safe(async () => ({ ok: true as const, data: await store.readEzBuddyTransaction(eventActor, operation, tx => readDomainEventPage(tx, eventActor, request as unknown as import("@taric/schemas").EbDomainEventPageRequest)) as unknown as JsonObject }));
            }
            if (operation === "eb.evidence.ref.register") {
                if (!requestedEngagement || principal.engagement_id !== requestedEngagement) return error("authorization_error", "脱敏摘要登记只允许同项目身份");
                const evidenceActor: EbPrincipal = { id: principal.id, role: principal.role, engagementId: requestedEngagement, ...(principal.tenant_id !== undefined ? { tenantId: principal.tenant_id } : {}) };
                return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(evidenceActor, operation, tx => registerEvidenceRef(tx, evidenceActor, request as unknown as import("@taric/schemas").EbEvidenceRefRegisterRequest)) }));
            }
            if (operation === "eb.retester.request" || operation === "eb.retester.dispatch" || operation === "eb.retester.query") {
                if (!requestedEngagement || principal.engagement_id !== requestedEngagement) return error("authorization_error", "复测操作只允许同项目身份");
                const retesterActor: EbPrincipal = { id: principal.id, role: principal.role, engagementId: requestedEngagement, ...(principal.tenant_id !== undefined ? { tenantId: principal.tenant_id } : {}) };
                if (operation === "eb.retester.query") {
                    return safe(async () => ({ ok: true as const, data: await store.readEzBuddyTransaction(retesterActor, operation, tx => queryRetests(tx, retesterActor, request as unknown as import("@taric/schemas").EbRetesterQueryRequest)) }));
                }
                if (operation === "eb.retester.request") {
                    return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(retesterActor, operation, tx => requestRetest(tx, retesterActor, request as unknown as import("@taric/schemas").EbRetesterRequestRequest)) as unknown as JsonObject }));
                }
                return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(retesterActor, operation, tx => dispatchRetester(tx, retesterActor, request as unknown as import("@taric/schemas").EbRetesterDispatchRequest)) as unknown as JsonObject }));
            }
            if (operation === "eb.finding-candidate.submit" || operation === "eb.finding-candidate.query" || operation === "eb.finding-candidate.dispose") {
                if (!requestedEngagement || principal.engagement_id !== requestedEngagement) return error("authorization_error", "候选发现操作只允许同项目身份");
                const findingActor: EbPrincipal = { id: principal.id, role: principal.role, engagementId: requestedEngagement, ...(principal.tenant_id !== undefined ? { tenantId: principal.tenant_id } : {}) };
                if (operation === "eb.finding-candidate.query") {
                    return safe(async () => ({ ok: true as const, data: await store.readEzBuddyTransaction(findingActor, operation, tx => queryFindingCandidates(tx, findingActor, request as unknown as import("@taric/schemas").EbFindingCandidateQueryRequest)) as unknown as JsonObject }));
                }
                if (operation === "eb.finding-candidate.dispose") {
                    return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(findingActor, operation, tx => disposeFindingCandidate(tx, findingActor, request as unknown as import("@taric/schemas").EbFindingCandidateDisposeRequest)) as unknown as JsonObject }));
                }
                return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(findingActor, operation, tx => submitFindingCandidate(tx, findingActor, request as unknown as import("@taric/schemas").EbFindingCandidateSubmitRequest)) as unknown as JsonObject }));
            }
            if (operation === "eb.collab.board.append" || operation === "eb.collab.board.query" || operation === "eb.roster.upsert" || operation === "eb.roster.query") {
                if (!requestedEngagement || principal.engagement_id !== requestedEngagement) return error("authorization_error", "协同协作操作只允许同项目身份");
                const collabActor: EbPrincipal = { id: principal.id, role: principal.role, engagementId: requestedEngagement, ...(principal.tenant_id !== undefined ? { tenantId: principal.tenant_id } : {}) };
                if (operation === "eb.collab.board.query") {
                    return safe(async () => ({ ok: true as const, data: await store.readEzBuddyTransaction(collabActor, operation, tx => queryCollabBoardMessages(tx, collabActor, request as unknown as import("@taric/schemas").EbCollabBoardQueryRequest)) as unknown as JsonObject }));
                }
                if (operation === "eb.roster.query") {
                    return safe(async () => ({ ok: true as const, data: await store.readEzBuddyTransaction(collabActor, operation, tx => queryRosterMembers(tx, collabActor, request as unknown as import("@taric/schemas").EbRosterQueryRequest)) as unknown as JsonObject }));
                }
                if (operation === "eb.collab.board.append") {
                    return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(collabActor, operation, tx => appendCollabBoardMessage(tx, collabActor, request as unknown as import("@taric/schemas").EbCollabBoardAppendRequest)) as unknown as JsonObject }));
                }
                return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(collabActor, operation, tx => upsertRosterMember(tx, collabActor, request as unknown as import("@taric/schemas").EbRosterUpsertRequest)) as unknown as JsonObject }));
            }
            if (operation === "eb.audit.observation.record" || operation === "eb.audit.observation.dispose" || operation === "eb.audit.observation.query" || operation === "eb.audit.observation.barrier" || operation === "eb.audit.observation.complete") {
                if (!requestedEngagement || principal.engagement_id !== requestedEngagement) return error("authorization_error", "审计观察操作只允许同项目身份");
                const auditActor: EbPrincipal = { id: principal.id, role: principal.role, engagementId: requestedEngagement, ...(principal.tenant_id !== undefined ? { tenantId: principal.tenant_id } : {}) };
                if (operation === "eb.audit.observation.query") {
                    return safe(async () => ({ ok: true as const, data: await store.readEzBuddyTransaction(auditActor, operation, tx => queryAuditObservations(tx, auditActor, request as unknown as import("@taric/schemas").EbAuditObservationQueryRequest)) as unknown as JsonObject }));
                }
                if (operation === "eb.audit.observation.barrier") {
                    return safe(async () => ({ ok: true as const, data: await store.readEzBuddyTransaction(auditActor, operation, tx => queryAuditObservationBarrier(tx, auditActor, request as unknown as import("@taric/schemas").EbAuditObservationBarrierRequest)) as unknown as JsonObject }));
                }
                if (operation === "eb.audit.observation.complete") {
                    return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(auditActor, operation, tx => completeAuditObservation(tx, auditActor, request as unknown as import("@taric/schemas").EbAuditObservationCompleteRequest)) as unknown as JsonObject }));
                }
                if (operation === "eb.audit.observation.record") {
                    return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(auditActor, operation, tx => recordAuditObservation(tx, auditActor, request as unknown as import("@taric/schemas").EbAuditObservationRecordRequest)) as unknown as JsonObject }));
                }
                return safe(async () => ({ ok: true as const, data: await store.withEzBuddyTransaction(auditActor, operation, tx => disposeAuditObservation(tx, auditActor, request as unknown as import("@taric/schemas").EbAuditObservationDisposeRequest)) as unknown as JsonObject }));
            }
            if (operation === "eb.engagement.create" || operation === "eb.engagement.query" || operation === "eb.engagement.activate" || operation === "eb.engagement.archive-query" || operation === "eb.engagement.list") {
                if (!requestedEngagement && (principal.role !== "operator" || principal.engagement_id !== undefined) || ["eb.engagement.create", "eb.engagement.activate"].includes(operation) && principal.engagement_id !== undefined || requestedEngagement && principal.role === "host" && principal.engagement_id !== requestedEngagement) return error("authorization_error", "全局操作仅接受独立的可信 bootstrap 操作员");
                if (operation === "eb.engagement.create") {
                    const rawInput = request as unknown as CreateEngagementInput;
                    if (rawInput.tenantId !== undefined && !isValidTenantId(rawInput.tenantId))
                        return error("validation_error", "tenantId 必须为非空白且无首尾空白的字符串");
                    if (principal.tenant_id !== undefined) {
                        if (!isValidTenantId(principal.tenant_id))
                            return error("validation_error", "principal tenant_id 必须为非空白且无首尾空白的字符串");
                        if (rawInput.tenantId !== undefined && rawInput.tenantId !== principal.tenant_id)
                            return error("authorization_error", "租户绑定不符");
                    }
                    const effectiveInput: CreateEngagementInput = principal.tenant_id !== undefined && rawInput.tenantId === undefined
                        ? { ...rawInput, tenantId: principal.tenant_id }
                        : rawInput;
                    return safe(async () => ({ ok: true as const, data: await store.withEngagementBootstrapTransaction(principal.id, operation, (sql) => createEngagement(store, sql, principal.id, effectiveInput)) }));
                }
                return safe(async () => ({
                    ok: true as const,
                    data: await store.withEngagementBootstrapTransaction(principal.id, operation, async (sql) => {
                        if (requestedEngagement) await assertTenantBinding(sql, requestedEngagement, principal.tenant_id);
                        return operation === "eb.engagement.activate"
                            ? activateEngagement(store, sql, principal.id, request as unknown as Parameters<typeof activateEngagement>[3])
                            : operation === "eb.engagement.archive-query"
                                ? queryArchiveReceipt(sql, principal.id, request as unknown as Parameters<typeof queryArchiveReceipt>[2])
                                : operation === "eb.engagement.list"
                                    ? { engagements: await listTenantEngagements(store, sql, principal.tenant_id ?? EZ_DEFAULT_TENANT_ID) }
                                    : requestedEngagement
                                        ? productEngagement(store, sql, requestedEngagement)
                                        : engagementSlot(sql);
                    }),
                }));
            }
            if (lifecycleOperation) {
                const actor: EbPrincipal = { id: principal.id, role: principal.role, engagementId: requestedEngagement!, ...(principal.tenant_id !== undefined ? { tenantId: principal.tenant_id } : {}) };
                if (operation === "eb.review.observation.record" || operation === "eb.review.observation.dispose" || operation === "eb.review.observation.query" || operation === "eb.review.observation.escalate") {
                    if (principal.engagement_id !== actor.engagementId) return error("authorization_error", "人工观察需要明确绑定同项目操作员");
                    return safe<ObservationPage | ObservationReceipt | import("@taric/schemas").EbReviewObservationEscalateResult>(async () => {
                        if (operation === "eb.review.observation.query") {
                            if (!ezBuddy) return error("unapproved_build", "人工观察查询需要部署签名配置");
                            const input = request as unknown as QueryObservations;
                            const data = await store.readEzBuddyTransaction(actor, operation, tx => queryObservations(tx, actor, input, ezBuddy, readReviewArtifact(actor)));
                            return { ok: true, data };
                        }
                        if (operation === "eb.review.observation.escalate") {
                            const data = await store.withEzBuddyTransaction(actor, operation, tx => escalateObservation(tx, actor, request as unknown as import("@taric/schemas").EbReviewObservationEscalateRequest));
                            return { ok: true, data };
                        }
                        const data = await store.withEzBuddyTransaction(actor, operation, tx => operation === "eb.review.observation.record"
                            ? recordObservation(tx, actor, request as unknown as RecordObservation, readReviewArtifact(actor))
                            : disposeObservation(tx, actor, request as unknown as DisposeObservation, readReviewArtifact(actor)));
                        return { ok: true, data };
                    });
                }
                if (operation === "eb.review.audit-summary.query" || operation === "eb.review.audit-summary.prepare" ||
                    operation === "eb.review.audit-source.page" || operation === "eb.review.audit-source.read") {
                    if (principal.engagement_id !== actor.engagementId) return error("authorization_error", "审计来源需要明确绑定同项目操作员");
                    const readOperation = operation === "eb.review.audit-summary.prepare" ? "eb.review.audit-summary.query" : operation;
                    const input = request as EbReviewAuditSummaryPrepareRequest;
                    return safe<import("@taric/schemas").AuditSummaryQuery | import("@taric/schemas").AuditSourcePage | import("@taric/schemas").AuditSourceRead>(async () => {
                        const load = (tx: EbTransaction) => loadAuditSummary(tx, actor, input);
                        const first = await store.readEzBuddyTransaction(actor, readOperation, load);
                        const readArtifact = readReviewArtifact(actor);
                        const readHistory: Parameters<typeof buildAuditSummary>[2] = source =>
                            store.readEzBuddyTransaction(actor, readOperation, tx => readAuditHistoryEvent(tx, actor.engagementId, source));
                        const recheck = async (tx: EbTransaction) => {
                            const current = await load(tx);
                            assertAuditSourcesUnchanged(first.manifest, current.manifest);
                            return current;
                        };
                        if (operation === "eb.review.audit-source.page" || operation === "eb.review.audit-source.read") {
                            const selection = request as import("@taric/schemas").AuditSourcePageRequest | import("@taric/schemas").AuditSourceReadRequest;
                            const keyRoot = "kind" in first.manifest.source ? ezBuddy?.legacyAuditCursorKeyRoot ?? contentRoot : contentRoot;
                            const data = await readReviewAuditSources(first.manifest, actor, selection, { root: keyRoot, authority: store.authorityId }, readArtifact, readHistory);
                            await store.readEzBuddyTransaction(actor, operation, recheck);
                            return { ok: true as const, data };
                        }
                        const summary = await buildAuditSummary(first, readArtifact, readHistory);
                        const data = operation === readOperation
                            ? await store.readEzBuddyTransaction(actor, operation, async tx => { await recheck(tx); return summary; })
                            : await store.withEzBuddyTransaction(actor, operation, async tx => saveAuditSummary(tx, actor, input, await recheck(tx), summary));
                        return { ok: true as const, data };
                    });
                }
                const checkLifecycleSession = async (tx: EbTransaction) => {
                    const sessionId = verifiedTransportSessions.get(principal);
                    if (principal.role === "host" && sessionId) {
                        const binding = await tx.sql.get<{ mode: string; work_run_id: string; attempt_id: string; generation: number; owner_host: string }>("SELECT * FROM artifact_sessions WHERE engagement_id=? AND session_id=?", actor.engagementId, sessionId);
                        if (!binding) throw new ContractValidationError("authorization_error", "可信会话缺少持久项目绑定");
                        if (["eb.report.accept", "eb.report.query", "eb.review.freeze", "eb.review.query", "eb.assignment.query"].includes(operation) && binding.mode !== "run-bound") throw new ContractValidationError("authorization_error", "已绑定主机会话不能切换为其他执行的报告归属");
                        if (binding.mode === "run-bound") {
                            if (binding.owner_host !== actor.id) throw new ContractValidationError("authorization_error", "执行会话不属于当前主机");
                            if (operation === "eb.report.accept") {
                                const fence = (request as unknown as EbReportAcceptRequest).fence;
                                if (fence.runId !== binding.work_run_id || fence.attemptId !== binding.attempt_id || fence.generation !== binding.generation || fence.owner !== binding.owner_host) throw new ContractValidationError("authorization_error", "报告执行不属于当前可信会话");
                            } else if (operation === "eb.report.query") {
                                const report = await tx.sql.get<{ run_id: string; attempt_id: string; body: string }>("SELECT run_id,attempt_id,body FROM eb_reports WHERE engagement_id=? AND request_id=?", actor.engagementId, request.requestId);
                                if (!report || report.run_id !== binding.work_run_id || report.attempt_id !== binding.attempt_id || JSON.parse(report.body).fence.generation !== binding.generation) throw new ContractValidationError("authorization_error", "报告回执不属于当前可信会话");
                            } else if (operation === "eb.review.freeze" || operation === "eb.review.query") {
                                throw new ContractValidationError("authorization_error", "执行会话不能取得审核控制或查询权限");
                            } else if (operation === "eb.assignment.query") {
                                const job = await tx.sql.get<{ active_run_ref: string | null; status: string }>("SELECT j.active_run_ref,j.status FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.assignment_id=? AND a.engagement_id=?", request.assignmentId, actor.engagementId);
                                const run = await tx.sql.get<{ generation: number; body: string }>("SELECT generation,body FROM work_runs WHERE run_id=? AND engagement_id=?", binding.work_run_id, actor.engagementId);
                                const completedReport = job?.active_run_ref === null && job.status === "completed" ? await tx.sql.get("SELECT 1 FROM eb_reports WHERE engagement_id=? AND assignment_id=? AND run_id=? AND attempt_id=?", actor.engagementId, request.assignmentId, binding.work_run_id, binding.attempt_id) : undefined;
                                if (!job || !run || run.generation !== binding.generation || JSON.parse(run.body).attempt_ref !== binding.attempt_id || job.active_run_ref !== binding.work_run_id && !completedReport) throw new ContractValidationError("authorization_error", "分派不属于当前可信会话");
                            } else if (operation === "eb.job.commit" || operation === "eb.processing.read") {
                                const execution = request.execution as EbJobExecution;
                                if (execution.fence.runId !== binding.work_run_id || execution.fence.attemptId !== binding.attempt_id || execution.fence.generation !== binding.generation || execution.fence.owner !== binding.owner_host) throw new ContractValidationError("authorization_error", "请求执行不属于当前可信会话");
                            } else if (operation === "eb.job.query") {
                                const job = await tx.sql.get<{ active_run_ref: string | null; status: string }>("SELECT active_run_ref,status FROM eb_jobs WHERE job_id=? AND engagement_id=?", request.jobId, actor.engagementId);
                                const completedResults = job?.active_run_ref === null && job.status === "completed" ? await tx.sql.all<{ execution_body: string }>("SELECT execution_body FROM eb_job_results WHERE job_id=?", request.jobId) : [];
                                const completedResult = completedResults.some((result) => { const fence = (JSON.parse(result.execution_body) as { fence?: { runId?: string; attemptId?: string } }).fence; return fence?.runId === binding.work_run_id && fence?.attemptId === binding.attempt_id; });
                                if (!job || job.active_run_ref !== binding.work_run_id && !completedResult) throw new ContractValidationError("authorization_error", "查询任务不属于当前可信会话");
                            } else if (operation === "eb.history.recall" || operation === "eb.history.search") {
                                if (request.sessionId !== sessionId) throw new ContractValidationError("authorization_error", "历史回忆必须绑定当前可信执行会话");
                            } else throw new ContractValidationError("authorization_error", "执行会话不能取得新的控制或执行权限");
                        }
                    }
                };
                return safe(async () => {
                    if (operation === "eb.history.recall") {
                        const input = request as unknown as import("@taric/schemas").EbHistoryRecallRequest;
                        const cursorSecret = loadAuthorityCursorKey(contentRoot, store.authorityId, true);
                        const prepared = await store.withEzBuddyTransaction(actor, operation, async tx => {
                            await checkLifecycleSession(tx);
                            return prepareHistoryRecall(tx, actor, input, cursorSecret);
                        });
                        if (!("length" in prepared)) return { ok: true as const, data: prepared };
                        const page = await artifactStore.readHistory({ engagement_id: actor.engagementId, session_id: input.sessionId, content_ref: input.artifactRef, offset: prepared.offset, length: prepared.length, principal_id: actor.id });
                        const data = await store.withEzBuddyTransaction(actor, operation, async tx => {
                            await checkLifecycleSession(tx);
                            return commitHistoryRecall(tx, actor, input, prepared, page as Record<string, unknown>, cursorSecret);
                        });
                        return { ok: true as const, data };
                    }
                    if (operation === "eb.history.search") {
                        const input = request as unknown as import("@taric/schemas").EbHistorySearchRequest;
                        const prepared = await store.readEzBuddyTransaction(actor, operation, async tx => {
                            await checkLifecycleSession(tx);
                            return searchHistoryCandidates(tx, actor, input);
                        });
                        const result = await artifactStore.searchHistory({ engagement_id: actor.engagementId, session_id: input.sessionId, query: input.query, page_size: input.limit, principal_id: actor.id });
                        const rawItems = Array.isArray(result.items) ? result.items as Array<Record<string, unknown>> : [];
                        const candidates = rawItems.map(item => ({ eventId: null, artifactRef: String(item.content_ref ?? ""), snippet: String(item.snippet ?? "") }));
                        const items = await store.readEzBuddyTransaction(actor, operation, async tx => bindSearchEventIds(tx, actor, input.sessionId, candidates));
                        const data: import("@taric/schemas").EbHistorySearchResult = { sessionId: input.sessionId, items, complete: result.complete === true, incomplete: result.incomplete === true, indexStatus: String(result.index_status ?? prepared.indexStatus) };
                        return { ok: true as const, data };
                    }
                    if (operation === "eb.report.inputs.query") {
                        const input = request as unknown as import("@taric/schemas").EbReportInputsQueryRequest;
                        const prepared = await store.withEzBuddyTransaction(actor, operation, async tx => { await checkLifecycleSession(tx); return prepareReportInputs(tx, actor, input); });
                        const verified = await readReportInputs(prepared, async source => {
                            const chunks: Buffer[] = []; let offset = 0;
                            do {
                                const page = await artifactStore.readBounded({ engagement_id: actor.engagementId, session_id: source.sessionId, content_ref: source.ref, offset, length: 16384, max_response_bytes: 16384, principal_id: actor.id });
                                const chunk = Buffer.from(String(page.data ?? ""), "base64");
                                if (page.content_hash !== source.expectedHash || page.byte_offset !== offset || page.byte_length !== chunk.length || !chunk.length || chunk.length > 16384 || page.chunk_verified !== true) throw new ContractValidationError("artifact_integrity_failed", "报告原文分页绑定不符");
                                chunks.push(chunk); offset += chunk.length;
                                if (offset > 1_048_576) throw new ContractValidationError("artifact_integrity_failed", "报告原文超出受控读取上限");
                                if (!page.next_cursor) break;
                            } while (true);
                            return Buffer.concat(chunks);
                        });
                        return { ok: true as const, data: await store.withEzBuddyTransaction(actor, operation, async tx => {
                            await checkLifecycleSession(tx);
                            assertSameReportInputs(prepared, await prepareReportInputs(tx, actor, input));
                            return verified;
                        }) };
                    }

                    if (operation === "eb.action.result") {
                        const input = request as unknown as import("@taric/schemas").EbActionResultRequest;
                        const prepared = await store.withEzBuddyTransaction(actor, "eb.action.query", async tx => { await checkLifecycleSession(tx); return prepareToolResult(tx, actor, input); });
                        const verified = await verifyToolResult(prepared, source => artifactStore.readBounded({ engagement_id: actor.engagementId, session_id: source.sessionId, content_ref: source.ref, max_response_bytes: 65536, principal_id: actor.id }));
                        const attributed = await store.withEzBuddyTransaction(actor, "eb.action.query", async tx => { await checkLifecycleSession(tx); return prepareToolEvidence(tx, actor, verified); });
                        const evidenced = await verifyToolEvidence(attributed, (source, chunk_cursor) => artifactStore.readBounded({ engagement_id: actor.engagementId, session_id: source.sessionId, content_ref: source.ref, ...(chunk_cursor ? { chunk_cursor } : {}), max_response_bytes: 16384, principal_id: actor.id }));
                        return { ok: true as const, data: await store.withEzBuddyTransaction(actor, operation, async tx => { await checkLifecycleSession(tx); return commitToolResult(tx, actor, input, evidenced); }) };
                    }
                    if (operation === "eb.checkpoint.commit") {
                        return { ok: true as const, data: await commitEbCheckpoint(store, actor, request as unknown as import("@taric/schemas").EbCheckpointCommitRequest) };
                    }
                    if (operation === "eb.provider.settle") {
                        const input = request as unknown as import("@taric/schemas").EbProviderSettleRequest;
                        const prepared = await store.withEzBuddyTransaction(actor, "eb.provider.query", async tx => { await checkLifecycleSession(tx); return prepareProviderSettlement(tx, actor, input); });
                        const verified = await verifyProviderUsage(prepared, (source, chunk_cursor) => artifactStore.readBounded({ engagement_id: actor.engagementId, session_id: source.sessionId, content_ref: source.ref, chunk_cursor, max_response_bytes: 16 * 1024, principal_id: actor.id }));
                        return { ok: true as const, data: await store.withEzBuddyTransaction(actor, operation, async tx => { await checkLifecycleSession(tx); return settleProvider(tx, actor, input, verified); }) };
                    }
                    if (operation === "eb.recovery.ingest") {
                        const input = request as unknown as EbRecoveryIngestRequest;
                        const prepared = await store.withEzBuddyTransaction(actor, operation, async (tx) => { await checkLifecycleSession(tx); return prepareRecoveryIngest(tx, actor, input, recoveryContentRoot, ezBuddy); });
                        if (prepared.prior) return { ok: true as const, data: prepared.prior };
                        await artifactStore.bind({ engagement_id: actor.engagementId, session_id: prepared.sessionId!, root: prepared.root!, mode: "host-session" }, actor.id);
                        const result = await ingestArtifactFile(principal, { engagement_id: actor.engagementId, session_id: prepared.sessionId!, path: input.path, authorize_spool_access: true, payload_kind: "text", media_type: "application/octet-stream", expected_bytes: prepared.entry!.byteLength, expected_hash: prepared.entry!.byteHash, idempotency_key: `eb-recovery:${actor.engagementId}:${input.spoolProof.deliveryId}:${input.entryId}:${prepared.sessionId}` }, true);
                        if (!result.ok) return result;
                        return { ok: true as const, data: await store.withEzBuddyTransaction(actor, operation, async (tx) => { await checkLifecycleSession(tx); return completeRecoveryIngest(tx, actor, input, prepared, String(result.data.content_ref), ezBuddy); }) };
                    }
                    if (operation === "eb.recovery.commit") {
                        const input = request as unknown as EbRecoveryCommitRequest;
                        const prepared = await store.withEzBuddyTransaction(actor, operation, async (tx) => { await checkLifecycleSession(tx); return prepareRecoveryCommit(tx, actor, input, recoveryContentRoot, ezBuddy); });
                        if (prepared.prior) return { ok: true as const, data: prepared.prior };
                        const verified = await verifyRecoveryBytes(prepared, (source, chunk_cursor) => artifactStore.readBounded({ engagement_id: actor.engagementId, session_id: source.sessionId, content_ref: source.contentRef, chunk_cursor, max_response_bytes: 16 * 1024, principal_id: actor.id }));
                        return { ok: true as const, data: await store.withEzBuddyTransaction(actor, operation, async (tx) => { await checkLifecycleSession(tx); return commitRecovery(tx, actor, input, verified, recoveryContentRoot, ezBuddy); }) };
                    }
                    let verifiedReview: ReviewPreparation | undefined;
                    if (operation === "eb.review.freeze") {
                        const input = request as EbReviewFreezeRequest;
                        const prepared = await store.withEzBuddyTransaction(actor, "eb.review.query", async (tx) => { await checkLifecycleSession(tx); return prepareReview(tx, actor, input); });
                        if (prepared.prior) return { ok: true as const, data: prepared.prior };
                        verifiedReview = await verifyReviewBytes(prepared, (source, chunk_cursor) => artifactStore.read({ engagement_id: actor.engagementId, session_id: source.sessionId, content_ref: source.ref, chunk_cursor, principal_id: actor.id }));
                    }
                    let verifiedReport: VerifiedReport | undefined;
                    if (operation === "eb.report.accept") {
                        const input = request as unknown as EbReportAcceptRequest;
                        const prepared = await store.withEzBuddyTransaction(actor, "eb.assignment.query", async (tx) => {
                            await checkLifecycleSession(tx);
                            return prepareReport(tx, actor, input);
                        });
                        if (prepared.prior) return { ok: true as const, data: prepared.prior };
                        verifiedReport = await verifyReportBytes(prepared, input, (source, chunk_cursor) => artifactStore.read({ engagement_id: actor.engagementId, session_id: source.sessionId, content_ref: source.ref, chunk_cursor, principal_id: actor.id }));
                    }
                    return { ok: true as const, data: await store.withEzBuddyTransaction(actor, operation, async (tx) => {
                        await checkLifecycleSession(tx);
                        if (operation === "eb.engagement.resume-query") return queryResumeReceipt(tx.sql, actor, request as unknown as Parameters<typeof queryResumeReceipt>[2]);
                        if (operation === "eb.engagement.pause" || operation === "eb.engagement.resume") return controlEngagement(tx, actor, request as unknown as Parameters<typeof controlEngagement>[2], ezBuddy);
                        if (operation === "eb.engagement.archive") return archiveEngagement(tx, actor, request as unknown as Parameters<typeof archiveEngagement>[2], ezBuddy);
                        if (operation === "eb.asset.put") return putAssets(tx, actor, request as unknown as Parameters<typeof putAssets>[2]);
                        if (operation === "eb.asset.query") return { assets: await queryAssets(tx, actor.engagementId) };
                        if (operation === "eb.test-item.put") return putTestItems(tx, actor, request as unknown as Parameters<typeof putTestItems>[2]);
                        if (operation === "eb.test-item.query") return { testItems: await queryTestItems(tx, actor.engagementId, request.planRevision as string | undefined) };
                        if (operation === "eb.scope.commit") return commitScope(tx, actor, request as unknown as Parameters<typeof commitScope>[2], artifactStore);
                        if (operation === "eb.scope.validate") return await validateScope(tx, actor, request as unknown as import("@taric/schemas").EbScopePermitInput) as unknown as JsonObject;
                        if (operation === "eb.action.begin") return beginToolAction(tx, actor, request as unknown as import("@taric/schemas").EbActionBeginRequest);
                        if (operation === "eb.action.reject") return rejectToolAction(tx, actor, request as unknown as import("@taric/schemas").EbActionIdentity);
                        if (operation === "eb.action.unknown") return unknownToolAction(tx, actor, request as unknown as import("@taric/schemas").EbActionUnknownRequest);
                        if (operation === "eb.action.query") return queryToolAction(tx, actor, request as unknown as import("@taric/schemas").EbActionQueryRequest);
                        if (operation === "eb.scope.query") return { scope: await queryScope(tx, actor.engagementId, request.scopeRevision as string | undefined), projection: await queryScopeProjection(tx, actor.engagementId, request.scopeRevision as string | undefined) };
                        if (operation === "eb.plan.commit") return commitPlan(tx, actor, request as unknown as Parameters<typeof commitPlan>[2], ezBuddy);
                        if (operation === "eb.plan.query") return { plan: await queryPlan(tx, actor.engagementId, request.planRevision as string | undefined) };
                        if (operation === "eb.provider.begin") {
                            const input = request as unknown as import("@taric/schemas").EbProviderBeginRequest;
                            return beginProvider(tx, actor, input);
                        }
                        if (operation === "eb.provider.unknown") return unknownProvider(tx, actor, request as unknown as import("@taric/schemas").EbProviderUnknownRequest);
                        if (operation === "eb.provider.query") return queryProvider(tx, actor, request as unknown as import("@taric/schemas").EbProviderQueryRequest, ezBuddy!);
                        if (operation === "eb.authority.query") return queryAuthority(tx, actor);
                        if (operation === "eb.manager.recovery.query") return queryRecovery(tx, actor, request as unknown as import("@taric/schemas").EbManagerRecoveryQueryRequest, ezBuddy!);
                        if (operation === "eb.audit.query") return queryAudit(tx, actor, request as unknown as import("@taric/schemas").EbAuditQueryRequest, ezBuddy!);
                        if (operation === "eb.manager.recovery.commit") return commitManagerRecovery(tx, actor, request as unknown as import("@taric/schemas").EbManagerRecoveryCommitRequest, ezBuddy!);
                        if (operation === "eb.coverage.project") return projectCoverage(tx, actor, request as unknown as Parameters<typeof projectCoverage>[2]);
                        if (operation === "eb.coverage.query") return queryCoverage(tx, actor.engagementId, String(request.scopeRevision), String(request.planRevision));
                        if (operation === "eb.effect.request") return requestEffect(tx, actor, request as unknown as EbEffectRequest, ezBuddy);
                        if (operation === "eb.effect.claim") return claimEffect(tx, actor, request as unknown as EbEffectClaimRequest);
                        if (operation === "eb.effect.ack") return ackEffect(tx, actor, request as unknown as EbEffectAckRequest, ezBuddy);
                        if (operation === "eb.execution.reconcile") return reconcileExecution(tx, actor, request as unknown as EbExecutionReconcileRequest, ezBuddy);
                        if (operation === "eb.checkpoint.latest") return latestEbCheckpoint(tx, actor, request as unknown as import("@taric/schemas").EbCheckpointLatestRequest);
                        if (operation === "eb.checkpoint.get") return getEbCheckpoint(tx, actor, request as unknown as import("@taric/schemas").EbCheckpointGetRequest);
                        if (operation === "eb.run.reclaim") return reclaimExpiredRun(tx, actor, request as unknown as import("@taric/schemas").EbRunReclaimRequest);
                        if (operation === "eb.run.relay") return decideRunRelay(tx, actor, request as unknown as import("@taric/schemas").EbRunRelayRequest);
                        if (operation === "eb.run.relay.query") return queryRunRelay(tx, actor, request as unknown as import("@taric/schemas").EbRunRelayQueryRequest);
                        if (operation === "eb.candidate.consumer.recover") return recoverCandidateConsumers(tx, actor, request as unknown as import("@taric/schemas").EbCandidateConsumerRecoverRequest);
                        if (operation === "eb.processing.query") return queryProcessingAuthorization(tx, actor, request as unknown as import("@taric/schemas").EbProcessingQueryRequest);
                        if (operation === "eb.report.accept") return acceptReport(tx, actor, request as unknown as EbReportAcceptRequest, verifiedReport!, testHooks);
                        if (operation === "eb.report.query") return queryReport(tx, actor, String(request.requestId));
                        if (operation === "eb.review.freeze") return freezeReview(tx, actor, request as EbReviewFreezeRequest, verifiedReview!, testHooks);
                        if (operation === "eb.review.query") return queryReview(tx, actor, request as EbReviewQueryRequest);
                        if (operation === "eb.review.execution.begin") return beginReviewerExecution(tx, actor, request as unknown as import("@taric/schemas").EbReviewerExecutionBeginRequest);
                        if (operation === "eb.review.execution.result") return commitReviewerExecutionResult(tx, actor, request as unknown as import("@taric/schemas").EbReviewerExecutionResultRequest);
                        if (operation === "eb.review.execution.unknown") return unknownReviewerExecution(tx, actor, request as unknown as import("@taric/schemas").EbReviewerExecutionUnknownRequest);
                        if (operation === "eb.review.execution.cancel") return cancelReviewerExecution(tx, actor, request as unknown as import("@taric/schemas").EbReviewerExecutionCancelRequest);
                        if (operation === "eb.review.execution.query") return queryReviewerExecution(tx, actor, request as unknown as import("@taric/schemas").EbReviewerExecutionQueryRequest);
                        if (operation === "eb.assignment.query") return queryAssignment(tx, actor, String(request.assignmentId));
                        if (operation === "eb.assignment.decision.apply") return applyAssignmentDecision(tx, actor, request as unknown as import("@taric/schemas").EbAssignmentDecisionApplyRequest);
                        if (operation === "eb.authority.activate") return activateAuthority(tx, actor, request as unknown as EbAuthorityActivateRequest, ezBuddy);
                        if (operation === "eb.authority.ready") return readyAuthority(tx, actor, request as unknown as EbAuthorityReadyRequest, ezBuddy);
                        if (operation === "eb.history.append") return appendHistory(tx, actor, request as unknown as EbHistoryAppendRequest) as unknown as JsonObject;
                        if (operation === "eb.history.session.open") return openHistorySession(tx, actor, request as unknown as import("@taric/schemas").EbHistorySessionOpenRequest) as unknown as JsonObject;
                        if (operation === "eb.history.branch.create") return createHistoryBranch(tx, actor, request as unknown as import("@taric/schemas").EbHistoryBranchCreateRequest) as unknown as JsonObject;
                        if (operation === "eb.history.frontier") return historyFrontier(tx, actor, request as unknown as import("@taric/schemas").EbHistoryFrontierRequest) as unknown as JsonObject;
                        if (operation === "eb.history.disposition") return disposeHistoryRecall(tx, actor, request as unknown as import("@taric/schemas").EbHistoryDispositionRequest);
                        if (operation === "eb.context.prepare") return prepareContext(tx, actor, request as unknown as import("@taric/schemas").EbContextPrepareRequest) as unknown as JsonObject;
                        if (operation === "eb.context.summary.record") return recordContextSummary(tx, actor, request as unknown as import("@taric/schemas").EbContextSummaryRecordRequest) as unknown as JsonObject;
                        if (operation === "eb.context.commit") return commitContext(tx, actor, request as unknown as import("@taric/schemas").EbContextCommitRequest) as unknown as JsonObject;
                        if (operation === "eb.context.operation.get") return getContextOperation(tx, actor, request as unknown as import("@taric/schemas").EbContextOperationGetRequest) as unknown as JsonObject;
                        if (operation === "eb.context.abort") return abortContext(tx, actor, request as unknown as import("@taric/schemas").EbContextAbortRequest) as unknown as JsonObject;
                        if (operation === "eb.context.recovery.list") return recoveryListContext(tx, actor, request as unknown as import("@taric/schemas").EbContextRecoveryListRequest) as unknown as JsonObject;
                        if (operation === "eb.history.barrier") return historyBarrier(tx, actor, request as unknown as EbHistoryBarrierRequest) as unknown as JsonObject;
                        if (operation === "eb.context.install") return installContext(tx, actor, request as unknown as EbContextInstallRequest) as unknown as JsonObject;
                        if (operation === "eb.context.query") return queryContext(tx, actor, request as unknown as EbContextQueryRequest) as unknown as JsonObject;
                        if (operation === "eb.planner.commit") return commitPlannerDecision(tx, actor, request as unknown as import("@taric/schemas").PlannerCommitRequest);
                        if (operation === "eb.planner.query") return queryPlannerDecision(tx, actor, request as unknown as import("@taric/schemas").PlannerQueryRequest);
                        if (operation === "eb.planner.scratchpad.query") return queryPlannerScratchpad(tx, actor, request as unknown as import("@taric/schemas").PlannerScratchpadQueryRequest) as unknown as JsonObject;
                        if (operation === "eb.planner.progress") return recordPlannerProgress(tx, actor, request as unknown as import("@taric/schemas").PlannerProgressRequest);
                        if (operation === "eb.planner.tick") return plannerTick(tx, actor, request as unknown as import("@taric/schemas").EbPlannerTickRequest, ezBuddy!);
                        if (operation === "eb.planner.snapshot") return plannerSnapshot(tx, actor, request as unknown as import("@taric/schemas").EbPlannerSnapshotRequest, ezBuddy!);
                        if (operation === "eb.state.fold.plan") return planStateFold(tx, actor, request as unknown as import("@taric/schemas").EbStateFoldPlanRequest);
                        if (operation === "eb.state.fold.commit") return commitStateFold(tx, actor, request as unknown as import("@taric/schemas").EbStateFoldCommitRequest);
                        if (operation === "eb.state.fold.expand") return expandStateFold(tx, actor, request as unknown as import("@taric/schemas").EbStateFoldExpandRequest);
                        if (operation === "eb.state.fold.resurrect") return resurrectStateFold(tx, actor, request as unknown as import("@taric/schemas").EbStateFoldResurrectRequest);
                        if (operation === "eb.state.fold.query") return queryStateFold(tx, actor, request as unknown as import("@taric/schemas").EbStateFoldQueryRequest);
                        if (operation === "eb.state.fold.seal") return sealStateFold(tx, actor, request as unknown as import("@taric/schemas").EbStateFoldSealRequest);
                        if (operation === "eb.lead.intake") return intakeLead(tx, actor, request as unknown as import("@taric/schemas").EbLeadIntakeRequest) as unknown as JsonObject;
                        if (operation === "eb.lead.dispose") return disposeLead(tx, actor, request as unknown as import("@taric/schemas").EbLeadDisposeRequest) as unknown as JsonObject;
                        if (operation === "eb.lead.query") {
                            if (!ezBuddy) throw new ContractValidationError("unapproved_build", "线索查询需要部署签名配置");
                            return queryLeads(tx, actor, request as unknown as import("@taric/schemas").EbLeadQueryRequest, ezBuddy) as unknown as JsonObject;
                        }
                        if (operation === "eb.lead.retention") return leadRetentionProtection(tx, actor, request as unknown as import("@taric/schemas").EbLeadRetentionRequest) as unknown as JsonObject;
                        if (operation === "eb.hypothesis.sync") return syncHypotheses(tx, actor, request as unknown as import("@taric/schemas").EbHypothesisSyncRequest) as unknown as JsonObject;
                        if (operation === "eb.hypothesis.query") {
                            if (!ezBuddy) throw new ContractValidationError("unapproved_build", "假设查询需要部署签名配置");
                            return queryHypotheses(tx, actor, request as unknown as import("@taric/schemas").EbHypothesisQueryRequest, ezBuddy) as unknown as JsonObject;
                        }
                        if (operation === "eb.candidate.intake") return intakeCandidate(tx, actor, request as unknown as import("@taric/schemas").EbCandidateIntakeRequest) as unknown as JsonObject;
                        if (operation === "eb.candidate.manifest") return readCandidateManifest(tx, actor, request as unknown as import("@taric/schemas").EbCandidateManifestRequest) as unknown as JsonObject;
                        if (operation === "eb.candidate.barrier") return readCandidateBarrier(tx, actor, request as unknown as import("@taric/schemas").EbCandidateBarrierRequest) as unknown as JsonObject;
                        if (operation === "eb.candidate.get") return getCandidateState(tx, actor, request as unknown as import("@taric/schemas").EbCandidateGetRequest) as unknown as JsonObject;
                        if (operation === "eb.candidate.claim") return claimCandidate(tx, actor, request as unknown as import("@taric/schemas").EbCandidateClaimInput) as unknown as JsonObject;
                        if (operation === "eb.candidate.stage") return stageCandidate(tx, actor, request as unknown as import("@taric/schemas").EbCandidateStageRequest) as unknown as JsonObject;
                        if (operation === "eb.candidate.resolve") return resolveCandidate(tx, actor, request as unknown as import("@taric/schemas").EbCandidateResolution) as unknown as JsonObject;
                        if (operation === "eb.candidate.expire") return expireCandidate(tx, actor, request as unknown as import("@taric/schemas").EbCandidateExpireRequest) as unknown as JsonObject;
                        if (operation === "eb.candidate.dispose") return disposeCandidate(tx, actor, request as unknown as import("@taric/schemas").EbCandidateDisposeRequest) as unknown as JsonObject;
                        if (operation === "eb.board.open") return openBoard(tx, actor, request as unknown as import("@taric/schemas").EbBoardScope) as unknown as JsonObject;
                        if (operation === "eb.board.get") return readBoardSnapshot(tx, actor, request as unknown as import("@taric/schemas").EbBoardScope) as unknown as JsonObject;
                        if (operation === "eb.board.patch") return commitBoard(tx, actor, request as unknown as import("@taric/schemas").EbBoardCommitInput) as unknown as JsonObject;
                        if (operation === "eb.finalization.seal") return sealFinalization(tx, actor, request as unknown as import("@taric/schemas").EbSealIntent);
                        if (operation === "eb.finalization.reopen") return reopenFinalization(tx, actor, request as unknown as import("@taric/schemas").EbFinalizationReopenRequest);
                        if (operation === "eb.finalization.preflight") return finalizationPreflight(tx, actor, request as unknown as import("@taric/schemas").EbFinalizationPreflightRequest);
                        if (operation === "eb.finalization.query") return queryFinalization(tx, actor, request as unknown as import("@taric/schemas").EbFinalizationQueryRequest);
                        if (operation === "eb.source.open") return openSource(tx, actor, request as unknown as import("@taric/schemas").EbSourceOpenRequest);
                        if (operation === "eb.source.page") return pageSource(tx, actor, request as unknown as import("@taric/schemas").EbSourcePageRequest);
                        if (operation === "eb.source.freeze") return freezeSource(tx, actor, request as unknown as import("@taric/schemas").EbSourceFreezeRequest);
                        if (operation === "eb.source.query") return querySource(tx, actor, request as unknown as import("@taric/schemas").EbSourceQueryRequest);
                        if (operation === "eb.residual.disposition") return recordResidualDisposition(tx, actor, request as unknown as import("@taric/schemas").EbResidualDisposition);
                        if (operation === "eb.residual.query") return queryResidual(tx, actor, request as unknown as import("@taric/schemas").EbResidualQueryRequest);
                        if (operation === "eb.report.writer.commit") return commitReportWriter(tx, actor, request as unknown as import("@taric/schemas").EbReportWriterCommitRequest);
                        if (operation === "eb.report.qa.commit") return commitReportQa(tx, actor, request as unknown as import("@taric/schemas").EbReportQaCommitRequest, ezBuddy);
                        if (operation === "eb.report.publish") return publishReport(tx, actor, request as unknown as import("@taric/schemas").EbReportPublishRequest);
                        if (operation === "eb.report.artifact.query") return queryReportArtifact(tx, actor, request as unknown as import("@taric/schemas").EbReportArtifactQueryRequest);
                        if (operation === "eb.report.revision.query") return queryReportRevision(tx, actor, request as unknown as import("@taric/schemas").EbReportRevisionQueryRequest);
                        if (operation === "eb.processing.authorize") return authorizeProcessing(tx, actor, request as unknown as EbProcessingAuthorizeRequest, ezBuddy);
                        if (operation === "eb.assignment.create") return createAssignment(tx, actor, request as unknown as EbAssignmentCreateRequest);
                        if (operation === "eb.job.enqueue") return enqueueJob(tx, actor, request as unknown as EbJobEnqueueRequest);
                        if (operation === "eb.job.claim") return claimJob(tx, actor, String(request.jobId));
                        if (operation === "eb.job.commit") return commitJob(tx, actor, request as unknown as EbJobCommitRequest);
                        if (operation === "eb.job.query") return queryJob(tx, actor, String(request.jobId));
                        if (operation === "eb.processing.read") {
                            const input = request as unknown as EbProcessingReadRequest;
                            const source = await authorizeProcessingRead(tx, actor, input.execution, input.sourceRef);
                            const page = await artifactStore.readBounded({ engagement_id: actor.engagementId, session_id: String(source.session_id), content_ref: input.sourceRef, offset: input.offset, length: input.length, max_response_bytes: 16 * 1024, principal_id: actor.id });
                            return { ...page, ...(page.next_cursor ? { nextOffset: Number(page.byte_offset) + Number(page.byte_length) } : {}) };
                        }
                        throw new ContractValidationError("unsupported_capability", "生命周期操作未启用");
                    }) };
                });
            }
            if (operation === "review.submit" && (request.reviewer_id !== principal.id || request.reviewer_kind !== "reviewer"))
                return error("authorization_error", "reviewer identity is bound to the authenticated principal");
            if (operation === "review.submit" && ["reviewer_capability", "reviewer_model", "prompt_digest", "ruleset_digest"].some((field) => Object.prototype.hasOwnProperty.call(request, field)))
                return error("authorization_error", "reviewer attestation is assigned by the authenticated transport");
            if (operation.startsWith("artifact.") || operation === "history.query" || operation === "review.pack" || operation === "review.submit" || operation === "work.transition" || operation === "coverage.record" || ["engagement.close", "engagement.reopen", "scope.revise", "scope.invalidate", "scope.query", "report.snapshot.commit", "coverage.snapshot", "coverage.manifest.commit", "action.audit.query"].includes(operation)) {
                const invalidRequest = validateOperationRequest(operation, request);
                if (invalidRequest) return invalidRequest;
            }
            const aliases: Record<string, string> = { "engagement.init": "init", "engagement.status": "status", "engagement.close": "engagementClose", "engagement.reopen": "engagementReopen", "scope.revise": "reviseScope", "scope.invalidate": "invalidateScope", "scope.query": "scopeQuery", "report.snapshot.commit": "reportSnapshotCommit", "adapter.status": "adapterStatus", "adapter.install": "adapterInstall", "adapter.remove": "adapterRemove", "adapter.config": "adapterConfig", "capability.status": "capabilityStatus", "audit.verify": "auditVerify", "audit.doctor": "auditDoctor", "audit.reconcile": "auditReconcile", "error.report": "errorReport", "snapshot.export": "snapshotExport", "resource.revise": "resourceRevise", "resource.patch": "resourcePatch", "resource.relation": "resourceRelation", "resource.impact": "resourceImpact", "context.build": "buildContext", "context.query": "buildContext", "proposal.submit": "submitProposal", "capture": "captureObservation", "capture.observation": "captureObservation", "proposal.list": "listProposals", "review.pack": "reviewPack", "review.submit": "submitReview", "admission.evaluate": "admitProposal", "admission.commit": "admitProposal", "admission": "admitProposal", "work.claim": "workClaim", "work.renew": "workRenew", "work.reclaim": "workReclaim", "work.transition": "workTransition", "work.query": "workQuery", "coverage.gate": "coverageGate", "coverage.manifest.commit": "coverageManifestCommit", "coverage.record": "coverageRecord", "coverage.query": "coverageQuery", "coverage.snapshot": "coverageSnapshot", "checkpoint.propose": "checkpointPropose", "checkpoint.commit": "checkpointCommit", "action.recommend": "actionRecommend", "action.host-decision": "actionHostDecision", "action.host-result": "actionHostResult", "action.reconcile": "actionReconcile", "action.audit.query": "actionAuditQuery", "control.list": "controlList", "control.observe": "observeControl", "access.observe": "observeAccess", "work.resume": "resume", "resource.query": "query", "evidence.query": "query", "artifact.session.bind": "artifactSessionBind", "artifact.store.begin": "artifactStoreBegin", "artifact.ingest_file": "artifactIngestFile", "artifact.store.append": "artifactStoreAppend", "artifact.store.commit": "artifactStoreCommit", "artifact.metadata": "artifactMetadata", "artifact.content.read": "artifactContentRead", "artifact.content.list": "artifactContentList", "artifact.session.output": "artifactSessionOutput", "history.query": "historyQuery", "artifact.search": "artifactSearch", "artifact.history.read": "artifactHistoryRead" };
            aliases["host.state"] = "hostState";
            const methodName = aliases[operation] ?? operation;
            if (operation === "admission.promote_l2")
                return (await api.promoteFinding(principal, request as unknown as PromotionL2));
            if (!Object.prototype.hasOwnProperty.call(api, methodName))
                return error("unsupported_capability", "operation is not supported", "complete-taric-runtime-gaps");
            return (await safe(async () => {
                if (methodName === "status") {
                    return (await api.status()) as ApiResponse<unknown>;
                }
                if (methodName === "init") {
                    if (Object.keys(request).some((field) => !["name", "scope", "contract_version", "tenant_id"].includes(field)))
                        return error("validation_error", "engagement identity and fields are assigned by Core");
                    if (request.name !== undefined && typeof request.name !== "string")
                        return error("validation_error", "engagement name must be a string");
                    if (request.tenant_id !== undefined && !isValidTenantId(request.tenant_id))
                        return error("validation_error", "tenant_id must be a non-empty string without leading or trailing whitespace");
                    if (principal.tenant_id !== undefined) {
                        if (!isValidTenantId(principal.tenant_id))
                            return error("validation_error", "principal tenant_id must be a non-empty string without leading or trailing whitespace");
                        if (request.tenant_id !== undefined && request.tenant_id !== principal.tenant_id)
                            return error("authorization_error", "principal tenant does not match requested tenant_id");
                    }
                    const tenantId = request.tenant_id !== undefined ? request.tenant_id : principal.tenant_id;
                    return (await api.init({ name: typeof request.name === "string" ? request.name : undefined, ...(tenantId !== undefined ? { tenant_id: tenantId } : {}), scope: request.scope as Parameters<CoreService["init"]>[0]["scope"] }));
                }
                if (methodName === "capabilityStatus")
                    return (await api.capabilityStatus(undefined)) as ApiResponse<unknown>;
                const method = api[methodName as keyof typeof api] as (p: Principal, r: Record<string, unknown>) => Promise<ApiResponse<unknown>>;
                return await method(principal, request);
            }));
        }
    };
    // 每次分发以主体租户运行：PostgreSQL 驱动据此在每个事务开始时绑定会话租户，RLS 覆盖事务内全部读写（含非 eb. 路由与 bootstrap）。
    return {
        ...runtime,
        dispatch: (operation: string, principal: Principal, request: Record<string, unknown>) => withTenantContext(principal?.tenant_id, () => runtime.dispatch(operation, principal, request)),
        resolveEngagementTenantId: (engagementId: string, principal?: Principal) => withTenantContext(principal?.tenant_id, () => store.resolveTenantId(engagementId)),
    };
}
function authorize(principal: Principal, operation: string, engagementId?: string): ApiResponse<{
    principal: Principal;
}> {
    if (!principal?.id || !principal.role || principal.transport_verified !== true || !verifiedPrincipals.has(principal))
        return error("authorization_error", "transport-verified principal is required");
    if (operation in deferred)
        return error("unsupported_capability", "operation is deferred", deferred[operation as keyof typeof deferred]);
    const contract = operationContract(operation);
    if (!contract || !contract.roles.includes(principal.role))
        return error("authorization_error", "principal role is not authorized for this operation");
    const requiredCapability = capabilityForOperation(operation);
    if (requiredCapability && !principal.capabilities?.includes(requiredCapability))
        return error("authorization_error", "principal lacks the required engagement capability");
    if (contract.engagement_scoped) {
        if (!engagementId)
            return error("validation_error", "engagement_id is required");
        if (operation !== "engagement.init" && ((principal.role !== "operator" && !principal.engagement_id) || (principal.engagement_id !== undefined && principal.engagement_id !== engagementId)))
            return error("authorization_error", "principal is not authorized for this engagement");
    }
    else if (engagementId && principal.engagement_id && principal.engagement_id !== engagementId) {
        return error("authorization_error", "principal is not authorized for this engagement");
    }
    return { ok: true as const, data: { principal } };
}
async function checkHostTransportSession(store: AuthorityStore, principal: Principal, engagementId: string, input: {
    work_run_id?: string;
    generation?: number;
    content?: Record<string, unknown>;
    request?: Record<string, unknown>;
}): Promise<ErrorEnvelope | undefined> {
    if (principal.role !== "host")
        return undefined;
    const body = input.request ?? {};
    const content = input.content ?? {};
    if (["session_id", "transport_session_id", "task_session_ref"].some((field) => Object.prototype.hasOwnProperty.call(body, field) || Object.prototype.hasOwnProperty.call(content, field)))
        return error("authorization_error", "session association is assigned by the trusted transport");

    const sessionId = verifiedTransportSessions.get(principal);
    if (!sessionId) {
        const runId = input.work_run_id ?? (typeof content.work_run_ref === "string" ? content.work_run_ref : undefined);
        if (runId) {
            const run = await store.getWorkRun(runId);
            if (run?.engagement_id === engagementId && typeof run.task_session_ref === "string")
                return error("authorization_error", "run-bound host writes require the matching transport session association");
        }
        return undefined;
    }

    const binding = (await store.artifactSessions({ engagement_id: engagementId, session_id: sessionId }))[0];
    if (!binding)
        return error("authorization_error", "trusted transport session has no persisted Engagement binding");
    if (binding.mode === "host-session") {
        const runId = input.work_run_id ?? (typeof content.work_run_ref === "string" ? content.work_run_ref : undefined);
        if (runId) {
            const run = await store.getWorkRun(runId);
            if (run?.engagement_id === engagementId && run.task_session_ref !== sessionId)
                return error("authorization_error", "WorkRun belongs to another trusted transport session");
            const owner = run?.owner as Record<string, unknown> | undefined;
            if (run?.engagement_id === engagementId && owner?.host_id !== principal.id)
                return error("authorization_error", "WorkRun belongs to another host principal");
        }
        return undefined;
    }

    if (binding.owner_host !== principal.id)
        return error("authorization_error", "transport principal does not own the run-bound session");
    if (!input.work_run_id || !Number.isSafeInteger(input.generation))
        return error("validation_error", "run-bound host writes require the WorkRun and generation from the trusted session binding");
    if (input.work_run_id !== binding.work_run_id || input.generation !== binding.generation)
        return error("stale_version", "host write does not match the persisted run-bound session generation");
    if (typeof content.work_run_ref === "string" && content.work_run_ref !== binding.work_run_id)
        return error("stale_version", "proposal WorkRun reference does not match the persisted session binding");
    if (typeof content.attempt_ref === "string" && content.attempt_ref !== binding.attempt_id)
        return error("stale_version", "proposal Attempt reference does not match the persisted session binding");
    if (typeof content.generation === "number" && content.generation !== binding.generation)
        return error("stale_version", "proposal generation does not match the persisted session binding");
    return undefined;
}
function checkArtifactTransportSession(principal: Principal, requestSessionId: string): ErrorEnvelope | undefined {
    if (principal.role !== "host")
        return undefined;
    const sessionId = verifiedTransportSessions.get(principal);
    return sessionId !== undefined && requestSessionId !== sessionId
        ? error("authorization_error", "Artifact session must match the trusted transport session")
        : undefined;
}
async function hostTransportAttribution(store: AuthorityStore, principal: Principal, engagementId: string, workRunId?: string, generation?: number): Promise<{ attempt_id?: string; session_id?: string } | undefined> {
    if (principal.role !== "host" || !workRunId)
        return undefined;
    const sessionId = verifiedTransportSessions.get(principal);
    if (!sessionId)
        return undefined;
    const run = await store.getWorkRun(workRunId);
    if (!run || run.engagement_id !== engagementId || run.task_session_ref !== sessionId || !Number.isSafeInteger(generation) || generation !== run.generation)
        return undefined;
    const binding = (await store.artifactSessions({ engagement_id: engagementId, session_id: sessionId }))[0];
    if (binding?.mode === "run-bound")
        return { attempt_id: binding.attempt_id, session_id: binding.session_id };
    return { attempt_id: typeof run.attempt_ref === "string" ? run.attempt_ref : undefined, session_id: sessionId };
}
function capabilityForOperation(operation: string): PrincipalCapability | undefined {
    if (operationContract(operation)?.capability) return operationContract(operation)!.capability as PrincipalCapability;
    if (operation === "eb.processing.authorize") return "operator";
    if (operation.startsWith("eb.")) return "work";
    if (operation === "admission.promote_l2")
        return "writer";
    if (["context.build", "context.query", "query", "resource.query", "evidence.query", "proposal.list", "review.pack", "control.list", "host.state", "engagement.status", "work.query", "coverage.gate", "coverage.query", "coverage.snapshot", "scope.query", "action.audit.query"].includes(operation))
        return "read";
    if (["proposal.submit", "capture.observation", "checkpoint.propose", "action.recommend"].includes(operation))
        return "propose";
    if (operation === "review.submit" || operation === "review.get")
        return "review";
    if (["admission.evaluate", "admission.commit"].includes(operation))
        return "admit";
    if (["work.claim", "work.renew", "work.reclaim", "work.transition", "work.resume", "error.report"].includes(operation))
        return "work";
    if (operation === "coverage.record")
        return "propose";
    if (["engagement.close", "engagement.reopen", "scope.revise", "scope.invalidate", "coverage.manifest.commit"].includes(operation))
        return "operator";
    if (operation === "report.snapshot.commit")
        return "propose";
    if (["checkpoint.commit"].includes(operation))
        return "checkpoint";
    if (["action.host-decision", "action.host-result", "action.reconcile"].includes(operation))
        return "action";
    if (["audit.verify", "audit.doctor", "audit.reconcile", "snapshot.export"].includes(operation))
        return "audit";
    if (operation === "artifact.content.read")
        return "content_read";
    if (["history.query", "artifact.search", "artifact.history.read"].includes(operation))
        return "history_read";
    if (operation.startsWith("artifact."))
        return "content";
    if (["resource.revise", "resource.patch", "resource.relation", "resource.impact"].includes(operation))
        return "propose";
    if (["engagement.init", "capability.status"].includes(operation))
        return "operator";
    return undefined;
}
function freezeAccessValue<T>(value: T): T {
    if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
    for (const item of Object.values(value as Record<string, unknown>)) freezeAccessValue(item);
    return Object.freeze(value);
}
function operationInputSchema(requestContract: string): Record<string, unknown> {
    const definitions = coreSchema.$defs as Record<string, Record<string, unknown>>;
    const root = structuredClone(definitions[requestContract]);
    const referenced: Record<string, unknown> = {};
    const collect = (value: unknown): void => {
        if (!value || typeof value !== "object") return;
        if (!Array.isArray(value)) {
            const ref = (value as Record<string, unknown>).$ref;
            if (typeof ref === "string" && ref.startsWith("#/$defs/")) {
                const name = ref.slice("#/$defs/".length).split("/")[0]!;
                if (!(name in referenced)) {
                    referenced[name] = structuredClone(definitions[name]);
                    collect(referenced[name]);
                }
            }
        }
        for (const child of Object.values(value)) collect(child);
    };
    collect(root);
    return { ...root, ...(Object.keys(referenced).length ? { $defs: referenced } : {}) };
}
/** Validate the shared request contract before a transport invokes dispatch. */
export function validateOperationRequest(operation: string, request: unknown): ErrorEnvelope | undefined {
    const contract = operationContract(operation);
    if (!contract) return error("unsupported_capability", "operation is not supported");
    let validate = operationRequestValidators.get(contract.request);
    if (!validate) {
        validate = schemaValidator.compile(operationInputSchema(contract.request));
        operationRequestValidators.set(contract.request, validate);
    }
    if (!validate(request)) return error("validation_error", `invalid ${operation} request`, undefined, normalizeDiagnosticDetails(validate.errors, contract.request));
    return undefined;
}
/** Core-owned, immutable operation metadata for adapters and transports. */
export function describeOperationAccess(): readonly OperationAccessDescription[] {
    return Object.freeze(operationContracts.map((contract) => freezeAccessValue({
        operation: contract.operation,
        request_contract: contract.request,
        request_schema: operationInputSchema(contract.request),
        roles: Object.freeze([...contract.roles]),
        ...(capabilityForOperation(contract.operation) ? { required_capability: capabilityForOperation(contract.operation) } : {}),
        engagement_scoped: contract.engagement_scoped,
        idempotent: contract.idempotent,
        mutates_authority: contract.mutates_authority,
    } satisfies OperationAccessDescription)));
}
function defaultContentRoot(store: AuthorityStore): string {
    if (store.filename === ":postgresql:") throw new ContractValidationError("validation_error", "shared authority requires an explicit content root");
    return store.filename === ":memory:" ? join(tmpdir(), "taric-content", uuidv7()) : join(dirname(store.filename), "content");
}
function strictJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => item === undefined ? null : strictJsonValue(item));
    if (!value || typeof value !== "object") return value === undefined ? null : value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).map(([key, item]) => [key, strictJsonValue(item)]));
}
async function safe<T>(operation: () => ApiResponse<T> | Promise<ApiResponse<T>>): Promise<ApiResponse<T>> {
    try {
        const response = await operation();
        return response.ok ? { ...response, data: strictJsonValue(response.data) as T } : response;
    }
    catch (cause) {
        if (cause instanceof ContractValidationError) {
            return error(cause.code, cause.message, undefined, normalizeDiagnosticDetails(cause.details));
        }
        if (cause instanceof InvalidCursorError || cause instanceof ContextBudgetError)
            return error(cause.code, cause.message);
        // Unknown exceptions never cross a transport boundary. Error codes are
        // declared by typed errors above; free-form messages are not classified.
        return error("internal_error", "internal error");
    }
}
function error(code: ApiErrorCode, message: string, follow_up?: string, details?: DiagnosticDetails): ErrorEnvelope {
    return { ok: false, error: { code, message, follow_up, ...(details ? { details } : {}) } };
}
