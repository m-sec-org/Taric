import type {
  EbFinalizationQueryRequest,
  EbFinalizationQueryResult,
  EbFinalizationReopenRequest,
  EbFinalizationState,
  EbPrincipal,
  EbResidualDisposition,
  EbResidualQueryRequest,
  EbResidualQueryResult,
  EbSealIntent,
  EbSourceEntry,
  EbSourceFreezeRequest,
  EbSourceManifest,
  EbSourceOpenRequest,
  EbSourceOpenResult,
  EbSourcePage,
  EbSourcePageRequest,
  EbSourceQueryRequest,
  EbSourceSnapshot,
  EbSourceTotals,
  EbSourceWatermarks,
  JsonObject,
} from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import { digest } from "./digest.js";
import type { EbTransaction } from "./transaction.js";
import { priorRequest, rememberRequest, requireControl } from "./processing-authorization.js";
import { readCandidateBarrier } from "./candidates.js";
import { currentRecoveryBlockers } from "./manager-snapshot.js";

type ControlRow = {
  engagement_id: string;
  revision: number;
  launch_gate: "open" | "closed";
  execution_generation: number;
  manager_epoch: number;
  owner_host: string;
};
type FinalizationRow = { engagement_id: string; execution_generation: number; phase: string; body: string };
type Subject = { subjectId: string; subjectRevision: string; kind: "action" | "terminal"; originalStatus: string };
const terminalAssignmentPhases = new Set(["verified_blocked", "manual_review", "deadline_exceeded", "handed_off", "cancelled"]);

function requireHost(principal: EbPrincipal, engagementId: string): void {
  if (principal.role !== "host" || principal.engagementId !== engagementId) throw new DomainError("authorization_error", "来源与封板操作只允许同项目可信主机");
}

function parseFinalization(row: FinalizationRow | undefined, control: ControlRow): EbFinalizationQueryResult {
  const body = row ? JSON.parse(row.body) as { phase?: unknown; sourceManifestDigest?: unknown } : {};
  const phase = typeof body.phase === "string" ? body.phase : "open";
  const sourceManifestDigest = typeof body.sourceManifestDigest === "string" ? body.sourceManifestDigest : null;
  return {
    engagementId: control.engagement_id,
    revision: control.revision,
    phase: phase as EbFinalizationQueryResult["phase"],
    launchGate: control.launch_gate,
    sourceManifestDigest: row && row.execution_generation === control.execution_generation ? sourceManifestDigest : null,
    executionGeneration: control.execution_generation,
    historicalSourceManifestDigest: sourceManifestDigest,
  };
}

async function control(tx: EbTransaction, engagementId: string): Promise<ControlRow> {
  const row = await tx.sql.get<ControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", engagementId);
  if (!row) throw new DomainError("conflict", "项目缺少控制面");
  return row;
}

async function latestFinalization(tx: EbTransaction, engagementId: string): Promise<FinalizationRow | undefined> {
  return await tx.sql.get<FinalizationRow>(
    "SELECT * FROM eb_finalizations WHERE engagement_id=? ORDER BY execution_generation DESC LIMIT 1",
    engagementId,
  );
}

async function plannerIntent(tx: EbTransaction, engagementId: string, decisionRef: string) {
  if (!decisionRef) throw new DomainError("finalization_intent_required", "封板必须引用当前 Planner 意图");
  const row = await tx.sql.get<{ decision_body: string; receipt_body: string }>(
    "SELECT decision_body,receipt_body FROM eb_planner_decisions WHERE engagement_id=? ORDER BY rowid DESC LIMIT 1",
    engagementId,
  );
  if (!row) throw new DomainError("finalization_intent_required", "项目尚无 Planner 决定");
  const decision = JSON.parse(row.decision_body) as { kind?: unknown; scopeRevision?: unknown; planRevision?: unknown };
  const receipt = JSON.parse(row.receipt_body) as { decisionId?: unknown; kind?: unknown; effect?: { kind?: unknown } };
  if (decision.kind !== "seal_ready" || receipt.kind !== "seal_ready" || receipt.effect?.kind !== "seal_intent" || receipt.decisionId !== decisionRef) {
    throw new DomainError("finalization_intent_required", "封板引用的不是当前 seal_ready Planner 意图");
  }
  return { scopeRevision: String(decision.scopeRevision), taskManifestRevision: String(decision.planRevision) };
}

async function residualSubjects(tx: EbTransaction, engagementId: string): Promise<Subject[]> {
  const subjects: Subject[] = [];
  const actions = await tx.sql.all<{ action_id: string; status: string; body: string }>(
    "SELECT a.action_id,a.status,a.body FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? AND a.status IN ('unknown','authorized') ORDER BY a.action_id",
    engagementId,
  );
  for (const action of actions) subjects.push({ subjectId: action.action_id, subjectRevision: digest(JSON.parse(action.body) as JsonObject), kind: "action", originalStatus: action.status });
  const assignments = await tx.sql.all<{ assignment_id: string; phase: string; revision: number; task_manifest: string }>(
    "SELECT assignment_id,phase,revision,task_manifest FROM eb_assignments WHERE engagement_id=? ORDER BY assignment_id",
    engagementId,
  );
  for (const assignment of assignments) if (terminalAssignmentPhases.has(assignment.phase)) {
    subjects.push({ subjectId: assignment.assignment_id, subjectRevision: String(assignment.revision), kind: "terminal", originalStatus: assignment.phase });
  }
  const reviews = await tx.sql.all<{ review_case_id: string; phase: string; snapshot_revision: number }>(
    "SELECT review_case_id,phase,snapshot_revision FROM eb_review_cases WHERE engagement_id=? AND phase IN ('manual_review','cancelled') ORDER BY review_case_id",
    engagementId,
  );
  for (const review of reviews) subjects.push({ subjectId: review.review_case_id, subjectRevision: String(review.snapshot_revision), kind: "terminal", originalStatus: review.phase });
  return subjects;
}

async function effectiveResidual(tx: EbTransaction, engagementId: string, subject: Subject, now: string): Promise<EbResidualDisposition | null> {
  const row = await tx.sql.get<{ body: string }>(
    "SELECT body FROM eb_residual_dispositions WHERE engagement_id=? AND subject_id=? AND subject_revision=? ORDER BY rowid DESC LIMIT 1",
    engagementId, subject.subjectId, subject.subjectRevision,
  );
  if (!row) return null;
  const disposition = JSON.parse(row.body) as EbResidualDisposition;
  if (disposition.expiresAt !== null && Date.parse(disposition.expiresAt) <= Date.parse(now)) return null;
  return disposition;
}

async function residualState(tx: EbTransaction, engagementId: string, now: string): Promise<Array<Subject & { disposition: EbResidualDisposition | null }>> {
  const output = [];
  for (const subject of await residualSubjects(tx, engagementId)) output.push({ ...subject, disposition: await effectiveResidual(tx, engagementId, subject, now) });
  return output;
}

async function residualManifestDigest(tx: EbTransaction, engagementId: string, now: string): Promise<string> {
  return digest((await residualState(tx, engagementId, now)).map(({ subjectId, disposition }) => ({
    subjectId,
    dispositionStatus: disposition === null ? "not_disposed" : "accepted_with_limitations",
  })));
}

async function validatePhysicalAndSpool(tx: EbTransaction, engagementId: string, control: ControlRow, now: string): Promise<void> {
  const physical = await tx.sql.get<{ kind: string }>(
    "SELECT e.kind FROM eb_runtime_effects e JOIN work_runs w ON w.run_id=e.run_id WHERE e.engagement_id=? AND (e.status='unknown' OR (e.kind='stop' AND e.status<>'applied') OR (e.kind='launch' AND w.status IN ('completed','failed','cancelled','lost') AND NOT EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=e.run_id AND s.attempt_id=e.attempt_id AND s.kind='stop' AND s.status='applied'))) LIMIT 1",
    engagementId,
  );
  if (physical) throw new DomainError("physical_stop_unknown", "未知或未证明的物理启动/停止仍阻断封板");
  const disposed = new Set((await residualState(tx, engagementId, now)).filter(({ disposition }) => disposition !== null).map(({ subjectId }) => subjectId));
  for (const blocker of await currentRecoveryBlockers(tx, engagementId)) {
    const [domain, id = ""] = blocker.split(":");
    if (domain === "action" && disposed.has(id)) continue;
    throw new DomainError("conflict", `执行、交付或未处置副作用尚未收敛：${blocker}`);
  }
  const unfinishedAssignment = await tx.sql.get<{ assignment_id: string; phase: string }>(
    "SELECT assignment_id,phase FROM eb_assignments WHERE engagement_id=? AND phase NOT IN ('verified_complete','verified_blocked','manual_review','deadline_exceeded','handed_off','cancelled') LIMIT 1",
    engagementId,
  );
  if (unfinishedAssignment) throw new DomainError("conflict", `分工尚未完成审核决策：${unfinishedAssignment.assignment_id}`);
  const unfinishedReviewer = await tx.sql.get<{ execution_id: string }>(
    "SELECT execution_id FROM eb_reviewer_executions WHERE engagement_id=? AND status IN ('begun','unknown') LIMIT 1",
    engagementId,
  );
  if (unfinishedReviewer) throw new DomainError("conflict", `独立审核执行尚未收敛：${unfinishedReviewer.execution_id}`);
}

async function sourceWatermarks(tx: EbTransaction, engagementId: string): Promise<EbSourceWatermarks> {
  const authority = await tx.sql.get<{ value: number }>("SELECT COALESCE(MAX(commit_seq),0) AS value FROM events");
  const execution = await tx.sql.get<{ value: number }>("SELECT COALESCE(MAX(sequence),0) AS value FROM execution_catalog WHERE engagement_id=?", engagementId);
  const artifact = await tx.sql.get<{ catalog: number | null; indexed: number | null; bad: number }>(
    "SELECT SUM(catalog_watermark) AS catalog,SUM(index_watermark) AS indexed,SUM(CASE WHEN index_status<>'current' THEN 1 ELSE 0 END) AS bad FROM artifact_catalog_watermarks WHERE engagement_id=?",
    engagementId,
  );
  const history = await tx.sql.get<{ durable: number | null; bad: number }>(
    "SELECT SUM(sequence) AS durable,SUM(CASE WHEN head_hash IS NULL AND sequence>0 THEN 1 ELSE 0 END) AS bad FROM eb_history_heads WHERE engagement_id=?",
    engagementId,
  );
  return {
    authorityReadSeq: Number(authority?.value ?? 0),
    executionReadSeq: Number(execution?.value ?? 0),
    artifactCatalogWatermark: Number(artifact?.catalog ?? 0),
    artifactIndexWatermark: Number(artifact?.indexed ?? 0),
    historyDurableWatermark: Number(history?.durable ?? 0),
    historySidecarStatus: Number(artifact?.bad ?? 0) === 0 ? "complete" : "incomplete",
    historyIndexStatus: Number(history?.bad ?? 0) === 0 ? "complete" : "incomplete",
  };
}

async function buildSourceEntries(tx: EbTransaction, engagementId: string, generation: number, now: string): Promise<EbSourceEntry[]> {
  const entries: EbSourceEntry[] = [];
  const push = (sourceId: string, kind: EbSourceEntry["kind"], revision: string, contentDigest: string, coverageKey: string, inclusion: EbSourceEntry["inclusion"], reason: string, evidenceRefs: string[] = []) => entries.push({ sourceId, kind, revision, contentDigest, coverageKey, inclusion, reason, evidenceRefs });
  for (const row of await tx.sql.all<{ assignment_id: string; revision: number; task_manifest: string }>("SELECT assignment_id,revision,task_manifest FROM eb_assignments WHERE engagement_id=? ORDER BY assignment_id", engagementId)) {
    push(row.assignment_id, "assignment", String(row.revision), digest(JSON.parse(row.task_manifest) as JsonObject), row.assignment_id, "included", "权威分工输入");
  }
  for (const row of await tx.sql.all<{ run_id: string; generation: number; body: string }>("SELECT run_id,generation,body FROM work_runs WHERE engagement_id=? ORDER BY run_id", engagementId)) {
    push(row.run_id, "run", String(row.generation), digest(JSON.parse(row.body) as JsonObject), row.run_id, "included", "权威执行事实");
  }
  for (const row of await tx.sql.all<{ report_id: string; report_revision: number; payload_hash: string; assignment_id: string }>("SELECT report_id,report_revision,payload_hash,assignment_id FROM eb_reports WHERE engagement_id=? ORDER BY report_id,report_revision", engagementId)) {
    push(`${row.report_id}@${row.report_revision}`, "report", String(row.report_revision), row.payload_hash, row.assignment_id, "included", "权威报告提交");
  }
  for (const row of await tx.sql.all<{ review_case_id: string; snapshot_revision: number; snapshot_hash: string | null; body: string; assignment_id: string }>("SELECT review_case_id,snapshot_revision,snapshot_hash,snapshot_body AS body,assignment_id FROM eb_review_cases WHERE engagement_id=? ORDER BY review_case_id,snapshot_revision", engagementId)) {
    push(row.review_case_id, "review", String(row.snapshot_revision), row.snapshot_hash ?? digest(JSON.parse(row.body || "{}") as JsonObject), row.assignment_id, "included", "权威审核案");
  }
  for (const row of await tx.sql.all<{ decision_id: string; request_digest: string; job_id: string }>("SELECT decision_id,request_digest,job_id FROM eb_planner_decisions WHERE engagement_id=? ORDER BY decision_id", engagementId)) {
    push(row.decision_id, "decision", row.job_id, row.request_digest, row.job_id, "included", "权威 Planner 决定");
  }
  for (const row of await tx.sql.all<{ content_ref: string; version: number; body: string; session_id: string }>("SELECT content_ref,version,body,session_id FROM artifact_catalog WHERE engagement_id=? ORDER BY content_ref,version", engagementId)) {
    const body = JSON.parse(row.body) as JsonObject;
    push(row.content_ref, "evidence", String(row.version), String(body.content_hash ?? digest(body)), row.session_id, "included", "已验证 Artifact 正文", [row.content_ref]);
  }
  for (const row of await tx.sql.all<{ action_id: string; status: string; body: string }>("SELECT a.action_id,a.status,a.body FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? ORDER BY a.action_id", engagementId)) {
    push(row.action_id, "admission", digest(JSON.parse(row.body) as JsonObject), digest(JSON.parse(row.body) as JsonObject), row.action_id, row.status === "unknown" ? "unresolved" : "included", row.status === "unknown" ? "动作结果未知" : "权威动作审计");
  }
  for (const row of await tx.sql.all<{ candidate_id: string; revision: number; source_refs: string; scope_disposition: string; intake_sequence: number }>("SELECT candidate_id,revision,source_refs,scope_disposition,intake_sequence FROM eb_candidates WHERE engagement_id=? AND execution_generation=? ORDER BY candidate_id", engagementId, generation)) {
    const disposition = JSON.parse(row.scope_disposition) as JsonObject;
    const content = digest({ sourceRefs: JSON.parse(row.source_refs) as JsonObject, disposition });
    push(row.candidate_id, "candidate", String(row.revision), content, row.candidate_id, disposition.kind === undefined || disposition.kind === "unresolved" ? "unresolved" : disposition.kind === "excluded" || disposition.kind === "deferred" ? "excluded" : "included", "候选来源与范围处置");
  }
  for (const row of await tx.sql.all<{ session_id: string; sequence: number; content_hash: string }>("SELECT session_id,sequence,content_hash FROM eb_history_segments WHERE engagement_id=? AND branch_id='main' ORDER BY session_id,sequence", engagementId)) {
    push(`${row.session_id}:main:${row.sequence}`, "history", String(row.sequence), row.content_hash, row.session_id, "included", "连续历史原文");
  }
  for (const subject of await residualState(tx, engagementId, now)) if (subject.kind === "action" && subject.originalStatus === "unknown") {
    const target = entries.find(entry => entry.sourceId === subject.subjectId && entry.kind === "admission");
    if (target && subject.disposition !== null) {
      target.inclusion = "excluded";
      target.reason = "操作员保留未知事实并披露限制";
      target.evidenceRefs = subject.disposition.evidenceRefs;
    }
  }
  entries.sort((left, right) => JSON.stringify([left.kind, left.sourceId, left.revision]) < JSON.stringify([right.kind, right.sourceId, right.revision]) ? -1 : 1);
  return entries;
}

function totals(entries: EbSourceEntry[]): EbSourceTotals {
  const output: EbSourceTotals = { total: entries.length, included: 0, superseded: 0, excluded: 0, unresolved: 0 };
  for (const entry of entries) output[entry.inclusion] += 1;
  return output;
}

async function validateSources(tx: EbTransaction, engagementId: string): Promise<void> {
  const badArtifact = await tx.sql.get<{ content_ref: string }>(
    "SELECT c.content_ref FROM artifact_catalog c LEFT JOIN artifact_catalog_watermarks w ON w.engagement_id=c.engagement_id AND w.session_id=c.session_id WHERE c.engagement_id=? AND (json_extract(c.body,'$.content_status')<>'available' OR json_extract(c.body,'$.integrity_status')<>'verified' OR w.index_status IS NULL OR w.index_status<>'current' OR NOT EXISTS (SELECT 1 FROM artifact_chunks k WHERE k.content_ref=c.content_ref)) LIMIT 1",
    engagementId,
  );
  if (badArtifact) throw new DomainError("source_incomplete", `Artifact 原文或索引不完整：${badArtifact.content_ref}`);
  const heads = await tx.sql.all<{ session_id: string; sequence: number; head_hash: string | null }>("SELECT session_id,sequence,head_hash FROM eb_history_heads WHERE engagement_id=?", engagementId);
  for (const head of heads) {
    const rows = await tx.sql.all<{ sequence: number; previous_hash: string | null; content_hash: string }>(
      "SELECT sequence,previous_hash,content_hash FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' ORDER BY sequence",
      engagementId, head.session_id,
    );
    let previous: string | null = null;
    if (rows.length !== head.sequence) throw new DomainError("source_incomplete", "历史水位与原文段数不一致");
    for (const [index, row] of rows.entries()) {
      if (row.sequence !== index + 1 || row.previous_hash !== previous) throw new DomainError("source_incomplete", "历史原文链不连续");
      previous = row.content_hash;
    }
    if (previous !== head.head_hash) throw new DomainError("source_incomplete", "历史头摘要与原文链不符");
  }
}

async function createSourceSnapshot(tx: EbTransaction, principal: EbPrincipal, input: { executionGeneration: number; scopeRevision: string; taskManifestRevision: string }): Promise<EbSourceSnapshot> {
  await validateSources(tx, principal.engagementId);
  const readSeq = Number((await tx.sql.get<{ value: number }>("SELECT COALESCE(MAX(commit_seq),0) AS value FROM events"))!.value);
  const entries = await buildSourceEntries(tx, principal.engagementId, input.executionGeneration, await tx.sql.now());
  const snapshot: EbSourceSnapshot = {
    snapshotId: uuidv7(),
    engagementId: principal.engagementId,
    executionGeneration: input.executionGeneration,
    scopeRevision: input.scopeRevision,
    taskManifestRevision: input.taskManifestRevision,
    sourceReadSeq: readSeq,
    watermarks: await sourceWatermarks(tx, principal.engagementId),
    entries,
    totals: totals(entries),
  };
  await tx.sql.run(
    "INSERT INTO eb_source_snapshots(snapshot_id,engagement_id,execution_generation,read_seq,body) VALUES(?,?,?,?,?)",
    snapshot.snapshotId, snapshot.engagementId, snapshot.executionGeneration, snapshot.sourceReadSeq, JSON.stringify(snapshot),
  );
  return snapshot;
}

function manifestDigest(snapshot: EbSourceSnapshot): string {
  const { snapshotId: _snapshotId, ...body } = snapshot;
  return digest(body);
}

async function storeManifest(tx: EbTransaction, snapshot: EbSourceSnapshot): Promise<EbSourceManifest> {
  const digestValue = manifestDigest(snapshot);
  const manifest = { ...snapshot, digest: digestValue };
  await tx.sql.run(
    "INSERT INTO eb_source_manifests(manifest_digest,engagement_id,execution_generation,body) VALUES(?,?,?,?)",
    digestValue, snapshot.engagementId, snapshot.executionGeneration, JSON.stringify(manifest),
  );
  return manifest;
}

async function readSnapshot(tx: EbTransaction, engagementId: string, snapshotId: string): Promise<EbSourceSnapshot> {
  const row = await tx.sql.get<{ engagement_id: string; execution_generation: number; read_seq: number; body: string }>(
    "SELECT * FROM eb_source_snapshots WHERE snapshot_id=?",
    snapshotId,
  );
  if (!row || row.engagement_id !== engagementId) throw new DomainError("source_snapshot_changed", "来源快照不存在或不属于当前项目");
  const snapshot = JSON.parse(row.body) as EbSourceSnapshot;
  if (snapshot.snapshotId !== snapshotId || snapshot.sourceReadSeq !== row.read_seq || snapshot.executionGeneration !== row.execution_generation) throw new DomainError("source_snapshot_changed", "来源快照水位损坏");
  return snapshot;
}

function encodeCursor(input: { engagementId: string; snapshotId: string; readSeq: number; principalId: string; principalRole: string; acl: "host_all_sources"; after: string[]; scanned: number }): string {
  return Buffer.from(JSON.stringify(input)).toString("base64url");
}

function decodeCursor(engagementId: string, snapshotId: string, readSeq: number, principal: EbPrincipal, value: string): { after: string[]; scanned: number } {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    const keys = ["engagementId", "snapshotId", "readSeq", "principalId", "principalRole", "acl", "after", "scanned"];
    if (Object.keys(parsed).sort().join("\0") !== keys.sort().join("\0") || parsed.engagementId !== engagementId || parsed.snapshotId !== snapshotId || parsed.readSeq !== readSeq || parsed.principalId !== principal.id || parsed.principalRole !== principal.role || parsed.acl !== "host_all_sources" || !Array.isArray(parsed.after) || !parsed.after.every(item => typeof item === "string") || typeof parsed.scanned !== "number" || !Number.isSafeInteger(parsed.scanned) || parsed.scanned < 0) throw new Error();
    return { after: parsed.after as string[], scanned: parsed.scanned };
  } catch {
    throw new DomainError("invalid_cursor", "来源分页游标无效或跨快照");
  }
}

function compareEntry(left: EbSourceEntry, right: string[]): number {
  const value = [left.kind, left.sourceId, left.revision];
  return JSON.stringify(value) < JSON.stringify(right) ? -1 : JSON.stringify(value) > JSON.stringify(right) ? 1 : 0;
}

export async function sealFinalization(tx: EbTransaction, principal: EbPrincipal, input: EbSealIntent): Promise<EbFinalizationState> {
  requireHost(principal, input.engagementId);
  const prior = await priorRequest(tx, principal, "eb.finalization.seal", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbFinalizationState;
  const control = await requireControl(tx.sql, input.engagementId, principal.id);
  if (control.revision !== input.expectedRevision || control.execution_generation !== input.executionGeneration || control.launch_gate !== "open") throw new DomainError("stale_version", "封板控制修订、代际或执行门已变化");
  const intent = await plannerIntent(tx, input.engagementId, input.plannerDecisionRef);
  if (intent.scopeRevision !== input.scopeRevision || intent.taskManifestRevision !== input.taskManifestRevision) throw new DomainError("stale_version", "Planner 意图未绑定当前范围或任务清单");
  if (!await tx.sql.get("SELECT 1 FROM eb_scope_revisions WHERE engagement_id=? AND scope_revision=?", input.engagementId, input.scopeRevision) || !await tx.sql.get("SELECT 1 FROM eb_test_plans WHERE engagement_id=? AND plan_revision=?", input.engagementId, input.taskManifestRevision)) throw new DomainError("stale_version", "范围或任务清单已经不是当前权威修订");
  const barrier = await readCandidateBarrier(tx, principal, { engagementId: input.engagementId, executionGeneration: input.executionGeneration, expectedIntakeWatermark: input.candidateIntakeWatermark });
  if (barrier.intakeWatermark !== input.candidateIntakeWatermark || barrier.dispositionWatermark !== input.dispositionWatermark || barrier.unresolvedCount > 0 || barrier.archiveGapCount > 0) throw new DomainError("candidate_incomplete", "候选 intake、处置水位或归档屏障不完整");
  const now = await tx.sql.now();
  if ((await residualManifestDigest(tx, input.engagementId, now)) !== input.residualManifestDigest) throw new DomainError("residual_incomplete", "残余清单摘要与当前权威事实不符");
  for (const subject of await residualState(tx, input.engagementId, now)) if (subject.disposition === null) throw new DomainError("residual_incomplete", `残余事实未获操作员处置：${subject.subjectId}`);
  await validatePhysicalAndSpool(tx, input.engagementId, control, now);
  const pendingJob = await tx.sql.get("SELECT job_id FROM eb_jobs WHERE engagement_id=? AND status IN ('queued','running') LIMIT 1", input.engagementId);
  if (pendingJob) throw new DomainError("conflict", "仍有未完成任务");
  const snapshot = await createSourceSnapshot(tx, principal, { executionGeneration: input.executionGeneration, scopeRevision: input.scopeRevision, taskManifestRevision: input.taskManifestRevision });
  const manifest = await storeManifest(tx, snapshot);
  const changed = await tx.sql.run(
    "UPDATE eb_engagement_control SET revision=revision+1,launch_gate='closed',reconciliation_receipt=NULL WHERE engagement_id=? AND revision=? AND execution_generation=? AND manager_epoch=? AND owner_host=? AND launch_gate='open'",
    input.engagementId, input.expectedRevision, input.executionGeneration, control.manager_epoch, principal.id,
  );
  if (changed.changes !== 1) throw new DomainError("stale_version", "封板控制面并发冲突");
  const state: EbFinalizationState = { engagementId: input.engagementId, revision: control.revision + 1, phase: "source_set_frozen", launchGate: "closed", sourceManifestDigest: manifest.digest, executionGeneration: input.executionGeneration };
  await tx.sql.run(
    "INSERT INTO eb_finalizations(engagement_id,execution_generation,phase,scope_revision,task_manifest_revision,candidate_intake_watermark,source_manifest_digest,selected_report_revision,body) VALUES(?,?,?,?,?,?,?,?,?)",
    input.engagementId, input.executionGeneration, state.phase, input.scopeRevision, input.taskManifestRevision, input.candidateIntakeWatermark, manifest.digest, null, JSON.stringify(state),
  );
  return rememberRequest(tx, principal, "eb.finalization.seal", input as unknown as JsonObject, state as unknown as JsonObject) as unknown as EbFinalizationState;
}

export async function reopenFinalization(tx: EbTransaction, principal: EbPrincipal, input: EbFinalizationReopenRequest): Promise<EbFinalizationState> {
  if (principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "只有同项目操作员可以重开最终化");
  const prior = await priorRequest(tx, principal, "eb.finalization.reopen", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbFinalizationState;
  const control = await requireControl(tx.sql, input.engagementId);
  const old = await latestFinalization(tx, input.engagementId);
  if (!old || old.execution_generation !== control.execution_generation || control.launch_gate !== "closed") throw new DomainError("conflict", "只有当前已封板 generation 可以重开");
  if (!await tx.sql.get("SELECT 1 FROM eb_scope_revisions WHERE engagement_id=? AND scope_revision=?", input.engagementId, input.scopeRevision)) throw new DomainError("stale_version", "重开范围修订无效");
  const changed = await tx.sql.run(
    "UPDATE eb_engagement_control SET revision=revision+1,execution_generation=execution_generation+1,launch_gate='closed',reconciliation_receipt=NULL WHERE engagement_id=? AND revision=? AND execution_generation=? AND launch_gate='closed'",
    input.engagementId, input.expectedRevision, control.execution_generation,
  );
  if (changed.changes !== 1) throw new DomainError("stale_version", "重开控制面并发冲突");
  const state: EbFinalizationState = { engagementId: input.engagementId, revision: control.revision + 1, phase: "reopened", launchGate: "closed", sourceManifestDigest: null, executionGeneration: control.execution_generation + 1 };
  await tx.sql.run("UPDATE eb_finalizations SET phase='reopened',body=json_set(body,'$.phase','reopened','$.launchGate','closed') WHERE engagement_id=? AND execution_generation=?", input.engagementId, control.execution_generation);
  return rememberRequest(tx, principal, "eb.finalization.reopen", input as unknown as JsonObject, state as unknown as JsonObject) as unknown as EbFinalizationState;
}

export async function queryFinalization(tx: EbTransaction, principal: EbPrincipal, input: EbFinalizationQueryRequest): Promise<EbFinalizationQueryResult> {
  if (principal.role !== "host" && principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "最终化查询身份与项目不符");
  const currentControl = await control(tx, input.engagementId);
  return parseFinalization(await latestFinalization(tx, input.engagementId), currentControl);
}


export async function openSource(tx: EbTransaction, principal: EbPrincipal, input: EbSourceOpenRequest): Promise<EbSourceOpenResult> {
  requireHost(principal, input.engagementId);
  const state = await queryFinalization(tx, principal, { engagementId: input.engagementId });
  if (state.executionGeneration !== input.executionGeneration || !["execution_sealed", "source_set_frozen"].includes(state.phase)) throw new DomainError("source_snapshot_changed", "当前 generation 尚未执行封板");
  const existing = await tx.sql.get<{ snapshot_id: string; read_seq: number; body: string }>(
    "SELECT snapshot_id,read_seq,body FROM eb_source_snapshots WHERE engagement_id=? AND execution_generation=? ORDER BY rowid DESC LIMIT 1",
    input.engagementId, input.executionGeneration,
  );
  const snapshot = existing ? JSON.parse(existing.body) as EbSourceSnapshot : await createSourceSnapshot(tx, principal, { ...input, scopeRevision: (await plannerScopeRevision(tx, input.engagementId)), taskManifestRevision: await plannerTaskRevision(tx, input.engagementId) });
  return { snapshotId: snapshot.snapshotId, sourceReadSeq: snapshot.sourceReadSeq, total: snapshot.totals.total };
}

async function plannerScopeRevision(tx: EbTransaction, engagementId: string): Promise<string> {
  const row = await tx.sql.get<{ decision_body: string }>("SELECT decision_body FROM eb_planner_decisions WHERE engagement_id=? ORDER BY rowid DESC LIMIT 1", engagementId);
  if (!row) throw new DomainError("finalization_intent_required", "缺少当前 Planner 范围");
  return String((JSON.parse(row.decision_body) as { scopeRevision: string }).scopeRevision);
}

async function plannerTaskRevision(tx: EbTransaction, engagementId: string): Promise<string> {
  const row = await tx.sql.get<{ decision_body: string }>("SELECT decision_body FROM eb_planner_decisions WHERE engagement_id=? ORDER BY rowid DESC LIMIT 1", engagementId);
  if (!row) throw new DomainError("finalization_intent_required", "缺少当前 Planner 任务清单");
  return String((JSON.parse(row.decision_body) as { planRevision: string }).planRevision);
}

export async function pageSource(tx: EbTransaction, principal: EbPrincipal, input: EbSourcePageRequest): Promise<EbSourcePage> {
  requireHost(principal, input.engagementId);
  const snapshot = await readSnapshot(tx, input.engagementId, input.snapshotId);
  const position = input.cursor === null ? { after: [], scanned: 0 } : decodeCursor(input.engagementId, input.snapshotId, snapshot.sourceReadSeq, principal, input.cursor);
  const start = input.cursor === null ? 0 : snapshot.entries.findIndex(entry => compareEntry(entry, position.after) > 0);
  if (start < 0) throw new DomainError("invalid_cursor", "来源游标排序位置无效");
  const selected = snapshot.entries.slice(start, start + input.limit);
  const complete = position.scanned + selected.length === snapshot.entries.length;
  const last = selected.at(-1);
  const nextCursor = complete || !last ? null : encodeCursor({ engagementId: input.engagementId, snapshotId: input.snapshotId, readSeq: snapshot.sourceReadSeq, principalId: principal.id, principalRole: principal.role, acl: "host_all_sources", after: [last.kind, last.sourceId, last.revision], scanned: position.scanned + selected.length });
  return { snapshotId: snapshot.snapshotId, sourceReadSeq: snapshot.sourceReadSeq, entries: selected, nextCursor, complete, incomplete: !complete, ...snapshot.watermarks };
}

export async function freezeSource(tx: EbTransaction, principal: EbPrincipal, input: EbSourceFreezeRequest): Promise<EbSourceManifest> {
  requireHost(principal, input.engagementId);
  const snapshot = await readSnapshot(tx, input.engagementId, input.snapshotId);
  await validateSources(tx, input.engagementId);
  const existing = await tx.sql.get<{ manifest_digest: string; body: string }>("SELECT manifest_digest,body FROM eb_source_manifests WHERE engagement_id=? AND execution_generation=?", input.engagementId, snapshot.executionGeneration);
  if (existing) {
    if (existing.manifest_digest !== manifestDigest(snapshot)) throw new DomainError("source_snapshot_changed", "冻结来源与已固定摘要不一致");
    return JSON.parse(existing.body) as EbSourceManifest;
  }
  const manifest = await storeManifest(tx, snapshot);
  await tx.sql.run("UPDATE eb_finalizations SET phase='source_set_frozen',source_manifest_digest=?,body=json_set(body,'$.phase','source_set_frozen','$.sourceManifestDigest',?) WHERE engagement_id=? AND execution_generation=?", manifest.digest, manifest.digest, input.engagementId, snapshot.executionGeneration);
  return manifest;
}

export async function querySource(tx: EbTransaction, principal: EbPrincipal, input: EbSourceQueryRequest): Promise<EbSourceManifest> {
  if (principal.role !== "host" && principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "来源查询身份与项目不符");
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_source_manifests WHERE engagement_id=? AND execution_generation=?", input.engagementId, input.executionGeneration);
  if (!row) throw new DomainError("source_incomplete", "当前 generation 尚无冻结来源");
  return JSON.parse(row.body) as EbSourceManifest;
}

export async function recordResidualDisposition(tx: EbTransaction, principal: EbPrincipal, input: EbResidualDisposition): Promise<EbResidualQueryResult> {
  if (principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "残余处置只允许同项目操作员");
  const prior = await priorRequest(tx, principal, "eb.residual.disposition", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbResidualQueryResult;
  const control = await requireControl(tx.sql, input.engagementId);
  if (control.revision !== input.expectedRevision) throw new DomainError("stale_version", "残余处置控制修订已过期");
  const subjects = await residualSubjects(tx, input.engagementId);
  const subject = subjects.find(item => item.subjectId === input.subjectId && subjectRevisionMatches(item, input.subjectRevision));
  if (!subject || subject.kind !== input.kind) throw new DomainError("residual_incomplete", "残余对象不存在或修订不符");
  if (subject.kind === "action" && subject.originalStatus === "authorized") throw new DomainError("conflict", "已授权动作仍需真实结果，不能用风险接受替代");
  const physical = await tx.sql.get<{ kind: string }>(
    "SELECT e.kind FROM eb_runtime_effects e JOIN work_runs w ON w.run_id=e.run_id WHERE e.engagement_id=? AND (e.status='unknown' OR (e.kind='stop' AND e.status<>'applied')) LIMIT 1",
    input.engagementId,
  );
  if (physical) throw new DomainError("physical_state_unresolved", "未知物理启动或停止不能被风险接受");
  const now = await tx.sql.now();
  if (input.expiresAt !== null && Date.parse(input.expiresAt) <= Date.parse(now)) throw new DomainError("validation_error", "残余处置已过期");
  for (const reference of input.evidenceRefs) {
    const artifact = await tx.sql.get<{ body: string }>("SELECT body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", input.engagementId, reference);
    const body = artifact ? JSON.parse(artifact.body) as { content_status?: unknown; integrity_status?: unknown } : undefined;
    if (!body || body.content_status !== "available" || body.integrity_status !== "verified") throw new DomainError("residual_incomplete", "残余处置证据原文不可复核");
  }
  await tx.sql.run(
    "UPDATE eb_engagement_control SET revision=revision+1 WHERE engagement_id=? AND revision=?",
    input.engagementId, input.expectedRevision,
  );
  await tx.sql.run(
    "INSERT INTO eb_residual_dispositions(disposition_id,engagement_id,subject_id,subject_revision,operator_id,request_id,body) VALUES(?,?,?,?,?,?,?)",
    uuidv7(), input.engagementId, input.subjectId, input.subjectRevision, principal.id, input.requestId, JSON.stringify(input),
  );
  return rememberRequest(tx, principal, "eb.residual.disposition", input as unknown as JsonObject, { subjectId: input.subjectId, subjectRevision: input.subjectRevision, kind: input.kind, originalStatus: subject.originalStatus, dispositionStatus: "accepted_with_limitations", disposition: input } as unknown as JsonObject) as unknown as EbResidualQueryResult;
}

function subjectRevisionMatches(subject: Subject, expected: string): boolean { return subject.subjectRevision === expected; }

export async function queryResidual(tx: EbTransaction, principal: EbPrincipal, input: EbResidualQueryRequest): Promise<EbResidualQueryResult> {
  if (principal.role !== "host" && principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "残余查询身份与项目不符");
  const subject = (await residualSubjects(tx, input.engagementId)).find(item => item.subjectId === input.subjectId);
  if (!subject) throw new DomainError("residual_incomplete", "残余对象不存在");
  const disposition = await effectiveResidual(tx, input.engagementId, subject, await tx.sql.now());
  return { ...subject, dispositionStatus: disposition === null ? "not_disposed" : "accepted_with_limitations", disposition };
}
