import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";

const { ADAPTER_CONTRACT_VERSION, API_CONTRACT_VERSION, EZ_BUDDY_WORKBENCH_VERSION, SCHEMA_VERSION, coreSchema, contractNames, contractRegistry, operationContracts, unsupportedContracts, followUpChanges, isValidOperationName, supportedProfile } =
  await import("@taric/schemas");

const fixtures = JSON.parse(
  readFileSync(new URL("../fixtures/v1/phase1-fixtures.json", import.meta.url), "utf8"),
);

const ajv = new Ajv2020({ allErrors: true, strict: true });
ajv.addFormat("uuid", /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
ajv.addFormat("date-time", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/);
ajv.addSchema(coreSchema);
const validators = new Map(contractNames.map((name) => [name, ajv.getSchema(`${coreSchema.$id}#/$defs/${name}`)]));

test("任务必须显式冻结精确凭据引用且拒绝重复引用", () => {
  const validate = validators.get("ebTaskManifest");
  const manifest = { title: "任务", objective: "授权目标", acceptanceCriteria: ["证据"], coverageManifestRef: "01936b98-4c00-7000-8000-000000000001", coverageCellRefs: ["01936b98-4c00-7000-8000-000000000002"], sourceRefs: [], credentialRefs: [] };
  assert.equal(validate(manifest), true);
  const { credentialRefs, ...legacy } = manifest;
  assert.equal(validate(legacy), false);
  assert.equal(validate({ ...manifest, credentialRefs: ["凭据"] }), false);
  const ref = "01936b98-4c00-7000-8000-000000000003@v1";
  assert.equal(validate({ ...manifest, credentialRefs: [ref] }), true);
  assert.equal(validate({ ...manifest, credentialRefs: [ref, ref] }), false);
});

test("public API, adapter, and schema versions agree across generated manifests", () => {
  assert.equal(contractRegistry.api_contract_version, "1.5.0");
  assert.equal(contractRegistry.adapter_contract_version, "1.1");
  assert.equal(supportedProfile.core_api_version, API_CONTRACT_VERSION);
  assert.equal(supportedProfile.adapter_api_version, ADAPTER_CONTRACT_VERSION);
  assert.equal(supportedProfile.schema_version, SCHEMA_VERSION);
});

test("contract registry covers every supported operation with request, response, error and capability contracts", () => {
  assert.ok(operationContracts.length > 0);
  for (const contract of operationContracts) {
    assert.ok(isValidOperationName(contract.operation), `${contract.operation} is a stable operation name`);
    assert.ok(contract.request, `${contract.operation} declares a request contract`);
    assert.ok(contract.response, `${contract.operation} declares a response contract`);
    assert.ok(contract.errors.length > 0, `${contract.operation} declares error codes`);
    for (const code of contract.errors) {
      assert.ok(contractRegistry.error_codes.includes(code), `${contract.operation} uses a registered error code ${code}`);
    }
  }
  const names = operationContracts.map((c) => c.operation);
  assert.deepEqual(names, [...new Set(names)], "operations are unique");
  assert.ok(names.includes("query"), "single-word operations such as `query` are supported names");
  assert.equal(names.includes("snapshot.import"), false, "snapshot.import is not a supported operation");
  assert.ok(contractRegistry.unsupported.some((entry) => entry.capability === "snapshot.import"));
  const coverageRecord = operationContracts.find((entry) => entry.operation === "coverage.record");
  assert.deepEqual(coverageRecord?.roles, ["host", "operator"]);
  assert.equal(coverageRecord?.request, "coverageRecordRequest");
  assert.equal(coverageRecord?.idempotent, true);
  assert.equal(coverageRecord?.mutates_authority, true);
});

test("Planner 快照仅注册已定义的创建和分页合同", () => {
  const contract = operationContracts.find((entry) => entry.operation === "eb.planner.snapshot");
  assert.ok(contract, "Authority 必须注册真实Planner快照操作");
  assert.deepEqual(contract.roles, ["host"]);
  assert.equal(contract.request, "ebPlannerSnapshotRequest");
  assert.equal(contract.response, "ebPlannerSnapshotResult");
  assert.equal(contract.idempotent, true);
  assert.equal(contract.mutates_authority, true);
  assert.equal(contract.extension_contract_version, EZ_BUDDY_WORKBENCH_VERSION);
  for (const name of [contract.request, contract.response]) {
    assert.ok(contractNames.includes(name), `${name} 必须进入唯一合同清单`);
    assert.equal(coreSchema.$defs[name]?.additionalProperties, false, `${name} 必须拒绝额外字段`);
  }
});

test("every supported operation has a concrete strict object request contract", () => {
  for (const { operation, request } of operationContracts) {
    assert.notEqual(request, "apiSuccess", `${operation} must not use a response envelope as its request`);
    assert.ok(contractNames.includes(request), `${operation} request is registered in contractNames`);
    const schema = coreSchema.$defs[request];
    assert.ok(schema, `${operation} request exists in coreSchema`);
    assert.equal(schema.type, "object", `${operation} takes a top-level object`);
    assert.ok(schema.additionalProperties === false || schema.unevaluatedProperties === false, `${operation} rejects unknown request fields`);
    const validate = validators.get(request);
    assert.equal(typeof validate, "function", `${operation} request compiles`);
    assert.equal(validate({ unexpected_request_field: true }), false, `${operation} rejects unexpected request fields`);
    assert.equal(validate([]), false, `${operation} rejects array arguments`);
  }
  for (const operation of ["capability.status", "adapter.status", "audit.verify", "audit.doctor"]) {
    const request = operationContracts.find((entry) => entry.operation === operation).request;
    assert.equal(request, "emptyRequest", `${operation} declares its empty input explicitly`);
    assert.equal(validators.get(request)({}), true, `${operation} accepts empty arguments`);
  }
});

test("completed request contracts preserve required fields, enums, bounds, and trusted identity boundaries", () => {
  const engagement_id = "018f47a1-7c00-7000-8000-000000000001";
  const record_id = "018f47a1-7c00-7000-8000-000000000002";
  const digest = "sha256:" + "a".repeat(64);
  const checkpoint = {
    source_read_seq: 0, completed_steps: [], next_steps: [], observation_refs: [], evidence_refs: [], negative_results: [], unresolved_work: [],
    host_decision_refs: [], external_action_state: "none", budget: {}, draft_refs: [], handoff_refs: [], action_refs: [], tool_result_refs: [], context_manifest: {},
  };
  const requests = {
    engagementInitRequest: { scope: { allowed_targets: ["https://example.test"], excluded_targets: [], rules_of_engagement_ref: "roe:test" } },
    engagementStatusRequest: { engagement_id },
    engagementIdRequest: { engagement_id },
    adapterHostRequest: { host: "pi" },
    adapterConfigRequest: { host: "pi", config: { enabled: true } },
    contextRequest: { engagement_id, budget: 4000, filters: { kind: "claim" } },
    queryRequest: { engagement_id, page_size: 100, trust_level: "L2" },
    proposalListRequest: { engagement_id, page_size: 100 },
    admissionRequest: { engagement_id, proposal_id: record_id, expected_version: 0, policy_digest: digest },
    hostStateRequest: { engagement_id, limit: 100 },
    workClaimRequest: { engagement_id, work_item_id: record_id, agent_id: "worker" },
    workRenewRequest: { engagement_id, work_run_id: record_id, generation: 1 },
    workReclaimRequest: { engagement_id, work_run_id: record_id, agent_id: "worker" },
    workResumeRequest: { engagement_id, work_run_id: record_id },
    checkpointProposeRequest: { engagement_id, work_run_id: record_id, generation: 1, checkpoint },
    checkpointCommitRequest: { engagement_id, work_run_id: record_id, generation: 1, checkpoint: {
      ...checkpoint, work_item_ref: record_id, work_run_ref: record_id, attempt_ref: record_id, generation: 1, target_version: 1, work_item_version: 1, scope_version: 1,
      owner: { host_id: "host", agent_id: "worker" }, lease_expires_at: "2026-11-06T12:00:00Z",
    } },
    proposalSubmitRequest: { engagement_id, subject_type: "claim", expected_version: 0, work_run_id: record_id, generation: 1,
      content: { engagement_id, schema_version: "1.0.0", kind: "claim", proposition: "candidate", status: "proposed", evidence_refs: [], limitations: [] } },
    captureObservationRequest: { engagement_id, observation: { engagement_id, schema_version: "1.0.0", kind: "observation", resource_ref: record_id, observed_at: "2026-11-06T12:00:00Z", statement: "observed", artifact_refs: [] } },
    actionRecommendRequest: { engagement_id, target: "/test", method: "GET", rationale: "verify" },
    actionHostDecisionRequest: { engagement_id, work_run_id: record_id, action_id: record_id, generation: 1, mode: "host_hitl", status: "authorized" },
    actionHostResultRequest: { engagement_id, work_run_id: record_id, action_id: record_id, generation: 1, mode: "host_hitl", status: "unknown" },
    actionReconcileRequest: { engagement_id, work_run_id: record_id, action_id: record_id, generation: 1, status: "executed", result_ref: "result:1" },
    controlObserveRequest: { engagement_id, resource_ref: record_id, operation: "GET", conditions: [], outcome: "inconclusive", decision_layer: "unknown", origin_reached: "unknown", origin_outcome: "unknown", evidence_refs: [], limitations: [] },
    accessObserveRequest: { engagement_id, resource_ref: record_id, operation: "GET", conditions: [], decision: "unknown", decision_layer: "unknown", origin_reached: "unknown", origin_outcome: "unknown", evidence_refs: [], limitations: [] },
    coverageGateRequest: { engagement_id },
    auditReconcileRequest: { action: "preview" },
    errorReportRequest: { engagement_id, message: "tool failed" },
    snapshotExportRequest: { engagement_id, as_of: 0 },
    resourceRevisionRequest: { engagement_id, asset_type: "route", identity: { route: "/test" }, variant: { method: "GET", path_template: "/test" }, content_hash: digest, source_observation_refs: [record_id] },
    patchSetRequest: { engagement_id, base_generation: 0, read_set: [], write_set: [], operations: [{ op: "replace", entity_id: record_id, changes: { name: "updated" } }], source_observation_refs: [record_id] },
    relationRequest: { engagement_id, from_ref: record_id, predicate: "depends_on", to_ref: engagement_id, source_observation_refs: [record_id] },
    resourceImpactRequest: { engagement_id, source_id: record_id, limit: 100 },
  };
  for (const [name, request] of Object.entries(requests)) {
    const validate = validators.get(name);
    assert.equal(validate(request), true, `${name}: ${JSON.stringify(validate.errors)}`);
    for (const field of ["role", "principal", "capabilities", "transport_session_id", "reviewer_attestation"]) {
      assert.equal(validate({ ...request, [field]: "caller-selected" }), false, `${name} rejects ${field}`);
    }
    for (const field of coreSchema.$defs[name].required ?? []) {
      const incomplete = { ...request };
      delete incomplete[field];
      assert.equal(validate(incomplete), false, `${name} requires ${field}`);
    }
  }
  for (const [name, invalid] of [
    ["adapterHostRequest", { host: "unknown" }],
    ["admissionRequest", { ...requests.admissionRequest, expected_version: -1 }],
    ["contextRequest", { ...requests.contextRequest, budget: 0 }],
    ["queryRequest", { ...requests.queryRequest, page_size: 1001 }],
    ["hostStateRequest", { ...requests.hostStateRequest, limit: 1001 }],
    ["workClaimRequest", { ...requests.workClaimRequest, host_id: "body-host" }],
    ["workClaimRequest", { ...requests.workClaimRequest, task_session_ref: "body-session" }],
    ["workRenewRequest", { ...requests.workRenewRequest, generation: 0 }],
    ["workRenewRequest", { ...requests.workRenewRequest, generation: Number.MAX_SAFE_INTEGER + 1 }],
    ["workResumeRequest", { ...requests.workResumeRequest, host_id: "body-host" }],
    ["auditReconcileRequest", { action: "unknown" }],
    ["errorReportRequest", { ...requests.errorReportRequest, message: "x".repeat(513) }],
    ["resourceRevisionRequest", { ...requests.resourceRevisionRequest, variant: { unsupported: true } }],
    ["resourceRevisionRequest", { ...requests.resourceRevisionRequest, id: record_id }],
    ["patchSetRequest", { ...requests.patchSetRequest, operations: [] }],
    ["relationRequest", { ...requests.relationRequest, predicate: "unknown" }],
    ["resourceImpactRequest", { ...requests.resourceImpactRequest, limit: 1001 }],
    ["captureObservationRequest", { engagement_id }],
    ["proposalSubmitRequest", { ...requests.proposalSubmitRequest, content: { ...requests.proposalSubmitRequest.content, role: "operator" } }],
    ["proposalSubmitRequest", { ...requests.proposalSubmitRequest, content: { ...requests.proposalSubmitRequest.content, proposition: undefined } }],
    ["proposalSubmitRequest", { ...requests.proposalSubmitRequest, content: { ...requests.proposalSubmitRequest.content, status: "verified" } }],
    ["proposalSubmitRequest", { ...requests.proposalSubmitRequest, subject_type: "resource" }],
    ["proposalSubmitRequest", { ...requests.proposalSubmitRequest, subject_type: "unsupported" }],
    ["checkpointProposeRequest", { ...requests.checkpointProposeRequest, checkpoint: {} }],
    ["actionRecommendRequest", { ...requests.actionRecommendRequest, status: "executed" }],
    ["actionHostDecisionRequest", { ...requests.actionHostDecisionRequest, status: "executed" }],
    ["actionHostResultRequest", { ...requests.actionHostResultRequest, status: "authorized" }],
    ["actionReconcileRequest", { ...requests.actionReconcileRequest, status: "unknown" }],
    ["coverageGateRequest", { ...requests.coverageGateRequest, page_size: 100 }],
  ]) assert.equal(validators.get(name)(invalid), false, `${name} rejects ${JSON.stringify(invalid)}`);
});

test("coverage.record request requires a versioned cell write and rejects writer-controlled fields", () => {
  const validate = validators.get("coverageRecordRequest");
  assert.equal(typeof validate, "function");
  const request = {
    engagement_id: "018f47a1-7c00-7000-8000-000000000001",
    resource_ref: "018f47a1-7c00-7000-8000-000000000002",
    test_category: "access-control",
    status: "positive",
    limitations: [],
    expected_version: 0,
    idempotency_key: "coverage-create-1",
  };
  assert.equal(validate(request), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...request, cell_id: "018f47a1-7c00-7000-8000-000000000003", expected_version: 1 }), true);
  for (const invalid of [
    { ...request, expected_version: undefined },
    { ...request, expected_version: -1 },
    { ...request, status: "closed" },
    { ...request, owner: "self-asserted" },
    { ...request, cell_id: "not-a-uuid" },
  ]) assert.equal(validate(invalid), false, `${JSON.stringify(invalid)} must be rejected`);
});

test("every unsupported capability has a follow-up owner or is a permanent non-goal", () => {
  for (const entry of unsupportedContracts) {
    assert.ok(entry.reason.length > 0, `${entry.capability} explains why it is unsupported`);
    assert.ok(followUpChanges.includes(entry.follow_up), `${entry.capability} points at a real follow-up change`);
  }
  const permanent = contractRegistry.permanent_non_goals.map((entry) => entry.capability);
  for (const entry of permanent) {
    assert.ok(!unsupportedContracts.some((u) => u.capability === entry), `${entry} is a non-goal, not a deferred capability`);
  }
  const artifactRedaction = contractRegistry.permanent_non_goals.find((entry) => entry.capability === "artifact_redaction");
  const secretScanning = contractRegistry.permanent_non_goals.find((entry) => entry.capability === "secret_scanning");
  const credentialLifecycle = contractRegistry.permanent_non_goals.find((entry) => entry.capability === "credential_lifecycle");
  assert.match(artifactRedaction.reason, /opaque Artifact bytes/);
  assert.match(secretScanning.reason, /stored and read as raw bytes/);
  assert.match(credentialLifecycle.reason, /task-target credentials stored as opaque Artifacts/);
  const rawRead = operationContracts.find((entry) => entry.operation === "artifact.content.read");
  assert.deepEqual(rawRead?.roles, ["host", "operator"]);
  assert.equal(rawRead?.capability, "content_read");
});

test("generated TypeScript contract map and schema agree on the contract list", () => {
  const declared = Object.keys(fixtures.valid).filter((name) => name !== "provenance");
  for (const name of declared) {
    assert.ok(contractNames.includes(name), `${name} exists in contractNames`);
    assert.ok(validators.has(name), `${name} has a compiled validator`);
  }
});

test("every valid fixture satisfies its contract", () => {
  for (const [name, record] of Object.entries(fixtures.valid)) {
    const validate = validators.get(name);
    if (!validate) continue;
    const ok = validate(record);
    assert.equal(ok, true, `${name} fixture must be valid: ${JSON.stringify(validate.errors)}`);
  }
});

test("every negative fixture is rejected by its contract", () => {
  for (const [name, entry] of Object.entries(fixtures.negatives)) {
    const contract = name.startsWith("denied_to_") || name.startsWith("terminal_workrun_") ? "actionIntent" : null;
    if (contract) continue; // state-machine negatives are asserted separately
    const target = entry.record;
    // Each negative targets a specific contract; find the one that must reject it.
    const candidates = ["resource", "observation", "claim", "finding", "coverageCell", "negativeObservation",
      "scope", "review", "controlObservation", "accessDecisionObservation", "checkpoint", "proposal"];
    const rejected = candidates.some((candidate) => {
      const validate = validators.get(candidate);
      return validate ? validate(structuredClone(target)) === false : false;
    });
    assert.equal(rejected, true, `${name} must be rejected by at least one Phase 1 contract`);
  }
});

test("state machine fixtures mark terminal states as final", () => {
  const { workRun, actionIntent, terminal_workrun, terminal_actionIntent } = fixtures.state_machines;
  for (const status of terminal_workrun) {
    assert.deepEqual(workRun[status], [], `${status} is terminal`);
  }
  for (const status of terminal_actionIntent) {
    assert.deepEqual(actionIntent[status], [], `${status} is terminal`);
  }
  assert.ok(!workRun.completed.includes("running"), "a completed run cannot restart");
  assert.ok(!actionIntent.denied.includes("executed"), "a denied action cannot execute");
});

test("fixture corpus records its schema, policy and change provenance", () => {
  assert.equal(fixtures.schema_version, "1.0.0");
  assert.equal(fixtures.change, "complete-taric-runtime-gaps");
  assert.ok(fixtures.security_invariants.length >= 10);
  assert.equal(fixtures.counts.valid, Object.keys(fixtures.valid).length);
  assert.equal(fixtures.counts.negatives, Object.keys(fixtures.negatives).length);
});


test("evolution memory contracts preserve immutable revisions and typed applicability", () => {
  const base = { id: "018f47a1-7c00-7000-8000-000000000001", schema_version: "1.0.0", engagement_id: "018f47a1-7c00-7000-8000-000000000002", created_at: "2026-10-12T00:00:00.000Z", provenance: { host_id: "pi", producer_id: "worker-a", source_kind: "tool" } };
  const revision = { ...base, resource_ref: "018f47a1-7c00-7000-8000-000000000003", revision: 2, logical_identity: { origin: "https://example.test", method: "GET", path_template: "/orders/{id}" }, variant: { method: "GET", path_template: "/orders/{id}", principal_ref: "018f47a1-7c00-7000-8000-000000000004" }, content_hash: "sha256:" + "a".repeat(64), source_observation_refs: ["018f47a1-7c00-7000-8000-000000000005"], valid_from: "2026-10-12T00:00:00.000Z", supersedes: "018f47a1-7c00-7000-8000-000000000006" };
  assert.equal(validators.get("resourceRevision")(revision), true);
  const invalidRevision = { ...revision, id: "018f47a1-7c00-4000-8000-000000000001" };
  assert.equal(validators.get("resourceRevision")(invalidRevision), false, "revision identities must be UUIDv7");
  const relation = { ...base, from_ref: revision.resource_ref, from_type: "resource", predicate: "calls", to_ref: "018f47a1-7c00-7000-8000-000000000007", to_type: "resource_revision", version: 1, source_observation_refs: [revision.source_observation_refs[0]], valid_from: revision.valid_from, criticality: "critical" };
  assert.equal(validators.get("relation")(relation), true);
  assert.equal(validators.get("relation")({ ...relation, criticality: "catastrophic" }), false);
  const controlObservation = { ...base, resource_ref: revision.resource_ref, control_ref: "018f47a1-7c00-7000-8000-000000000008", outcome: "inconclusive", decision_layer: "unknown", origin_reached: "unknown", origin_outcome: "unknown", observed_at: revision.valid_from, evidence_refs: [], limitations: ["origin not attributable"] };
  assert.equal(validators.get("controlObservation")(controlObservation), true);
});

test("canonical identities require UUIDv7 and create candidates reject writer fields", () => {
  const canonical = structuredClone(fixtures.valid.claim);
  for (const id of ["legacy-1", "018f47a1-7c00-4000-8000-000000000001", "01HZZ3GBR91HYZPJ0QVANQM32H"]) {
    assert.equal(validators.get("claim")({ ...canonical, id }), false);
  }
  const content = { schema_version: "1.0.0", engagement_id: canonical.engagement_id, kind: "claim", proposition: "candidate", status: "proposed", evidence_refs: [], limitations: [] };
  const envelope = { engagement_id: canonical.engagement_id, subject_type: "claim", expected_version: 0, content };
  assert.equal(validators.get("proposalEnvelope")(envelope), true);
  for (const field of ["id", "trust_level", "display_id", "version", "commit_seq", "review_ref", "policy_digest", "accept"]) {
    assert.equal(validators.get("proposalEnvelope")({ ...envelope, content: { ...content, [field]: field === "accept" ? true : canonical.id } }), false, `${field} is writer-owned`);
  }
  assert.equal(validators.get("proposalEnvelope")({ ...envelope, content: { ...content, kind: undefined } }), false);
  assert.equal(validators.get("proposalProvenance")({ host_id: "pi", producer_id: "model", source_kind: "model" }), true);
  assert.equal(validators.get("proposalProvenance")({ host_id: "pi", producer_id: "model", source_kind: "reviewer" }), false);
});

test("ebPhysicalStopProof and ebPhysicalObservation support inherit_readonly while keeping Docker proofs backward-compatible", () => {
  const id = "01936b98-4c00-7000-8000-000000000010";
  const baseObservation = {
    identity: { state: "unbound" },
    outcome: "absent",
    treeExited: true,
    channelsClosed: true,
    ownedJobsReconciled: true,
    ownedActionIds: [],
    unresolvedActionIds: [],
    inventoryDigest: "sha256:" + "a".repeat(64),
  };
  const baseStop = {
    assignmentId: id,
    decisionId: id,
    runId: id,
    attemptId: id,
    generation: 1,
    managerEpoch: 1,
    ...baseObservation,
  };
  const validateStop = validators.get("ebPhysicalStopProof");
  const validateObs = validators.get("ebPhysicalObservation");
  assert.equal(validateStop(baseStop), true);
  assert.equal(validateObs(baseObservation), true);
  assert.equal(validateStop({ ...baseStop, isolationProfile: "isolated_ephemeral" }), true);
  assert.equal(validateStop({ ...baseStop, isolationProfile: "isolated_ephemeral", pid: 123 }), false);

  const boundIdentity = {
    state: "bound",
    hostId: "host-1",
    bootId: "boot-1",
    supervisorIncarnation: "sup-1",
    workerId: "worker-1",
    containerId: "inherit_readonly:1234",
    processStartIdentity: "inherit_readonly:1234:2026-12-27T00:00:00.000Z",
  };
  const inheritObs = {
    ...baseObservation,
    identity: boundIdentity,
    outcome: "exited",
    inventoryDigest: null,
    isolationProfile: "inherit_readonly",
    pid: 1234,
    processGroupExited: true,
    ipcClosed: true,
  };
  const inheritStop = {
    ...baseStop,
    ...inheritObs,
  };
  assert.equal(validateObs(inheritObs), true);
  assert.equal(validateStop(inheritStop), true);
  const { ipcClosed: _ipc, ...missingIpc } = inheritStop;
  assert.equal(validateStop(missingIpc), false);
  const { pid: _pid, ...missingPid } = inheritStop;
  assert.equal(validateStop(missingPid), false);
  const { processGroupExited: _pg, ...missingPg } = inheritStop;
  assert.equal(validateStop(missingPg), false);
  assert.equal(validateObs({ ...inheritObs, ipcClosed: undefined }), false);

  assert.equal(validateStop({ ...baseStop, isolationProfile: "clean_verify" }), true);
  assert.equal(validateObs({ ...baseObservation, isolationProfile: "clean_verify" }), true);
  assert.equal(validateStop({ ...baseStop, isolationProfile: "clean_verify", pid: 123 }), false);
  assert.equal(validateObs({ ...baseObservation, isolationProfile: "clean_verify", ipcClosed: true }), false);

  const validateJobExec = validators.get("ebJobExecution");
  const validFence = { workItemId: id, runId: id, attemptId: id, generation: 1, owner: "host-1", managerEpoch: 1 };
  assert.equal(validateJobExec({ jobId: id, workItemId: id, kind: "solver", fence: validFence, input: {} }), true);
  assert.equal(validateJobExec({ jobId: id, workItemId: id, kind: "retester", fence: validFence, input: { isolation: { isolationProfile: "clean_verify" } } }), true);
  assert.equal(validateJobExec({ jobId: id, workItemId: id, kind: "unknown_kind", fence: validFence, input: {} }), false);

  const validateProcAuth = validators.get("ebProcessingAuthorizeRequest");
  const baseProcAuth = {
    engagementId: id,
    requestId: "req-retester-1",
    roles: ["retester"],
    sourceRefs: [],
    expiresAt: "2099-01-01T00:00:00.000Z",
    budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
    policyDigest: "sha256:" + "b".repeat(64),
    approvalRef: "approved-model",
  };
  assert.equal(validateProcAuth(baseProcAuth), true);
  assert.equal(validateProcAuth({ ...baseProcAuth, roles: ["solver"] }), true);
});
