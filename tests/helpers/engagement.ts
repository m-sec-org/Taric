import { createHash, createHmac, randomUUID } from "node:crypto";
import { join } from "node:path";
import { digest } from "@taric/core";
import type { AuthorityPort, BootstrapContext, TestAuthorityContext } from "../../src/service/taric/authority.js";
import type { Fence, Principal } from "../../src/types/identity.js";

export type AuthorizedFixture = { engagementId: string; host: Principal; operator: Principal; reviewer: Principal; writer: Principal; assignmentId: string; fence: Fence; sessionId: string; scopeRevision: string; processingAuthorizationRef: string };
function hash(bytes: Uint8Array): string { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}
async function uploadRoe(authority: AuthorityPort, bootstrap: BootstrapContext, sessionId: string): Promise<{ content_ref: string; version: number }> {
  const bytes = Buffer.from("仅允许访问测试回环目标的正式授权正文", "utf8");
  await authority.dispatch("artifact.session.bind", bootstrap.host, { engagement_id: bootstrap.engagementId, session_id: sessionId, root: join(bootstrap.contentRoot, sessionId), mode: "host-session" });
  const common = { engagement_id: bootstrap.engagementId, session_id: sessionId };
  const begin = await authority.dispatch("artifact.store.begin", bootstrap.host, { ...common, payload_kind: "text", media_type: "text/plain", expected_bytes: bytes.byteLength, expected_hash: hash(bytes) });
  await authority.dispatch("artifact.store.append", bootstrap.host, { ...common, upload_id: String(begin.upload_id), ordinal: 0, data: bytes.toString("base64"), chunk_hash: hash(bytes) });
  return authority.dispatch("artifact.store.commit", bootstrap.host, { ...common, upload_id: String(begin.upload_id), total_bytes: bytes.byteLength, chunk_count: 1, content_hash: hash(bytes) }) as Promise<{ content_ref: string; version: number }>;
}

export async function createAuthorizedFixture(authority: AuthorityPort, bootstrap: BootstrapContext, test: TestAuthorityContext): Promise<AuthorizedFixture> {
  const sessionId = "授权正文";
  const roe = await uploadRoe(authority, bootstrap, sessionId);
  const revised = await authority.dispatch("scope.revise", bootstrap.operator, {
    engagement_id: bootstrap.engagementId, scope_id: bootstrap.scopeId, expected_version: 1,
    policy: { allowed_targets: ["127.0.0.1"], excluded_targets: [], protocols: ["http"], ports: [{ from: 80, to: 65535 }], methods: ["GET"], dns: { require_pinned_addresses: true, reject_private_addresses: false, max_addresses: 1 }, redirects: { max_hops: 0, same_scope_only: true }, valid_from: new Date(Date.now() - 60_000).toISOString(), valid_until: new Date(Date.now() + 3_600_000).toISOString() },
    roe_artifact_ref: String(roe.content_ref), roe_artifact_version: Number(roe.version), idempotency_key: randomUUID(),
  });
  const revision = String(revised.revision && typeof revised.revision === "object" ? (revised.revision as { id: string }).id : revised.id);
  const scopePolicyDigest = String((revised.revision as { policy_digest: string }).policy_digest);
  const activated = await authority.dispatch("eb.authority.activate", bootstrap.host, { engagementId: bootstrap.engagementId, requestId: randomUUID(), expectedRevision: 0, supervisorIncarnation: "测试监管实例", recoveryIncarnation: "测试恢复实例", approvedBuildDigest: bootstrap.approvedBuildDigest });
  const receipt = { supervisorIncarnation: "测试监管实例", inventoryDigest: digest([]), observedAt: new Date().toISOString(), unresolvedIds: [] };
  const context = { protocol: "ez-buddy-lifecycle/1", operation: "eb.authority.ready", engagementId: bootstrap.engagementId, managerEpoch: Number(activated.managerEpoch), expectedRevision: Number(activated.revision), receipt };
  const signature = createHmac("sha256", test.reconciliationKey).update(canonical(context)).digest("hex");
  const ready = await authority.dispatch("eb.authority.ready", bootstrap.host, { engagementId: bootstrap.engagementId, requestId: randomUUID(), expectedRevision: Number(activated.revision), managerEpoch: Number(activated.managerEpoch), reconciliationReceipt: { ...receipt, signature } });
  const admissionPolicyDigest = digest("default-admission-policy/1");
  const resourceProposal = await authority.dispatch("proposal.submit", bootstrap.host, { engagement_id: bootstrap.engagementId, subject_type: "resource", expected_version: 0, content: { schema_version: "1.0.0", engagement_id: bootstrap.engagementId, kind: "resource", asset_type: "endpoint", identity: { origin: "http://127.0.0.1", method: "GET", path: "/" }, revision: 1 } });
  const initialResource = await authority.dispatch("admission.evaluate", bootstrap.operator, { engagement_id: bootstrap.engagementId, proposal_id: String(resourceProposal.id), expected_version: 0, policy_digest: admissionPolicyDigest });
  const resourceId = String((initialResource.record as { id: string }).id);
  const observationProposal = await authority.dispatch("capture.observation", bootstrap.host, { engagement_id: bootstrap.engagementId, observation: { schema_version: "1.0.0", engagement_id: bootstrap.engagementId, kind: "observation", resource_ref: resourceId, observed_at: new Date().toISOString(), statement: "回环目标可达性观察", artifact_refs: [{ host_ref: "host-tool-result:ez-buddy", content_hash: digest("回环目标") }], limitations: ["仅测试回环目标"] } });
  const observation = await authority.dispatch("admission.evaluate", bootstrap.operator, { engagement_id: bootstrap.engagementId, proposal_id: String(observationProposal.id), expected_version: 0, policy_digest: admissionPolicyDigest });
  await authority.dispatch("resource.revise", bootstrap.host, { engagement_id: bootstrap.engagementId, resource_id: resourceId, expected_version: Number((initialResource.record as { version: number }).version), method: "GET", path: "/", content_hash: digest("GET http://127.0.0.1/"), source_observation_refs: [String((observation.record as { id: string }).id)] });
  const dimension = { resource_ref: resourceId, test_category: "授权检查", conditions: [] };
  const manifest = await authority.dispatch("coverage.manifest.commit", bootstrap.operator, { engagement_id: bootstrap.engagementId, scope_revision_ref: revision, policy_digest: scopePolicyDigest, expected_cells: [dimension], idempotency_key: randomUUID() });
  const cell = await authority.dispatch("coverage.record", bootstrap.host, { engagement_id: bootstrap.engagementId, ...dimension, scope_revision_ref: revision, policy_digest: scopePolicyDigest, status: "not_tested", limitations: [], expected_version: 0, idempotency_key: randomUUID() });
  const processing = await authority.dispatch("eb.processing.authorize", bootstrap.operator, { engagementId: bootstrap.engagementId, requestId: randomUUID(), roles: ["reviewer"], sourceRefs: [String(roe.content_ref)], expiresAt: new Date(Date.now() + 3_600_000).toISOString(), budget: { tokens: 1000 }, policyDigest: scopePolicyDigest });
  const assignment = await authority.dispatch("eb.assignment.create", bootstrap.host, { engagementId: bootstrap.engagementId, requestId: randomUUID(), expectedRevision: Number(ready.revision), taskManifest: { title: "回环任务", objective: "验证授权范围", acceptanceCriteria: ["只访问回环目标"], coverageManifestRef: String(manifest.id), coverageCellRefs: [String(cell.id)], sourceRefs: [String(roe.content_ref)] }, scopeRevision: revision, deadlineAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 1000 } });
  const claimed = await authority.dispatch("eb.job.claim", bootstrap.host, { engagementId: bootstrap.engagementId, jobId: String(assignment.jobId) });
  return { engagementId: bootstrap.engagementId, host: bootstrap.host, operator: bootstrap.operator, reviewer: bootstrap.reviewer, writer: bootstrap.writer, assignmentId: String(assignment.assignmentId), fence: claimed.fence as unknown as Fence, sessionId, scopeRevision: revision, processingAuthorizationRef: String(processing.processingAuthorizationRef) };
}
