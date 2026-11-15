import workbenchFixtures from "./helpers/workbench-contract-fixtures.json" with { type: "json" };
import { ebJobContractFixtures } from "./helpers/ez-buddy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { uuidv7 as randomUUID } from "../dist/index.js";

const { coreSchema: contractSchema, contractNames } = await import("@taric/schemas");
const { schemaValidator } = await import("../dist/validation.js");
schemaValidator.addSchema(contractSchema);


const base = () => ({
  id: randomUUID(), schema_version: "1.0.0", engagement_id: randomUUID(),
  created_at: "2026-10-09T00:00:00.000Z",
  provenance: { host_id: "test-host", producer_id: "test-agent", source_kind: "worker" },
});
const fixtures = {
  ...ebJobContractFixtures,
  ...Object.fromEntries(Object.entries(workbenchFixtures).map(([name, fixture]) => [name, () => structuredClone(fixture)])),
  ebProcessingReadRequest: () => ({ engagementId: randomUUID(), execution: fixtures.ebJobExecution(), sourceRef: "正文@v1" }),
  ebPrincipal: () => ({ role: "host", id: "主机一", engagementId: randomUUID() }),
  ebFence: () => ({ workItemId: randomUUID(), runId: randomUUID(), attemptId: randomUUID(), generation: 1, owner: "主机一", managerEpoch: 1 }),
  ebJobExecution: () => ({ kind: "review", jobId: randomUUID(), workItemId: randomUUID(), fence: fixtures.ebFence(), input: { "输入": true } }),
  ebReconciliationReceipt: () => ({ supervisorIncarnation: "监管一", inventoryDigest: `sha256:${"a".repeat(64)}`, observedAt: "2026-11-07T00:00:00.000Z", unresolvedIds: [], signature: "a".repeat(64) }),
  ebAuthorityActivateRequest: () => ({ engagementId: randomUUID(), requestId: "激活一", expectedRevision: 0, supervisorIncarnation: "监管一", recoveryIncarnation: "恢复一", approvedBuildDigest: `sha256:${"a".repeat(64)}` }),
  ebAuthorityReadyRequest: () => ({ engagementId: randomUUID(), requestId: "盘点一", expectedRevision: 1, managerEpoch: 1, reconciliationReceipt: fixtures.ebReconciliationReceipt() }),
  ebAuthorityResult: () => ({ managerEpoch: 1, revision: 1, executionGeneration: 0 }),
  ebHistorySourceRef: () => ({ ref: "history:项目:会话:main:1", hash: `sha256:${"a".repeat(64)}`, watermark: 1, visibility: "shared", assignmentId: null }),
  ebHistoryAppendRequest: () => ({ engagementId: randomUUID(), requestId: randomUUID(), sessionId: "会话一", branchId: "main", sequence: 1, previousHash: null, event: { role: "user", text: "开始" } }),
  ebHistoryAppendResult: () => ({ sessionId: "会话一", branchId: "main", sequence: 1, ref: "history:项目:会话:main:1", hash: `sha256:${"a".repeat(64)}`, watermark: 1, visibility: "shared", assignmentId: null, sourceRef: fixtures.ebHistorySourceRef() }),
  ebHistoryBarrierRequest: () => ({ engagementId: randomUUID(), sessionId: "会话一", branchId: "main", throughSequence: 1 }),
  ebHistoryBarrierResult: () => ({ sessionId: "会话一", branchId: "main", complete: true, watermark: 1, headHash: `sha256:${"a".repeat(64)}` }),
  ebContextInstallRequest: () => ({ engagementId: randomUUID(), requestId: randomUUID(), sessionId: "会话一", expectedRevision: 0, sourceWatermark: 1, messages: [{ role: "user", text: "开始" }] }),
  ebContextInstallResult: () => ({ sessionId: "会话一", revision: 1, digest: `sha256:${"a".repeat(64)}`, sourceWatermark: 1, messages: [{ role: "user", text: "开始" }] }),
  ebContextQueryRequest: () => ({ engagementId: randomUUID(), sessionId: "会话一" }),
  ebContextQueryResult: () => fixtures.ebContextInstallResult(),
  scope: () => ({ ...base(), allowed_targets: ["https://example.test"], excluded_targets: [], rules_of_engagement_ref: "roe-1" }),
  scopeRevision: () => ({ ...base(), scope_ref: randomUUID(), revision: 1, policy: { allowed_targets: ["example.test"], excluded_targets: [], protocols: ["https"], ports: [{ from: 443, to: 443 }], methods: ["GET"], dns: { require_pinned_addresses: true, reject_private_addresses: true, max_addresses: 8 }, redirects: { max_hops: 2, same_scope_only: true }, valid_from: "2026-10-09T00:00:00.000Z", valid_until: "2026-10-10T00:00:00.000Z" }, roe_artifact_ref: "roe@v1", roe_artifact_version: 1, roe_content_hash: `sha256:${"a".repeat(64)}`, policy_digest: `sha256:${"b".repeat(64)}`, approval_status: "approved", approved_by: "operator", approved_at: "2026-10-09T00:00:00.000Z" }),
  scopeInvalidation: () => ({ ...base(), scope_ref: randomUUID(), scope_revision_ref: randomUUID(), reason: "authorization withdrawn", actor_id: "operator", invalidated_at: "2026-10-09T00:00:00.000Z", idempotency_key: "scope-invalidate-1" }),
  engagement: () => ({ ...base(), name: "test", scope_ref: randomUUID(), status: "active" }),
  reportSnapshot: () => ({ ...base(), manifest_ref: randomUUID(), manifest_digest: `sha256:${"a".repeat(64)}`, scope_revision_ref: randomUUID(), policy_digest: `sha256:${"b".repeat(64)}`, resource_revision_refs: [randomUUID()], coverage_read_seq: 12, coverage_snapshot_digest: `sha256:${"c".repeat(64)}`, coverage_gate_digest: `sha256:${"d".repeat(64)}`, coverage_can_close: true, coverage_complete_domain: true, coverage_gap_kinds: [], evidence_read_seq: 12, evidence_refs: [randomUUID()], evidence_snapshot_hash: `sha256:${"e".repeat(64)}`, report_artifact_session_id: "report-session", report_artifact_ref: "report@v1", report_artifact_id: randomUUID(), report_artifact_version: 1, report_artifact_digest: `sha256:${"f".repeat(64)}`, authority_read_seq: 12, snapshot_digest: `sha256:${"1".repeat(64)}`, committed_at: "2026-10-09T00:00:00.000Z" }),
  closeDecision: () => ({ ...base(), decision: "closed", report_snapshot_ref: randomUUID(), actor_id: "operator", reason: "engagement complete", expected_authority_seq: 13, snapshot_read_seq: 12, scope_revision_ref: randomUUID(), policy_digest: `sha256:${"a".repeat(64)}`, coverage_snapshot_digest: `sha256:${"b".repeat(64)}`, evidence_snapshot_hash: `sha256:${"c".repeat(64)}`, resource_revision_refs: [randomUUID()], decided_at: "2026-10-09T00:00:00.000Z" }),
  resource: () => ({ ...base(), kind: "resource", asset_type: "endpoint", identity: { origin: "https://example.test", method: "GET", path: "/" }, revision: 1 }),
  observation: () => ({ ...base(), resource_ref: randomUUID(), observed_at: "2026-10-09T00:00:00.000Z", statement: "Observed response", artifact_refs: [{ host_ref: "host-artifact:1" }] }),
  relation: () => ({ ...base(), from_ref: randomUUID(), from_type: "resource", predicate: "calls", to_ref: randomUUID(), to_type: "resource", version: 1, source_observation_refs: [randomUUID()], valid_from: "2026-10-09T00:00:00.000Z", criticality: "medium" }),
  claim: () => ({ ...base(), proposition: "Resource has property", status: "proposed", evidence_refs: [], limitations: [] }),
  workItem: () => ({ ...base(), title: "Review endpoint", status: "queued", acceptance_criteria: ["reviewed"] }),
  evidence: () => ({ ...base(), artifact_ref: { host_ref: "host-artifact:1" }, observed_at: "2026-10-09T00:00:00.000Z", limitations: [] }),
  finding: () => ({ ...base(), title: "Finding", claim_refs: [randomUUID()], evidence_refs: [randomUUID()], review_ref: randomUUID(), policy_digest: `sha256:${"a".repeat(64)}`, status: "verified" }),
  coverageCell: () => ({ ...base(), resource_ref: randomUUID(), test_category: "access-control", status: "blocked_by_control", limitations: [] }),
  coverageManifest: () => ({ ...base(), scope_revision_ref: randomUUID(), policy_digest: `sha256:${"a".repeat(64)}`, manifest_digest: `sha256:${"b".repeat(64)}`, expected_cells: [{ resource_ref: randomUUID(), test_category: "access-control", conditions: ["role=user"] }] }),
  negativeObservation: () => ({ ...base(), statement: "bounded negative observation", method: "GET /", baseline_ref: randomUUID(), tested_resource_refs: [randomUUID()], conditions: ["role=user"], evidence_refs: [], limitations: ["single identity"], bounded: true, tested_at: "2026-10-09T00:00:00.000Z" }),
  proposal: () => ({ ...base(), subject_type: "observation", content_hash: `sha256:${"a".repeat(64)}`, status: "pending", expected_version: 0 }),
  proposalCandidate: () => ({ schema_version: "1.0.0", engagement_id: randomUUID(), kind: "claim", proposition: "candidate", status: "proposed", evidence_refs: [], limitations: [] }),
  proposalEnvelope: () => ({ engagement_id: randomUUID(), subject_type: "claim", expected_version: 0, content: fixtures.proposalCandidate() }),
  proposalProvenance: () => ({ host_id: "pi", producer_id: "model", source_kind: "model" }),
  promotionL2: () => ({ engagement_id: randomUUID(), proposal_id: randomUUID(), target_id: randomUUID(), expected_version: 1, input_hash: `sha256:${"a".repeat(64)}`, evidence_snapshot_hash: `sha256:${"b".repeat(64)}`, policy_digest: `sha256:${"c".repeat(64)}`, review_refs: [randomUUID()] }),
  review: () => ({ ...base(), proposal_ref: randomUUID(), reviewer_id: "reviewer-b", reviewer_kind: "reviewer", input_hash: `sha256:${"a".repeat(64)}`, verdict: "pass" }),
  reviewPackRequest: () => ({ engagement_id: randomUUID(), proposal_id: randomUUID() }),
  reviewSubmitRequest: () => ({ engagement_id: randomUUID(), proposal_id: randomUUID(), reviewer_id: "reviewer-b", reviewer_kind: "reviewer", input_hash: `sha256:${"a".repeat(64)}`, evidence_snapshot_hash: `sha256:${"b".repeat(64)}`, policy_digest: `sha256:${"c".repeat(64)}`, verdict: "pass" }),
  protectiveControl: () => ({ ...base(), name: "WAF", layer: "edge", resource_ref: randomUUID(), control_kind: "waf" }),
  controlObservation: () => ({ ...base(), control_ref: randomUUID(), outcome: "inconclusive", observed_at: "2026-10-09T00:00:00.000Z", evidence_refs: [], limitations: [] }),
  accessDecisionObservation: () => ({ ...base(), resource_ref: randomUUID(), identity_ref: randomUUID(), operation: "GET /", decision: "deny", observed_at: "2026-10-09T00:00:00.000Z", conditions: [], evidence_refs: [] }),
  attempt: () => ({ ...base(), work_item_ref: randomUUID(), status: "running", generation: 1 }),
  workRun: () => ({ ...base(), work_item_ref: randomUUID(), status: "running", generation: 1 }),
  workQueryRequest: () => ({ engagement_id: randomUUID() }),
  workTransitionRequest: () => ({ engagement_id: randomUUID(), work_run_id: randomUUID(), generation: 1, status: "running" }),
  coverageGateResult: () => ({ can_close: true, action_authorized: false, gaps: [] }),
  coverageRecordRequest: () => ({ engagement_id: randomUUID(), resource_ref: randomUUID(), scope_revision_ref: randomUUID(), policy_digest: `sha256:${"a".repeat(64)}`, test_category: "access-control", status: "not_tested", limitations: [], expected_version: 0 }),
  coverageQueryRequest: () => ({ engagement_id: randomUUID() }),
  coverageSnapshotRequest: () => ({ engagement_id: randomUUID(), visibility_mode: "complete", page_size: 20 }),
  coverageManifestCommitRequest: () => ({ engagement_id: randomUUID(), scope_revision_ref: randomUUID(), policy_digest: `sha256:${"a".repeat(64)}`, expected_cells: [{ resource_ref: randomUUID(), test_category: "access-control", conditions: ["role=user"] }], idempotency_key: "manifest-1" }),
  actionAuditQueryRequest: () => ({ engagement_id: randomUUID(), page_size: 20 }),
  scopeRevisionRequest: () => ({ engagement_id: randomUUID(), scope_id: randomUUID(), expected_version: 1, policy: { allowed_targets: ["example.test"], excluded_targets: [], protocols: ["https"], ports: [{ from: 443, to: 443 }], methods: ["GET"], dns: { require_pinned_addresses: true, reject_private_addresses: true, max_addresses: 8 }, redirects: { max_hops: 2, same_scope_only: true }, valid_from: "2026-10-09T00:00:00.000Z", valid_until: "2026-10-10T00:00:00.000Z" }, roe_artifact_ref: "roe@v1", roe_artifact_version: 1, idempotency_key: "scope-revision-1" }),
  scopeInvalidateRequest: () => ({ engagement_id: randomUUID(), scope_id: randomUUID(), scope_revision_ref: randomUUID(), expected_version: 1, reason: "authorization withdrawn", idempotency_key: "scope-invalidate-1" }),
  scopeQueryRequest: () => ({ engagement_id: randomUUID(), scope_id: randomUUID(), page_size: 20 }),
  reportSnapshotCommitRequest: () => ({ engagement_id: randomUUID(), expected_authority_seq: 12, manifest_ref: randomUUID(), manifest_digest: `sha256:${"a".repeat(64)}`, scope_revision_ref: randomUUID(), resource_revision_refs: [randomUUID()], coverage_read_seq: 12, coverage_snapshot_digest: `sha256:${"b".repeat(64)}`, report_artifact_session_id: "report-session", report_artifact_ref: "report@v1", idempotency_key: "report-snapshot-1" }),
  engagementCloseRequest: () => ({ engagement_id: randomUUID(), expected_engagement_version: 2, expected_authority_seq: 13, report_snapshot_ref: randomUUID(), reason: "engagement complete", idempotency_key: "engagement-close-1" }),
  engagementReopenRequest: () => ({ engagement_id: randomUUID(), expected_engagement_version: 3, expected_authority_seq: 16, close_decision_ref: randomUUID(), reason: "additional verification required", idempotency_key: "engagement-reopen-1" }),
  checkpoint: () => ({ ...base(), work_item_ref: randomUUID(), work_run_ref: randomUUID(), attempt_ref: randomUUID(), generation: 1, target_version: 1, work_item_version: 1, scope_version: 0, owner: { host_id: "pi", agent_id: "worker" }, lease_expires_at: "2026-10-09T00:02:00.000Z", source_read_seq: 1, completed_steps: [], next_steps: [], observation_refs: [], evidence_refs: [], negative_results: [], unresolved_work: [], host_decision_refs: [], external_action_state: "none", budget: {}, draft_refs: [], handoff_refs: [], action_refs: [], tool_result_refs: [], context_manifest: { context_snapshot_id: randomUUID(), read_seq: 1, builder_version: "context/1.0" } }),
  actionIntent: () => ({ ...base(), target: "host-ref", method: "inspect", status: "recommended", mode: "llm_recommend" }),
  artifactSessionBinding: () => ({ engagement_id: randomUUID(), session_id: "session-1", root: "/tmp/session-1", mode: "host-session" }),
  artifactStoreBegin: () => ({ engagement_id: randomUUID(), session_id: "session-1", payload_kind: "binary", media_type: "application/octet-stream" }),
  artifactIngestFile: () => ({ engagement_id: randomUUID(), session_id: "session-1", path: "/session-1/tool-output.bin", authorize_spool_access: true, payload_kind: "binary", media_type: "application/octet-stream", delete_source: true }),
  artifactStoreAppend: () => ({ engagement_id: randomUUID(), session_id: "session-1", upload_id: "upload-1", ordinal: 0, chunk_hash: `sha256:${"a".repeat(64)}`, data: "YQ==", encoding: "base64" }),
  artifactStoreCommit: () => ({ engagement_id: randomUUID(), session_id: "session-1", upload_id: "upload-1", total_bytes: 1, content_hash: `sha256:${"a".repeat(64)}` }),
  artifactContentRead: () => ({ engagement_id: randomUUID(), session_id: "session-1", content_ref: "artifact-1@v1", offset: 0, length: 1 }),
  artifactContentList: () => ({ engagement_id: randomUUID(), session_id: "session-1", page_size: 10 }),
  artifactSessionOutput: () => ({ engagement_id: randomUUID(), session_id: "session-1", page_size: 10, include_content: false }),
  historyQueryRequest: () => ({ engagement_id: randomUUID(), session_id: "session-1" }),
  artifactSearchRequest: () => ({ engagement_id: randomUUID(), session_id: "session-1", query: "checkpoint" }),
  artifactHistoryReadRequest: () => ({ engagement_id: randomUUID(), session_id: "session-1", content_ref: "artifact-1@v1" }),
  emptyRequest: () => ({}),
  engagementInitRequest: () => ({ scope: { allowed_targets: ["https://example.test"], excluded_targets: [], rules_of_engagement_ref: "roe:test" } }),
  engagementStatusRequest: () => ({ engagement_id: randomUUID() }),
  engagementIdRequest: () => ({ engagement_id: randomUUID() }),
  adapterHostRequest: () => ({ host: "pi" }),
  adapterConfigRequest: () => ({ host: "pi", config: { enabled: true } }),
  contextRequest: () => ({ engagement_id: randomUUID(), budget: 4000, filters: { kind: "claim" } }),
  queryRequest: () => ({ engagement_id: randomUUID(), page_size: 100, trust_level: "L2" }),
  proposalListRequest: () => ({ engagement_id: randomUUID(), page_size: 100 }),
  admissionRequest: () => ({ engagement_id: randomUUID(), proposal_id: randomUUID(), expected_version: 0, policy_digest: `sha256:${"a".repeat(64)}` }),
  hostStateRequest: () => ({ engagement_id: randomUUID(), limit: 100 }),
  workClaimRequest: () => ({ engagement_id: randomUUID(), work_item_id: randomUUID(), agent_id: "worker" }),
  workRenewRequest: () => ({ engagement_id: randomUUID(), work_run_id: randomUUID(), generation: 1 }),
  workReclaimRequest: () => ({ engagement_id: randomUUID(), work_run_id: randomUUID(), agent_id: "worker" }),
  workResumeRequest: () => ({ engagement_id: randomUUID(), work_run_id: randomUUID() }),
  checkpointProposeContent: () => ({ source_read_seq: 0, completed_steps: [], next_steps: [], observation_refs: [], evidence_refs: [], negative_results: [], unresolved_work: [], host_decision_refs: [], external_action_state: "none", budget: {}, draft_refs: [], handoff_refs: [], action_refs: [], tool_result_refs: [], context_manifest: {} }),
  checkpointCommitContent: () => ({ ...fixtures.checkpointProposeContent(), work_item_ref: randomUUID(), work_run_ref: randomUUID(), attempt_ref: randomUUID(), generation: 1, target_version: 1, work_item_version: 1, scope_version: 1, owner: { host_id: "host", agent_id: "worker" }, lease_expires_at: "2026-11-06T12:00:00Z" }),
  checkpointProposeRequest: () => ({ engagement_id: randomUUID(), work_run_id: randomUUID(), generation: 1, checkpoint: fixtures.checkpointProposeContent() }),
  checkpointCommitRequest: () => ({ engagement_id: randomUUID(), work_run_id: randomUUID(), generation: 1, checkpoint: fixtures.checkpointCommitContent() }),
  auditReconcileRequest: () => ({ action: "preview" }),
  errorReportRequest: () => ({ engagement_id: randomUUID(), message: "tool failed" }),
  snapshotExportRequest: () => ({ engagement_id: randomUUID(), as_of: 0 }),
  resourceRevisionRequest: () => ({ engagement_id: randomUUID(), asset_type: "route", identity: { route: "/test" }, variant: { method: "GET", path_template: "/test" }, content_hash: `sha256:${"a".repeat(64)}`, source_observation_refs: [randomUUID()] }),
  patchSetRequest: () => ({ engagement_id: randomUUID(), base_generation: 0, read_set: [], write_set: [], operations: [{ op: "replace", entity_id: randomUUID(), changes: { name: "updated" } }], source_observation_refs: [randomUUID()] }),
  relationRequest: () => ({ engagement_id: randomUUID(), from_ref: randomUUID(), predicate: "depends_on", to_ref: randomUUID(), source_observation_refs: [randomUUID()] }),
  resourceImpactRequest: () => ({ engagement_id: randomUUID(), source_id: randomUUID(), limit: 100 }),
  proposalSubmitRequest: () => ({ engagement_id: randomUUID(), subject_type: "claim", expected_version: 0, content: { schema_version: "1.0.0", engagement_id: randomUUID(), kind: "claim", proposition: "candidate", status: "proposed", evidence_refs: [], limitations: [] } }),
  captureObservationRequest: () => ({ engagement_id: randomUUID(), observation: { schema_version: "1.0.0", engagement_id: randomUUID(), kind: "observation", resource_ref: randomUUID(), observed_at: "2026-11-06T12:00:00Z", statement: "observed", artifact_refs: [] } }),
  actionRecommendRequest: () => ({ engagement_id: randomUUID(), target: "/test", method: "GET", rationale: "verify" }),
  actionHostDecisionRequest: () => ({ engagement_id: randomUUID(), work_run_id: randomUUID(), action_id: randomUUID(), generation: 1, mode: "host_hitl", status: "authorized" }),
  actionHostResultRequest: () => ({ engagement_id: randomUUID(), work_run_id: randomUUID(), action_id: randomUUID(), generation: 1, mode: "host_hitl", status: "unknown" }),
  actionReconcileRequest: () => ({ engagement_id: randomUUID(), work_run_id: randomUUID(), action_id: randomUUID(), generation: 1, status: "executed", result_ref: "result:1" }),
  controlObserveRequest: () => ({ engagement_id: randomUUID(), resource_ref: randomUUID(), operation: "GET", conditions: [], outcome: "inconclusive", decision_layer: "unknown", origin_reached: "unknown", origin_outcome: "unknown", evidence_refs: [], limitations: [] }),
  accessObserveRequest: () => ({ engagement_id: randomUUID(), resource_ref: randomUUID(), operation: "GET", conditions: [], decision: "unknown", decision_layer: "unknown", origin_reached: "unknown", origin_outcome: "unknown", evidence_refs: [], limitations: [] }),
  coverageGateRequest: () => ({ engagement_id: randomUUID() }),
  patchRelationCandidate: () => ({ from_ref: randomUUID(), to_ref: randomUUID(), predicate: "depends_on", source_observation_refs: [randomUUID()] }),
  auditEvent: () => ({ event_id: randomUUID(), commit_seq: 1, event_type: "record.commit", created_at: "2026-10-09T00:00:00.000Z", hash: `sha256:${"a".repeat(64)}` }),
  apiSuccess: () => ({ ok: true, data: {} }),
  apiError: () => ({ ok: false, error: { code: "validation_error", message: "invalid" } }),
  resourceRevision: () => ({ ...base(), id: "01933f30-7b00-7abc-8def-0123456789ab", resource_ref: randomUUID(), revision: 1, logical_identity: { host: "example.test" }, variant: { method: "GET", path_template: "/" }, content_hash: `sha256:${"a".repeat(64)}`, source_observation_refs: [randomUUID()], valid_from: "2026-10-09T00:00:00.000Z" }),
  testHypothesis: () => ({ ...base(), title: "Test hypothesis", proposition: "Response differs by role", status: "proposed", version: 1, source_observation_refs: [randomUUID()], limitations: ["one principal"], valid_from: "2026-10-09T00:00:00.000Z", criticality: "medium" }),
  attackPath: () => ({ ...base(), title: "Attack path", status: "proposed", version: 1, steps: [{ subject_type: "resource_revision", subject_ref: randomUUID() }], source_observation_refs: [randomUUID()], valid_from: "2026-10-09T00:00:00.000Z", criticality: "high" }),
  patchSet: () => ({ ...base(), base_generation: 1, read_set: [{ entity_ref: randomUUID(), version: 1 }], write_set: [{ entity_ref: randomUUID(), base_version: 1 }], operations: ["replace_property"], source_refs: [randomUUID()], content_hash: `sha256:${"b".repeat(64)}`, merge_status: "merged" }),
  conflict: () => ({ ...base(), subject_ref: randomUUID(), field_path: "status", base_version: 1, current_version: 2, candidates: [{ value: "open", source_refs: [randomUUID()] }, { value: "closed", source_refs: [randomUUID()] }], source_refs: [randomUUID(), randomUUID()], diff: { status: "closed" }, merge_status: "open" }),
  impactEvent: () => ({ ...base(), source_ref: randomUUID(), changed_dependency_ref: randomUUID(), affected_refs: [randomUUID()], criticality: "high", disposition: "requires_revalidation", reason_code: "resource_changed" }),
  protectiveControlRevision: () => ({ ...base(), control_ref: randomUUID(), revision: 1, layer: "edge", protected_resource_revision_refs: [randomUUID()], identity_conditions: ["anonymous"], network_conditions: ["https"], valid_from: "2026-10-09T00:00:00.000Z", source_observation_refs: [randomUUID()] }),
  controlApplicabilityEvent: () => ({ ...base(), subject_refs: [randomUUID()], changed_dependency_ref: randomUUID(), affected_current_view_refs: [randomUUID()], disposition: "requires_revalidation", reason_code: "control_changed", committed_at: "2026-10-09T00:00:00.000Z" }),
};

const validators = new Map(contractNames.map((name) => [name, schemaValidator.compile({ $ref: `${contractSchema.$id}#/$defs/${name}` })]));
const compileSchema = (name) => validators.get(name);

for (const name of contractNames) {
  test(name.startsWith("eb") ? `${name} 接受合法夹具并拒绝非法夹具` : `${name} accepts valid fixture and rejects invalid fixture`, () => {
    const validate = compileSchema(name);
    assert.equal(validate(fixtures[name]()), true, JSON.stringify(validate.errors));
    const invalid = fixtures[name]();
    if (invalid === null || typeof invalid !== "object") {
      assert.equal(validate({ 不合法对象: true }), name === "ebJsonValue");
      assert.equal(validate(undefined), false);
      return;
    }
    if (name === "ebJsonObject" || name === "ebJsonValue") {
      assert.equal(validate(undefined), false);
      assert.equal(validate({ 合法扩展: true }), true);
      return;
    }
    if ("engagement_id" in invalid) delete invalid.engagement_id;
    else if (contractSchema.$defs[name].required?.length) delete invalid[contractSchema.$defs[name].required[0]];
    else if (name === "apiSuccess") delete invalid.data;
    else if (name === "apiError") delete invalid.error;
    else if (name === "auditEvent") delete invalid.event_type;
    else if (name === "proposalProvenance") delete invalid.source_kind;
    else if (name === "coverageGateResult") delete invalid.can_close;
    else {
      const [property, propertySchema] = Object.entries(contractSchema.$defs[name].properties ?? {})[0] ?? [];
      if (property) {
        invalid[property] = propertySchema.enum ? "__invalid__" : null;
      } else {
        invalid.unexpected = true;
      }
    }
    assert.equal(validate(invalid), false);
    const extra = fixtures[name]();
    extra.unexpected = true;
    if (!["recordBase", "scope", "engagement", "resource", "observation", "relation", "claim", "workItem", "evidence", "finding", "coverageCell", "proposal", "review", "proposalCandidate"].includes(name)) assert.equal(validate(extra), false);
  });
}

test("reference schemas reject malformed UUID identifiers", () => {
  const validate = compileSchema("relation");
  const invalid = fixtures.relation();
  invalid.to_ref = "not-a-uuid";
  assert.equal(validate(invalid), false);
});

test("Artifact references require either an external locator or an opaque content reference", () => {
  const validate = schemaValidator.compile({ $ref: `${contractSchema.$id}#/$defs/artifactReference` });
  const local = { content_ref: `${randomUUID()}@v1`, artifact_id: randomUUID(), version: 1, storage_mode: "taric_stored", content_status: "available", payload_kind: "binary", media_type: "application/octet-stream", byte_length: 1, chunk_count: 1, content_hash: `sha256:${"a".repeat(64)}` };
  assert.equal(validate(local), true, JSON.stringify(validate.errors));
  const external = { host_ref: "opaque-host-ref", storage_mode: "external", content_status: "external" };
  assert.equal(validate(external), true, JSON.stringify(validate.errors));
  assert.equal(validate({ media_type: "application/octet-stream" }), false);
  assert.equal(validate({ ...local, arbitrary_path: "/tmp/payload" }), false);
});

for (const reportBytesBase64 of ["AB==", "AAB="]) {
  test(`报告内容合同拒绝尾部未使用位非零的编码 ${reportBytesBase64}`, () => {
    const validate = compileSchema("ebReportContent");
    assert.equal(validate({ ...fixtures.ebReportContent(), reportBytesBase64 }), false);
  });
}

test("报告内容合同接受两类规范 padding 及无 padding 原字节编码", () => {
  const validate = compileSchema("ebReportContent");
  for (const reportBytesBase64 of ["", "AA==", "AQ==", "Ag==", "Aw==", "AAA=", "AAE=", "AAI=", "AAM=", "AAQ=", "AAU=", "AAY=", "AAc=", "AAg=", "AAk=", "AAo=", "AAs=", "AAw=", "AA0=", "AA4=", "AA8=", "AAAA"]) {
    assert.equal(validate({ ...fixtures.ebReportContent(), reportBytesBase64 }), true, reportBytesBase64);
  }
});
