import type { EzBuddyConfiguration } from "./types.js";
import type {
  EbFinalReportIr,
  EbFinalReportRevision,
  EbFinalizationQueryRequest,
  EbFinalizationQueryResult,
  EbFinalizationReopenRequest,
  EbFinalizationState,
  EbJobExecution,
  EbPrincipal,
  EbPublicationRecord,
  EbPublishedReportArtifact,
  EbFinalizationPreflightRequest,
  EbFinalizationPreflightResult,
  EbReportInputsQueryRequest,
  EbReportInputs,
  EbReviewSnapshot,
  EbReviewerShardResult,
  EbReportAcceptResult,
  EbQaIssue,
  EbReportArtifactCommitRequest,
  EbReportArtifactRecord,
  EbReportIrCommitRequest,
  EbReportPublishRequest,
  EbReportQaCommitRequest,
  EbReportQaRecord,
  EbReportWriterCommitRequest,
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
  CoverageCellBinding,
  JsonObject,
} from "@taric/schemas";
import { createHash } from "node:crypto";
import { ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import { digest } from "./digest.js";
import type { EbTransaction } from "./transaction.js";
import { priorRequest, rememberRequest, requireControl } from "./processing-authorization.js";
import { readCandidateBarrier } from "./candidates.js";
import { currentRecoveryBlockers } from "./manager-snapshot.js";
import { commitJobResult } from "./jobs.js";
import { queryCoverage } from "./engagement-coverage.js";
import { observerAuditBarrierState } from "./audit-observations.js";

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

async function productPointers(tx: EbTransaction, engagementId: string): Promise<{ scope_revision: string | null; plan_revision: string | null }> {
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND engagement_id=?", engagementId, engagementId);
  const workbench = row ? (JSON.parse(row.body) as { eb_workbench?: { currentScopeRevision?: unknown; currentPlanRevision?: unknown } }).eb_workbench : undefined;
  return {
    scope_revision: typeof workbench?.currentScopeRevision === "string" ? workbench.currentScopeRevision : null,
    plan_revision: typeof workbench?.currentPlanRevision === "string" ? workbench.currentPlanRevision : null,
  };
}

async function updateFinalizationPhaseBody(tx: EbTransaction, engagementId: string, executionGeneration: number, phase: string, extraBody: Record<string, unknown> = {}, selectedReportRevision?: number): Promise<void> {
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_finalizations WHERE engagement_id=? AND execution_generation=?", engagementId, executionGeneration);
  const prior = row ? JSON.parse(row.body) as Record<string, unknown> : {};
  const body = JSON.stringify({ ...prior, ...extraBody, phase });
  if (selectedReportRevision !== undefined) {
    await tx.sql.run("UPDATE eb_finalizations SET phase=?,selected_report_revision=?,body=? WHERE engagement_id=? AND execution_generation=?", phase, selectedReportRevision, body, engagementId, executionGeneration);
  } else {
    await tx.sql.run("UPDATE eb_finalizations SET phase=?,body=? WHERE engagement_id=? AND execution_generation=?", phase, body, engagementId, executionGeneration);
  }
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
  const row = await tx.sql.get<{ job_id: string; decision_body: string; receipt_body: string }>(
    `SELECT job_id,decision_body,receipt_body FROM eb_planner_decisions WHERE engagement_id=? ORDER BY CAST(${tx.sql.jsonValue("receipt_body", "currentControlRevision")} AS BIGINT) DESC, decision_id DESC LIMIT 1`,
    engagementId,
  );
  if (!row) throw new DomainError("finalization_intent_required", "项目尚无 Planner 决定");
  const decision = JSON.parse(row.decision_body) as { kind?: unknown; scopeRevision?: unknown; planRevision?: unknown };
  const receipt = JSON.parse(row.receipt_body) as { decisionId?: unknown; kind?: unknown; effect?: { kind?: unknown } };
  if (decision.kind !== "seal_ready" || receipt.kind !== "seal_ready" || receipt.effect?.kind !== "seal_intent" || receipt.decisionId !== decisionRef) {
    throw new DomainError("finalization_intent_required", "封板引用的不是当前 seal_ready Planner 意图");
  }
  return { jobId: row.job_id, scopeRevision: String(decision.scopeRevision), taskManifestRevision: String(decision.planRevision) };
}

/** 查询真正未决的 Planner 重试：已被更新的已提交 seal_ready 规划任务取代的历史语义重试不再阻断封板。 */
async function unresolvedPlannerRetries(tx: EbTransaction, engagementId: string, sealJobId: string | null): Promise<Array<{ root_job_id: string }>> {
  if (!sealJobId) {
    return tx.sql.all<{ root_job_id: string }>(
      "SELECT root_job_id FROM eb_planner_retries WHERE engagement_id=? AND successor_job_id IS NULL ORDER BY root_job_id",
      engagementId,
    );
  }
  return tx.sql.all<{ root_job_id: string }>(
    `SELECT r.root_job_id FROM eb_planner_retries r WHERE r.engagement_id=? AND r.successor_job_id IS NULL AND NOT EXISTS (SELECT 1 FROM eb_jobs js JOIN eb_jobs jr ON jr.engagement_id=r.engagement_id AND jr.job_id=r.root_job_id WHERE js.engagement_id=r.engagement_id AND js.job_id=? AND ${tx.sql.backend === "postgresql" ? 'js.job_id COLLATE "C" > jr.job_id COLLATE "C"' : "js.rowid > jr.rowid"}) ORDER BY r.root_job_id`,
    engagementId,
    sealJobId,
  );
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
    subjects.push({
      subjectId: assignment.assignment_id,
      subjectRevision: digest({ assignmentId: assignment.assignment_id, revision: assignment.revision, phase: assignment.phase, taskManifest: JSON.parse(assignment.task_manifest) as JsonObject }),
      kind: "terminal",
      originalStatus: assignment.phase,
    });
  }
  const reviews = await tx.sql.all<{ review_case_id: string; phase: string; snapshot_revision: number }>(
    "SELECT review_case_id,phase,snapshot_revision FROM eb_review_cases WHERE engagement_id=? AND phase IN ('manual_review','cancelled') ORDER BY review_case_id",
    engagementId,
  );
  for (const review of reviews) subjects.push({
    subjectId: review.review_case_id,
    subjectRevision: digest({ reviewCaseId: review.review_case_id, snapshotRevision: review.snapshot_revision, phase: review.phase }),
    kind: "terminal",
    originalStatus: review.phase,
  });
  return subjects;
}

async function effectiveResidual(tx: EbTransaction, engagementId: string, subject: Subject, now: string): Promise<EbResidualDisposition | null> {
  const row = await tx.sql.get<{ body: string }>(
    "SELECT body FROM eb_residual_dispositions WHERE engagement_id=? AND subject_id=? AND subject_revision=? ORDER BY disposition_id DESC LIMIT 1",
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
    const separator = blocker.indexOf(":");
    const domain = separator === -1 ? blocker : blocker.slice(0, separator);
    const id = separator === -1 ? "" : blocker.slice(separator + 1);
    if (domain === "action" && disposed.has(id)) continue;
    throw new DomainError("conflict", `执行、交付或未处置副作用尚未收敛：${blocker}`);
  }
  const unfinishedAssignment = await tx.sql.get<{ assignment_id: string; phase: string }>(
    "SELECT assignment_id,phase FROM eb_assignments WHERE engagement_id=? AND phase NOT IN ('verified_complete','verified_blocked','manual_review','deadline_exceeded','handed_off','cancelled') LIMIT 1",
    engagementId,
  );
  if (unfinishedAssignment) throw new DomainError("conflict", `分工尚未完成审核决策：${unfinishedAssignment.assignment_id}`);
  const unfinishedReviewers = await tx.sql.all<{ execution_id: string; review_case_id: string; status: string; case_phase: string | null }>(
    "SELECT r.execution_id,r.review_case_id,r.status,c.phase AS case_phase FROM eb_reviewer_executions r LEFT JOIN eb_review_cases c ON c.engagement_id=r.engagement_id AND c.review_case_id=r.review_case_id WHERE r.engagement_id=? AND r.status IN ('begun','unknown') ORDER BY r.execution_id",
    engagementId,
  );
  for (const reviewer of unfinishedReviewers) {
    if (
      reviewer.status === "unknown"
      && (reviewer.case_phase === "manual_review" || reviewer.case_phase === "cancelled")
      && disposed.has(reviewer.review_case_id)
    ) {
      continue;
    }
    throw new DomainError("conflict", `独立审核执行尚未收敛：${reviewer.execution_id}`);
  }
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
  const assignmentCells = new Map<string, string[]>();
  const supersededAssignments = new Set((await tx.sql.all<{ predecessor_assignment_id: string }>(
    "SELECT predecessor_assignment_id FROM eb_assignment_continuations WHERE engagement_id=?", engagementId,
  )).map(row => row.predecessor_assignment_id));
  const push = (sourceId: string, kind: EbSourceEntry["kind"], revision: string, contentDigest: string, coverageCellRefs: string[], inclusion: EbSourceEntry["inclusion"], reason: string, evidenceRefs: string[] = []) => entries.push({ sourceId, kind, revision, contentDigest, coverageCellRefs: [...new Set(coverageCellRefs)].sort(), inclusion, reason, evidenceRefs });
  for (const row of await tx.sql.all<{ assignment_id: string; revision: number; task_manifest: string }>("SELECT assignment_id,revision,task_manifest FROM eb_assignments WHERE engagement_id=? ORDER BY assignment_id", engagementId)) {
    const manifest = JSON.parse(row.task_manifest) as JsonObject;
    const cells = Array.isArray(manifest.coverageCellRefs) ? manifest.coverageCellRefs.filter(value => typeof value === "string") as string[] : [];
    assignmentCells.set(row.assignment_id, cells);
    push(row.assignment_id, "assignment", String(row.revision), digest(manifest), cells, supersededAssignments.has(row.assignment_id) ? "superseded" : "included", supersededAssignments.has(row.assignment_id) ? "权威continuation前身分工" : "权威分工输入");
  }
  for (const row of await tx.sql.all<{ run_id: string; generation: number; body: string; assignment_id: string | null }>(
    "SELECT w.run_id,w.generation,w.body,a.assignment_id FROM work_runs w LEFT JOIN eb_assignments a ON a.job_id=w.work_item_id WHERE w.engagement_id=? ORDER BY w.run_id",
    engagementId,
  )) {
    const body = JSON.parse(row.body) as JsonObject;
    const cells = row.assignment_id ? assignmentCells.get(row.assignment_id) ?? [] : [];
    const runSuperseded = row.assignment_id !== null && supersededAssignments.has(row.assignment_id);
    push(row.run_id, "run", String(row.generation), digest(body), cells, runSuperseded ? "superseded" : "included", runSuperseded ? "权威continuation前身执行" : "权威执行事实");
  }
  const reports = await tx.sql.all<{ report_id: string; report_revision: number; payload_hash: string; assignment_id: string; submission_kind: string }>("SELECT report_id,report_revision,payload_hash,assignment_id,submission_kind FROM eb_reports WHERE engagement_id=? ORDER BY report_id,report_revision", engagementId);
  const latestFinal = new Map<string, number>();
  for (const row of reports) if (row.submission_kind === "final") latestFinal.set(row.assignment_id, Math.max(latestFinal.get(row.assignment_id) ?? 0, row.report_revision));
  for (const row of reports) {
    const superseded = supersededAssignments.has(row.assignment_id) || (latestFinal.get(row.assignment_id) ?? 0) > row.report_revision;
    const inclusion = superseded ? "superseded" : row.submission_kind === "final" ? "included" : "unresolved";
    push(`${row.report_id}@${row.report_revision}`, "report", String(row.report_revision), row.payload_hash, assignmentCells.get(row.assignment_id) ?? [], inclusion, superseded ? "权威后续报告或continuation已替换历史报告" : row.submission_kind === "final" ? "权威最终报告提交" : "增量报告尚待最终报告收敛");
  }
  for (const row of await tx.sql.all<{ review_case_id: string; snapshot_revision: number; snapshot_hash: string | null; body: string; assignment_id: string }>("SELECT review_case_id,snapshot_revision,snapshot_hash,snapshot_body AS body,assignment_id FROM eb_review_cases WHERE engagement_id=? ORDER BY review_case_id,snapshot_revision", engagementId)) {
    push(row.review_case_id, "review", String(row.snapshot_revision), row.snapshot_hash ?? digest(JSON.parse(row.body || "{}") as JsonObject), assignmentCells.get(row.assignment_id) ?? [], supersededAssignments.has(row.assignment_id) ? "superseded" : "included", supersededAssignments.has(row.assignment_id) ? "权威continuation已替换前身审核" : "权威审核案");
  }
  for (const row of await tx.sql.all<{ decision_id: string; request_digest: string; job_id: string }>("SELECT decision_id,request_digest,job_id FROM eb_planner_decisions WHERE engagement_id=? ORDER BY decision_id", engagementId)) {
    push(row.decision_id, "decision", row.job_id, row.request_digest, [], "included", "权威 Planner 决定");
  }
  for (const row of await tx.sql.all<{ content_ref: string; version: number; body: string; session_id: string }>("SELECT content_ref,version,body,session_id FROM artifact_catalog WHERE engagement_id=? ORDER BY content_ref,version", engagementId)) {
    const body = JSON.parse(row.body) as JsonObject;
    push(row.content_ref, "evidence", String(row.version), String(body.content_hash ?? digest(body)), [], "included", "已验证 Artifact 正文", [row.content_ref]);
  }
  for (const row of await tx.sql.all<{ action_id: string; status: string; body: string }>("SELECT a.action_id,a.status,a.body FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? ORDER BY a.action_id", engagementId)) {
    push(row.action_id, "admission", digest(JSON.parse(row.body) as JsonObject), digest(JSON.parse(row.body) as JsonObject), [], row.status === "unknown" ? "unresolved" : "included", row.status === "unknown" ? "动作结果未知" : "权威动作审计");
  }
  for (const row of await tx.sql.all<{ candidate_id: string; revision: number; source_refs: string; scope_disposition: string; intake_sequence: number }>("SELECT candidate_id,revision,source_refs,scope_disposition,intake_sequence FROM eb_candidates WHERE engagement_id=? AND execution_generation=? ORDER BY candidate_id", engagementId, generation)) {
    const disposition = JSON.parse(row.scope_disposition) as JsonObject;
    const content = digest({ sourceRefs: JSON.parse(row.source_refs) as JsonObject, disposition });
    push(row.candidate_id, "candidate", String(row.revision), content, [], disposition.kind === undefined || disposition.kind === "unresolved" ? "unresolved" : disposition.kind === "excluded" || disposition.kind === "deferred" ? "excluded" : "included", "候选来源与范围处置");
  }
  for (const row of await tx.sql.all<{ session_id: string; sequence: number; content_hash: string }>("SELECT session_id,sequence,content_hash FROM eb_history_segments WHERE engagement_id=? AND branch_id='main' ORDER BY session_id,sequence", engagementId)) {
    push(`${row.session_id}:main:${row.sequence}`, "history", String(row.sequence), row.content_hash, [], "included", "连续历史原文");
  }
  const excludedReviewCaseIds = new Set<string>();
  const excludedAssignmentIds = new Set<string>();
  for (const subject of await residualState(tx, engagementId, now)) {
    if (subject.disposition === null) continue;
    if (subject.kind === "action" && subject.originalStatus === "unknown") {
      const target = entries.find(entry => entry.sourceId === subject.subjectId && entry.kind === "admission");
      if (target) {
        target.inclusion = "excluded";
        target.reason = "操作员保留未知事实并披露限制";
        target.evidenceRefs = subject.disposition.evidenceRefs;
      }
    } else if (subject.kind === "terminal" && (subject.originalStatus === "manual_review" || subject.originalStatus === "cancelled")) {
      const reviewTarget = entries.find(entry => entry.sourceId === subject.subjectId && entry.kind === "review" && entry.inclusion === "included");
      if (reviewTarget) {
        reviewTarget.inclusion = "excluded";
        reviewTarget.reason = "操作员已显式处置未收敛审核并披露限制";
        reviewTarget.evidenceRefs = subject.disposition.evidenceRefs;
        excludedReviewCaseIds.add(subject.subjectId);
      }
      if (entries.some(entry => entry.sourceId === subject.subjectId && entry.kind === "assignment")) {
        excludedAssignmentIds.add(subject.subjectId);
      }
    }
  }
  if (excludedReviewCaseIds.size > 0 || excludedAssignmentIds.size > 0) {
    for (const reviewCase of await tx.sql.all<{ review_case_id: string; assignment_id: string; report_id: string; report_revision: number }>(
      "SELECT review_case_id,assignment_id,report_id,report_revision FROM eb_review_cases WHERE engagement_id=?",
      engagementId,
    )) {
      if (!excludedReviewCaseIds.has(reviewCase.review_case_id) && !excludedAssignmentIds.has(reviewCase.assignment_id)) continue;
      const reportTarget = entries.find(entry => entry.kind === "report" && entry.sourceId === `${reviewCase.report_id}@${reviewCase.report_revision}` && entry.inclusion === "included");
      if (reportTarget) {
        reportTarget.inclusion = "excluded";
        reportTarget.reason = "所属分派进入人工复核或取消且已显式处置，报告不纳入已验证主体而保留于限制披露";
      }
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
    `SELECT c.content_ref FROM artifact_catalog c LEFT JOIN artifact_catalog_watermarks w ON w.engagement_id=c.engagement_id AND w.session_id=c.session_id WHERE c.engagement_id=? AND (${tx.sql.jsonValue("c.body", "content_status")}<>'available' OR ${tx.sql.jsonValue("c.body", "integrity_status")}<>'verified' OR w.index_status IS NULL OR w.index_status<>'current' OR NOT EXISTS (SELECT 1 FROM artifact_chunks k WHERE k.content_ref=c.content_ref)) LIMIT 1`,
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
    // 封板瞬间冻结有效残余处置的限制说明（过期/被取代的处置已由 residualState 排除）：报告 Writer 与 QA 只从这份随快照持久化、受清单摘要保护的冻结清单派生 limitations，消除二者之间的 TOCTOU。
    residualLimitations: [...new Set((await residualState(tx, principal.engagementId, await tx.sql.now())).flatMap(subject => subject.disposition?.limitations ?? []).map(line => line.trim()).filter(Boolean))].sort(),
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

function encodeCursor(input: { engagementId: string; snapshotId: string; readSeq: number; principalId: string; principalRole: string; acl: "host_all_sources"; after: string[] }): string {
  return Buffer.from(JSON.stringify(input)).toString("base64url");
}

function decodeCursor(engagementId: string, snapshotId: string, readSeq: number, principal: EbPrincipal, value: string): { after: string[] } {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    const keys = ["engagementId", "snapshotId", "readSeq", "principalId", "principalRole", "acl", "after"];
    if (Object.keys(parsed).sort().join("\0") !== keys.sort().join("\0") || parsed.engagementId !== engagementId || parsed.snapshotId !== snapshotId || parsed.readSeq !== readSeq || parsed.principalId !== principal.id || parsed.principalRole !== principal.role || parsed.acl !== "host_all_sources" || !Array.isArray(parsed.after) || parsed.after.some(item => typeof item !== "string")) throw new Error();
    return { after: parsed.after as string[] };
  } catch {
    throw new DomainError("invalid_cursor", "来源分页游标无效或跨快照");
  }
}

function compareEntry(left: EbSourceEntry, right: string[]): number {
  const value = [left.kind, left.sourceId, left.revision];
  return JSON.stringify(value) < JSON.stringify(right) ? -1 : JSON.stringify(value) > JSON.stringify(right) ? 1 : 0;
}

/** 悬空执行花名册：仍处于 queued/working/settling 的 Solver/Retester 成员（系统成员不参与）。 */
async function danglingExecutionRoster(tx: EbTransaction, engagementId: string): Promise<Array<{ name: string }>> {
  return tx.sql.all<{ name: string }>("SELECT name FROM eb_roster_members WHERE engagement_id=? AND role_kind IN ('solver','retester') AND state IN ('queued','working','settling') ORDER BY name", engagementId);
}

export async function sealFinalization(tx: EbTransaction, principal: EbPrincipal, input: EbSealIntent): Promise<EbFinalizationState> {
  requireHost(principal, input.engagementId);
  const prior = await priorRequest(tx, principal, "eb.finalization.seal", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbFinalizationState;
  const control = await requireControl(tx.sql, input.engagementId, principal.id);
  if (control.revision !== input.expectedRevision || control.execution_generation !== input.executionGeneration || control.launch_gate !== "open") throw new DomainError("stale_version", "封板控制修订、代际或执行门已变化");
  const intent = await plannerIntent(tx, input.engagementId, input.plannerDecisionRef);
  if (intent.scopeRevision !== input.scopeRevision || intent.taskManifestRevision !== input.taskManifestRevision) throw new DomainError("stale_version", "Planner 意图未绑定当前范围或任务清单");
  const pointer = await productPointers(tx, input.engagementId);
  if (pointer?.scope_revision !== input.scopeRevision || pointer.plan_revision !== input.taskManifestRevision) throw new DomainError("stale_version", "封板范围或任务清单不是当前产品指针");
  const barrier = await readCandidateBarrier(tx, principal, { engagementId: input.engagementId, executionGeneration: input.executionGeneration, expectedIntakeWatermark: input.candidateIntakeWatermark });
  if (barrier.intakeWatermark !== input.candidateIntakeWatermark || barrier.dispositionWatermark !== input.dispositionWatermark || barrier.unresolvedCount > 0 || barrier.archiveGapCount > 0 || barrier.unresolvedLeadCount > 0) throw new DomainError("candidate_incomplete", "候选 intake、处置水位、归档或未消化线索屏障不完整");
  const now = await tx.sql.now();
  if ((await residualManifestDigest(tx, input.engagementId, now)) !== input.residualManifestDigest) throw new DomainError("residual_incomplete", "残余清单摘要与当前权威事实不符");
  for (const subject of await residualState(tx, input.engagementId, now)) if (subject.disposition === null) throw new DomainError("residual_incomplete", `残余事实未获操作员处置：${subject.subjectId}`);
  const coverageGaps = await coverageClosureBlockers(tx, input.engagementId, input.scopeRevision, input.taskManifestRevision, now);
  if (coverageGaps.length > 0) throw new DomainError("coverage_incomplete", describeCoverageGaps(coverageGaps));
  await validatePhysicalAndSpool(tx, input.engagementId, control, now);
  const pendingJob = await tx.sql.get<{ job_id: string }>("SELECT job_id FROM eb_jobs WHERE engagement_id=? AND (status IN ('queued','deferred_queued','running') OR active_run_ref IS NOT NULL) LIMIT 1", input.engagementId);
  if (pendingJob) throw new DomainError("conflict", `任务未完成或仍绑定活动执行：${pendingJob.job_id}`);
  const dangling = await danglingExecutionRoster(tx, input.engagementId);
  if (dangling.length > 0) throw new DomainError("conflict", `roster_dangling:${dangling.map(member => member.name).join(",")}`);
  const [pendingRetry] = await unresolvedPlannerRetries(tx, input.engagementId, intent.jobId);
  if (pendingRetry) throw new DomainError("conflict", `存在待重试规划任务：${pendingRetry.root_job_id}`);
  const auditBarrier = await observerAuditBarrierState(tx, input.engagementId, input.executionGeneration);
  if (auditBarrier.openProcessGapIds.length > 0) {
    throw new DomainError("residual_incomplete", `存在未处置审计过程缺口：${auditBarrier.openProcessGapIds.join(",")}`);
  }
  if (auditBarrier.observerWatermark < auditBarrier.finalEventWatermark) {
    throw new DomainError("conflict", `Observer 审计水位(${auditBarrier.observerWatermark})未追上可审计业务事件(${auditBarrier.finalEventWatermark})`);
  }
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
  await updateFinalizationPhaseBody(tx, input.engagementId, control.execution_generation, "reopened", { launchGate: "closed" });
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
  if (state.executionGeneration !== input.executionGeneration || state.phase !== "source_set_frozen" || state.sourceManifestDigest === null) throw new DomainError("source_snapshot_changed", "当前 generation 尚未由封板事务冻结来源");
  const existing = await tx.sql.get<{ snapshot_id: string; read_seq: number; body: string }>(
    "SELECT snapshot_id,read_seq,body FROM eb_source_snapshots WHERE engagement_id=? AND execution_generation=? ORDER BY read_seq DESC, snapshot_id DESC LIMIT 1",
    input.engagementId, input.executionGeneration,
  );
  if (!existing) throw new DomainError("source_incomplete", "封板事务缺少固定来源快照");
  const snapshot = JSON.parse(existing.body) as EbSourceSnapshot;
  return { snapshotId: snapshot.snapshotId, sourceReadSeq: snapshot.sourceReadSeq, total: snapshot.totals.total };
}

export async function pageSource(tx: EbTransaction, principal: EbPrincipal, input: EbSourcePageRequest): Promise<EbSourcePage> {
  requireHost(principal, input.engagementId);
  const snapshot = await readSnapshot(tx, input.engagementId, input.snapshotId);
  const position = input.cursor === null ? { after: [] } : decodeCursor(input.engagementId, input.snapshotId, snapshot.sourceReadSeq, principal, input.cursor);
  const start = input.cursor === null ? 0 : snapshot.entries.findIndex(entry => compareEntry(entry, position.after) > 0);
  if (start < 0) throw new DomainError("invalid_cursor", "来源游标排序位置无效");
  const selected = snapshot.entries.slice(start, start + input.limit);
  const complete = start + selected.length === snapshot.entries.length;
  const last = selected.at(-1);
  const nextCursor = complete || !last ? null : encodeCursor({ engagementId: input.engagementId, snapshotId: input.snapshotId, readSeq: snapshot.sourceReadSeq, principalId: principal.id, principalRole: principal.role, acl: "host_all_sources", after: [last.kind, last.sourceId, last.revision] });
  return { snapshotId: snapshot.snapshotId, sourceReadSeq: snapshot.sourceReadSeq, entries: selected, nextCursor, complete, incomplete: !complete, ...snapshot.watermarks };
}

export async function freezeSource(tx: EbTransaction, principal: EbPrincipal, input: EbSourceFreezeRequest): Promise<EbSourceManifest> {
  requireHost(principal, input.engagementId);
  const state = await queryFinalization(tx, principal, { engagementId: input.engagementId });
  const snapshot = await readSnapshot(tx, input.engagementId, input.snapshotId);
  await validateSources(tx, input.engagementId);
  const existing = await tx.sql.get<{ manifest_digest: string; body: string }>("SELECT manifest_digest,body FROM eb_source_manifests WHERE engagement_id=? AND execution_generation=?", input.engagementId, snapshot.executionGeneration);
  if (state.phase !== "source_set_frozen" || state.sourceManifestDigest === null || !existing || existing.manifest_digest !== manifestDigest(snapshot) || existing.manifest_digest !== state.sourceManifestDigest) throw new DomainError("source_snapshot_changed", "来源未被封板事务完整冻结或摘要不一致");
  return JSON.parse(existing.body) as EbSourceManifest;
}

export async function querySource(tx: EbTransaction, principal: EbPrincipal, input: EbSourceQueryRequest): Promise<EbSourceManifest> {
  if (principal.role !== "host" && principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "来源查询身份与项目不符");
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_source_manifests WHERE engagement_id=? AND execution_generation=?", input.engagementId, input.executionGeneration);
  if (!row) throw new DomainError("source_incomplete", "当前 generation 尚无冻结来源");
  return JSON.parse(row.body) as EbSourceManifest;
}

async function currentResidualWatermark(tx: EbTransaction, engagementId: string): Promise<number> {
  const row = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_residual_watermarks WHERE engagement_id=?", engagementId);
  return Number(row?.revision ?? 0);
}

async function advanceResidualWatermark(tx: EbTransaction, engagementId: string, now: string, expected?: number): Promise<number> {
  await tx.sql.run(
    "INSERT INTO eb_residual_watermarks(engagement_id,revision,updated_at) VALUES(?,0,?) ON CONFLICT(engagement_id) DO NOTHING",
    engagementId, now,
  );
  const expectedRevision = expected ?? await currentResidualWatermark(tx, engagementId);
  const changed = await tx.sql.run(
    "UPDATE eb_residual_watermarks SET revision=revision+1,updated_at=? WHERE engagement_id=? AND revision=?",
    now, engagementId, expectedRevision,
  );
  if (changed.changes !== 1) throw new DomainError("stale_version", "残余处置域水位并发冲突");
  return expectedRevision + 1;
}

/**
 * 当前真实的处置策略摘要（与 `eb.scope.query` 的 `projection.policyDigest` 同源）：工作台项目取当前范围修订的 digest；
 * 没有产品指针时取最新范围修订；旧库项目（无工作台范围修订）取当前 scope 记录的 policy_digest。没有任何范围时返回 null。
 */
async function currentScopePolicyDigest(tx: EbTransaction, engagementId: string): Promise<string | null> {
  const pointer = await productPointers(tx, engagementId);
  if (pointer.scope_revision) {
    const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_scope_revisions WHERE engagement_id=? AND scope_revision=?", engagementId, pointer.scope_revision);
    const current = row ? (JSON.parse(row.body) as { digest?: unknown }).digest : undefined;
    if (typeof current === "string") return current;
  }
  const latest = await tx.sql.get<{ body: string }>("SELECT body FROM eb_scope_revisions WHERE engagement_id=? ORDER BY scope_revision DESC LIMIT 1", engagementId);
  const latestDigest = latest ? (JSON.parse(latest.body) as { digest?: unknown }).digest : undefined;
  if (typeof latestDigest === "string") return latestDigest;
  const legacy = await tx.sql.get<{ body: string }>("SELECT body FROM records WHERE kind='scope' AND engagement_id=? ORDER BY version DESC LIMIT 1", engagementId);
  const legacyDigest = legacy ? (JSON.parse(legacy.body) as { policy_digest?: unknown }).policy_digest : undefined;
  return typeof legacyDigest === "string" ? legacyDigest : null;
}

/**
 * 残余对象“自己的”证据集合（处置只允许引用其中成员，禁止跨分派借用）：
 * - 动作：回执引用的产物 + 该动作所属运行产出的目录产物；
 * - 终态分派 / 审核案件：该分派的报告产物与报告证据、审核快照引用的产物与证据，以及该分派运行产出的目录产物。
 */
async function subjectEvidenceRefs(tx: EbTransaction, engagementId: string, subject: Subject): Promise<Set<string>> {
  const refs = new Set<string>();
  if (subject.kind === "action") {
    const row = await tx.sql.get<{ run_id: string; body: string }>("SELECT a.run_id,a.body FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? AND a.action_id=?", engagementId, subject.subjectId);
    if (!row) return refs;
    const body = JSON.parse(row.body) as { tool_binding?: { receipt?: { result?: { body?: { artifactRef?: unknown } } } } };
    if (typeof body.tool_binding?.receipt?.result?.body?.artifactRef === "string") refs.add(body.tool_binding.receipt.result.body.artifactRef);
    for (const artifact of await tx.sql.all<{ content_ref: string }>("SELECT content_ref FROM artifact_catalog WHERE engagement_id=? AND work_run_id=?", engagementId, row.run_id)) refs.add(artifact.content_ref);
    return refs;
  }
  const assignment = await tx.sql.get<{ assignment_id: string }>("SELECT assignment_id FROM eb_assignments WHERE engagement_id=? AND assignment_id=?", engagementId, subject.subjectId);
  const assignmentId = assignment?.assignment_id ?? (await tx.sql.get<{ assignment_id: string }>("SELECT assignment_id FROM eb_review_cases WHERE engagement_id=? AND review_case_id=?", engagementId, subject.subjectId))?.assignment_id;
  if (!assignmentId) return refs;
  const runs = new Set<string>();
  for (const report of await tx.sql.all<{ run_id: string; report_artifact_ref: string; body: string }>("SELECT run_id,report_artifact_ref,body FROM eb_reports WHERE engagement_id=? AND assignment_id=?", engagementId, assignmentId)) {
    runs.add(report.run_id);
    refs.add(report.report_artifact_ref);
    const body = JSON.parse(report.body) as { evidenceRefs?: Array<{ ref?: unknown }> };
    for (const item of body.evidenceRefs ?? []) if (typeof item?.ref === "string") refs.add(item.ref);
  }
  for (const review of await tx.sql.all<{ snapshot_body: string | null }>("SELECT snapshot_body FROM eb_review_cases WHERE engagement_id=? AND assignment_id=?", engagementId, assignmentId)) {
    if (!review.snapshot_body) continue;
    const snapshot = JSON.parse(review.snapshot_body) as { reportArtifactRef?: unknown; evidence?: Array<{ ref?: unknown }> };
    if (typeof snapshot.reportArtifactRef === "string") refs.add(snapshot.reportArtifactRef);
    for (const item of snapshot.evidence ?? []) if (typeof item?.ref === "string") refs.add(item.ref);
  }
  for (const run of runs) for (const artifact of await tx.sql.all<{ content_ref: string }>("SELECT content_ref FROM artifact_catalog WHERE engagement_id=? AND work_run_id=?", engagementId, run)) refs.add(artifact.content_ref);
  return refs;
}

const zeroArtifactTerminalPhases = new Set(["cancelled", "deadline_exceeded", "manual_review"]);

/** 零证据处置（反死锁）只对“零报告、零产物”的终态对象开放：cancelled / deadline_exceeded / manual_review 分派（或审核案件），以及同样没有任何可归属证据的动作。 */
async function zeroArtifactSubject(tx: EbTransaction, engagementId: string, subject: Subject, ownRefs: ReadonlySet<string>): Promise<boolean> {
  if (ownRefs.size > 0) return false;
  if (subject.kind === "action") return true;
  if (!zeroArtifactTerminalPhases.has(subject.originalStatus)) return false;
  const assignmentId = (await tx.sql.get<{ assignment_id: string }>("SELECT assignment_id FROM eb_assignments WHERE engagement_id=? AND assignment_id=?", engagementId, subject.subjectId))?.assignment_id
    ?? (await tx.sql.get<{ assignment_id: string }>("SELECT assignment_id FROM eb_review_cases WHERE engagement_id=? AND review_case_id=?", engagementId, subject.subjectId))?.assignment_id;
  if (!assignmentId) return false;
  return (await tx.sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM eb_reports WHERE engagement_id=? AND assignment_id=?", engagementId, assignmentId))!.count === 0;
}

const COVERAGE_UNDISPATCHED = "coverage_undispatched:";
const COVERAGE_INCOMPLETE = "coverage_incomplete:";
/** 封板拒绝文案：两类缺口的操作员补救不同，分开列出——从未派发需要派发或记录 not_applicable，已派发未处置需要处置该分派的残余。 */
export function describeCoverageGaps(gaps: readonly string[]): string {
  const undispatched = gaps.filter(gap => gap.startsWith(COVERAGE_UNDISPATCHED)).map(gap => gap.slice(COVERAGE_UNDISPATCHED.length));
  const incomplete = gaps.filter(gap => gap.startsWith(COVERAGE_INCOMPLETE)).map(gap => gap.slice(COVERAGE_INCOMPLETE.length));
  const parts = [
    ...(undispatched.length ? [`从未派发的覆盖单元：${undispatched.join(",")}（需 Planner 派发覆盖分派，或由操作员记录为 not_applicable）`] : []),
    ...(incomplete.length ? [`最新覆盖分派未获处置的覆盖单元：${incomplete.join(",")}（需操作员处置该分派的残余）`] : []),
  ];
  return `覆盖单元未闭合：${parts.join("；")}`;
}
/**
 * 未闭合覆盖单元（既非 tested 也非 not_applicable）：从未有分派引用 -> `coverage_undispatched:<cellId>`（补救：派发或记录 not_applicable）；
 * 最新覆盖分派没有有效残余处置 -> `coverage_incomplete:<cellId>`（补救：处置该分派的残余）。两个阻断码对应不同的操作员动作，不得合并。
 */
async function coverageClosureBlockers(tx: EbTransaction, engagementId: string, scopeRevision: string, planRevision: string, now: string): Promise<string[]> {
  const projection = await tx.sql.get<{ manifest_ref: string }>("SELECT manifest_ref FROM eb_coverage_projections WHERE engagement_id=? AND plan_revision=? AND scope_revision=?", engagementId, planRevision, scopeRevision);
  if (!projection) return [];
  let bindings: CoverageCellBinding[];
  try { bindings = (await queryCoverage(tx, engagementId, scopeRevision, planRevision)).bindings; } catch { return []; }
  const open = bindings.filter(cell => cell.status !== "tested" && cell.status !== "not_applicable");
  if (!open.length) return [];
  const disposed = new Set((await residualState(tx, engagementId, now)).filter(({ disposition }) => disposition !== null).map(({ subjectId }) => subjectId));
  // 最新覆盖分派：assignment_id（UUIDv7 时间序）最大的、任务清单引用该单元的分派
  const covering = await tx.sql.all<{ assignment_id: string; task_manifest: string }>("SELECT assignment_id,task_manifest FROM eb_assignments WHERE engagement_id=? ORDER BY assignment_id DESC", engagementId);
  const latestCovering = (cellId: string) => covering.find(assignment => {
    try { return ((JSON.parse(assignment.task_manifest) as { coverageCellRefs?: unknown[] }).coverageCellRefs ?? []).some(ref => ref === cellId); } catch { return false; }
  });
  const blockers: string[] = [];
  for (const cell of open) {
    const latest = latestCovering(cell.cellId);
    if (!latest) blockers.push(`${COVERAGE_UNDISPATCHED}${cell.cellId}`);
    else if (!disposed.has(latest.assignment_id)) blockers.push(`${COVERAGE_INCOMPLETE}${cell.cellId}`);
  }
  return blockers;
}

export async function recordResidualDisposition(tx: EbTransaction, principal: EbPrincipal, input: EbResidualDisposition): Promise<EbResidualQueryResult> {
  if (principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "残余处置只允许同项目操作员");
  if (input.expectedResidualWatermark === undefined && input.expectedRevision === undefined) throw new DomainError("validation_error", "残余处置必须提供 expectedResidualWatermark 或 expectedRevision");
  const prior = await priorRequest(tx, principal, "eb.residual.disposition", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbResidualQueryResult;
  const control = await requireControl(tx.sql, input.engagementId);
  if (input.expectedResidualWatermark === undefined && control.revision !== input.expectedRevision) throw new DomainError("stale_version", "残余处置控制修订已过期");
  const subjects = await residualSubjects(tx, input.engagementId);
  const subject = subjects.find(item => item.subjectId === input.subjectId && subjectRevisionMatches(item, input.subjectRevision));
  if (!subject || subject.kind !== input.kind) throw new DomainError("residual_incomplete", "残余对象不存在或修订不符");
  if (subject.kind === "action" && subject.originalStatus === "authorized") throw new DomainError("conflict", "已授权动作仍需真实结果，不能用风险接受替代");
  // 处置策略摘要必须是真实的：当前范围修订的 policyDigest（与 eb.scope.query projection.policyDigest 同源），伪造值视为越权
  const policyDigest = await currentScopePolicyDigest(tx, input.engagementId);
  if (policyDigest === null || input.approvedPolicyDigest !== policyDigest) throw new DomainError("authorization_error", "残余处置的策略摘要不是当前范围修订的真实 policyDigest");
  // 证据出处：只接受该对象自己的证据，禁止跨分派借用；零报告零产物的终态对象允许空证据（反死锁），但必须带非空限制说明
  const ownRefs = await subjectEvidenceRefs(tx, input.engagementId, subject);
  if (input.evidenceRefs.length === 0) {
    if (ownRefs.size > 0 || !await zeroArtifactSubject(tx, input.engagementId, subject, ownRefs)) throw new DomainError("authorization_error", "残余处置必须引用该对象自己的证据，不能省略也不能借用其他分派的证据");
  } else {
    for (const reference of input.evidenceRefs) if (!ownRefs.has(reference)) throw new DomainError("authorization_error", `残余处置证据不属于该对象：${reference}`);
  }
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
  const residualWatermark = await advanceResidualWatermark(tx, input.engagementId, now, input.expectedResidualWatermark);
  await tx.sql.run(
    "INSERT INTO eb_residual_dispositions(disposition_id,engagement_id,subject_id,subject_revision,operator_id,request_id,body) VALUES(?,?,?,?,?,?,?)",
    uuidv7(), input.engagementId, input.subjectId, input.subjectRevision, principal.id, input.requestId, JSON.stringify(input),
  );
  return rememberRequest(tx, principal, "eb.residual.disposition", input as unknown as JsonObject, { subjectId: input.subjectId, subjectRevision: input.subjectRevision, kind: input.kind, originalStatus: subject.originalStatus, dispositionStatus: "accepted_with_limitations", disposition: input, residualWatermark } as unknown as JsonObject) as unknown as EbResidualQueryResult;
}

function subjectRevisionMatches(subject: Subject, expected: string): boolean { return subject.subjectRevision === expected; }

export async function queryResidual(tx: EbTransaction, principal: EbPrincipal, input: EbResidualQueryRequest): Promise<EbResidualQueryResult> {
  if (principal.role !== "host" && principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "残余查询身份与项目不符");
  const subject = (await residualSubjects(tx, input.engagementId)).find(item => item.subjectId === input.subjectId);
  if (!subject) throw new DomainError("residual_incomplete", "残余对象不存在");
  const disposition = await effectiveResidual(tx, input.engagementId, subject, await tx.sql.now());
  const residualWatermark = await currentResidualWatermark(tx, input.engagementId);
  return { ...subject, dispositionStatus: disposition === null ? "not_disposed" : "accepted_with_limitations", disposition, residualWatermark };
}

function reportRevision(row: { execution_generation: number; source_manifest_digest: string; ir_body: string; status: string; artifact_ref: string | null; artifact_digest: string | null }, engagementId: string, reportRevisionNumber: number): EbFinalReportRevision {
  return {
    reportRevision: reportRevisionNumber,
    engagementId,
    executionGeneration: row.execution_generation,
    sourceManifestDigest: row.source_manifest_digest,
    status: row.status as EbFinalReportRevision["status"],
    artifactRef: row.artifact_ref,
    artifactDigest: row.artifact_digest,
  };
}

async function requireReportRow(tx: EbTransaction, engagementId: string, reportRevision: number) {
  const row = await tx.sql.get<{ engagement_id: string; report_revision: number; execution_generation: number; source_manifest_digest: string; ir_digest: string; ir_body: string; status: string; artifact_ref: string | null; artifact_digest: string | null; body: string }>(
    "SELECT * FROM eb_report_revisions WHERE engagement_id=? AND report_revision=?",
    engagementId, reportRevision,
  );
  if (!row) throw new DomainError("invalid_input", "报告修订不存在");
  return row;
}

async function advanceControl(tx: EbTransaction, engagementId: string, expectedRevision: number): Promise<void> {
  const changed = await tx.sql.run("UPDATE eb_engagement_control SET revision=revision+1 WHERE engagement_id=? AND revision=?", engagementId, expectedRevision);
  if (changed.changes !== 1) throw new DomainError("stale_version", "报告控制面并发冲突");
}

function byteDigest(value: Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

async function requireArtifact(tx: EbTransaction, engagementId: string, reportRevision: number, artifactRef: string, artifactDigest: string) {
  const row = await requireReportRow(tx, engagementId, reportRevision);
  if (row.artifact_ref !== artifactRef || row.artifact_digest !== artifactDigest) throw new DomainError("artifact_integrity_failed", "报告Artifact与修订绑定不符");
  const artifact = await tx.sql.get<{ body_base64: string; byte_length: number }>(
    "SELECT body_base64,byte_length FROM eb_report_artifacts WHERE artifact_digest=? AND engagement_id=? AND report_revision=?",
    artifactDigest, engagementId, reportRevision,
  );
  if (!artifact) throw new DomainError("artifact_integrity_failed", "报告Artifact不存在");
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(Buffer.from(artifact.body_base64, "base64")); }
  catch { throw new DomainError("artifact_integrity_failed", "报告Artifact字节不是有效Base64"); }
  if (bytes.length !== artifact.byte_length || byteDigest(bytes) !== artifactDigest) throw new DomainError("artifact_integrity_failed", "报告Artifact字节摘要不符");
  return bytes;
}

async function requireCurrentManifest(tx: EbTransaction, engagementId: string, generation: number): Promise<EbSourceManifest> {
  const finalization = await tx.sql.get<{ source_manifest_digest: string; scope_revision: string; task_manifest_revision: string }>(
    "SELECT source_manifest_digest,scope_revision,task_manifest_revision FROM eb_finalizations WHERE engagement_id=? AND execution_generation=?", engagementId, generation,
  );
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_source_manifests WHERE engagement_id=? AND execution_generation=? AND manifest_digest=?", engagementId, generation, finalization?.source_manifest_digest ?? "");
  if (!finalization || !row || !finalization.source_manifest_digest) throw new DomainError("source_snapshot_changed", "当前generation缺少封板来源");
  return JSON.parse(row.body) as EbSourceManifest;
}

function decodeFatalUtf8(value: string): Uint8Array {
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(Buffer.from(value, "base64")); } catch { throw new DomainError("invalid_input", "Markdown字节不是有效Base64"); }
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new DomainError("invalid_input", "Markdown必须是完整UTF-8字节"); }
  return bytes;
}

function requireUtc(value: string): void {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) throw new DomainError("invalid_input", "报告时间必须是规范UTC");
}

/** 无任何覆盖/来源/残余限制时的确定性范围边界兜底句。 */
export const FINAL_REPORT_SCOPE_BOUNDARY_SENTENCE = "本报告结论仅适用于冻结范围与任务清单，不构成对范围外资产、时间窗口或未授权操作的任何断言。";

/**
 * 正式报告限制说明的唯一派生规则（宿主 ir.ts 与权威 QA 共用）：
 * 未闭合覆盖单元保留稳定的 `coverage:<cellId>:<status>` 引用；非 lead 的排除/未解决来源写成干净的中文说明句（不输出裸 `source:` 键，
 * 也不吞掉被排除的观察候选）；已归并的 lead 候选（candidate + excluded + lead: 前缀，与 authoritativeQa / 宿主 isConsolidatedLeadEntry 同一判定）不进入限制，
 * 由 audit.consolidatedLeadRefs 追踪；未解决的 lead 仍以说明句进入限制；并入封板时冻结的残余限制；为空时给出范围边界兜底句。
 */
export function deriveFinalReportLimitations(input: {
  coverage: ReadonlyArray<{ cellId: string; status: string }>;
  sourceManifest: { entries: ReadonlyArray<{ kind: string; sourceId: string; inclusion: string; reason?: string }> };
  residualLimitations?: readonly string[];
}): string[] {
  const coverageLines = input.coverage
    .filter(cell => cell.status !== "tested" && cell.status !== "not_applicable")
    .map(cell => `coverage:${cell.cellId}:${cell.status}`);
  const reason = (entry: { reason?: string }) => typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim() : "未说明";
  const sourceLines = input.sourceManifest.entries
    .filter(entry => (entry.inclusion === "excluded" || entry.inclusion === "unresolved") && !(entry.kind === "candidate" && entry.inclusion === "excluded" && entry.sourceId.startsWith("lead:")))
    .map(entry => entry.inclusion === "excluded"
      ? `来源 ${entry.sourceId} 已排除（${reason(entry)}），其观察记录不构成本报告的结论。`
      : `来源 ${entry.sourceId} 未解决（${reason(entry)}），相关事实需人工复核后方可采信。`);
  const residualLines = (input.residualLimitations ?? []).map(line => line.trim()).filter(Boolean);
  const lines = [...new Set([...coverageLines, ...sourceLines, ...residualLines])].sort();
  return lines.length ? lines : [FINAL_REPORT_SCOPE_BOUNDARY_SENTENCE];
}

/**
 * 单源权威 Markdown 渲染（宿主 renderer.ts 直接包装本函数，不再各维护一份拷贝）：统一的可读格式——
 * 资产引用与覆盖行内联 URL 与测试项标签、发现与风险前置只读根因分组概览、无阻断项时为限制说明补充默认中文兜底，
 * 并单列已归并线索。排序比较器在相等时返回 0（旧实现对相等元素返回 1，可能交换等价元素）。
 */
export function renderAuthorityMarkdown(input: EbFinalReportIr): string {
  const canonical = (value: unknown): string => {
    if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key] ?? null)}`).join(",")}}`;
  };
  const text = (value: string) => value.replaceAll("\\", "\\\\").replaceAll("\n", " ").replaceAll("`", "\\`");
  const fenced = (value: unknown) => "```json\n" + canonical(value).replaceAll("```", "`\u200b``") + "\n```";
  const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  const findings = [...input.findings].sort((a, b) => compare(a.findingId, b.findingId));
  const coverage = [...input.coverage].sort((a, b) => compare(String(a.coverageCellRef), String(b.coverageCellRef)));
  const limitations = [...input.limitations].sort(compare);
  const remediation = [...input.remediation].sort((a, b) => compare(String(a.findingId), String(b.findingId)));
  const assetTargetById = new Map<string, string>();
  for (const cell of coverage) {
    const record = cell as unknown as { assetId?: unknown; assetTarget?: unknown };
    if (typeof record.assetId === "string" && typeof record.assetTarget === "string" && record.assetTarget) assetTargetById.set(record.assetId, record.assetTarget);
  }
  const formatAssetRef = (ref: string) => {
    const target = assetTargetById.get(ref);
    return target ? `${target} (${ref})` : ref;
  };
  const labelParts = (cell: EbFinalReportIr["coverage"][number]) => {
    const record = cell as unknown as { assetTarget?: unknown; testItemLabel?: unknown };
    return [typeof record.assetTarget === "string" && record.assetTarget ? record.assetTarget : null, typeof record.testItemLabel === "string" && record.testItemLabel ? record.testItemLabel : null]
      .filter((part): part is string => part !== null);
  };
  const formatCoverage = (cell: EbFinalReportIr["coverage"][number]) => {
    const parts = labelParts(cell);
    const label = parts.length ? `（${parts.map(text).join(" / ")}）` : "";
    return `- ${text(String(cell.coverageCellRef ?? ""))}${label}：${text(String(cell.status ?? ""))}；来源=${canonical(cell.sourceRefs ?? [])}`;
  };
  const rawGroups: readonly unknown[] = Array.isArray(input.audit.rootCauseGroups) ? input.audit.rootCauseGroups : [];
  const rootCauseGroupLines = rawGroups.length > 0
    ? [
        "### 根因分组概览（只读视图）",
        ...rawGroups
          .filter((group): group is Record<string, unknown> => group !== null && typeof group === "object" && !Array.isArray(group))
          .sort((left, right) => compare(String(left.groupKey ?? ""), String(right.groupKey ?? "")))
          .map(group => {
            const sorted = (value: unknown) => Array.isArray(value) ? value.map(String).sort(compare) : [];
            const endpoint = typeof group.endpointPath === "string" && group.endpointPath ? group.endpointPath : "无结构化端点";
            const param = typeof group.primaryParam === "string" && group.primaryParam ? group.primaryParam : "无主参数";
            return `- ${text(String(group.groupKey ?? ""))}：资产=${text(String(group.assetRef ?? ""))}；端点=${text(endpoint)}；参数=${text(param)}；类别=${text(String(group.category ?? ""))}；发现=${canonical(sorted(group.findingIds))}；严重性=${canonical(sorted(group.severities))}；审核=${canonical(sorted(group.reviewVerdictRefs))}`;
          }),
        "",
      ]
    : [];
  const consolidatedLeadRefs = Array.isArray(input.audit.consolidatedLeadRefs)
    ? [...new Set(input.audit.consolidatedLeadRefs.filter((ref): ref is string => typeof ref === "string"))].sort(compare)
    : [];
  const limitationLines = limitations.length
    ? limitations.map(value => `- ${text(value)}`)
    : ["- 本次授权范围内未记录额外阻断或未覆盖限制事项。"];
  if (consolidatedLeadRefs.length > 0) limitationLines.push(`- 已归并线索（仅审计追踪）：${canonical(consolidatedLeadRefs)}`);
  return [
    "# 授权渗透测试正式报告", "", "## 摘要",
    `- 资产数量：${input.summary.assets}`, `- 测试项目：${input.summary.testItems}`, `- 发现数量：${input.summary.findings}`, `- 阻断事项：${input.summary.blockers}`,
    "", "## 范围与授权记录", fenced(input.scopeAndAuthorization), "", "## 测试方法与覆盖", fenced(input.methodology), "",
    ...coverage.map(formatCoverage), "",
    "## 发现与风险", ...rootCauseGroupLines, ...findings.flatMap(finding => [
      `### ${text(finding.findingId)} ${text(finding.title)}`, `- 严重性：${finding.severity}`, `- 置信度：${finding.confidence}`,
      `- 资产：${canonical(finding.assetRefs.map(formatAssetRef))}`, `- 影响：${text(finding.impact)}`, `- 复现：${text(finding.reproduction)}`,
      `- 证据：${canonical(finding.evidenceRefs)}`, `- 审核：${canonical(finding.reviewVerdictRefs)}`, `- 状态：${finding.status}`,
    ]), "", "## 修复建议", ...remediation.map(item => `- ${text(String(item.findingId ?? ""))}：${text(String(item.priority ?? ""))}；${text(String(item.action ?? ""))}`),
    "", "## 限制说明", ...limitationLines, "", "## 审核与来源追踪",
    `- 来源清单摘要：${input.sourceManifestDigest}`, `- 报告修订：${input.finalReportRevision}`, fenced(input.audit),
  ].join("\n") + "\n";
}

/**
 * 从本项目已执行动作的 tool_binding 回执按精确路径提取 HTTP 证据元数据（不跑递归 UUID 正则）：
 * 端点 = receipt.result.finalUrl ?? permit.scopeInput.target ?? target；键 = receipt.result.body.artifactRef。
 * 同一证据引用出现多次时取字典序最小的端点，保证确定性。
 */
export async function extractHttpEvidenceMetadata(tx: EbTransaction, engagementId: string): Promise<Record<string, import("@taric/schemas").EbHttpEvidenceMetadata>> {
  const rows = await tx.sql.all<{ body: string }>("SELECT a.body FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? AND a.status='executed' ORDER BY a.action_id", engagementId);
  const metadata: Record<string, import("@taric/schemas").EbHttpEvidenceMetadata> = {};
  const sorted = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  for (const row of rows) {
    let parsed: JsonObject;
    try { parsed = JSON.parse(row.body) as JsonObject; } catch { continue; }
    const binding = parsed.tool_binding;
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) continue;
    const receipt = (binding as JsonObject).receipt, permit = (binding as JsonObject).permit;
    const result = receipt && typeof receipt === "object" && !Array.isArray(receipt) ? (receipt as JsonObject).result : undefined;
    const resultRecord = result && typeof result === "object" && !Array.isArray(result) ? result as JsonObject : undefined;
    const body = resultRecord?.body;
    const artifactRef = body && typeof body === "object" && !Array.isArray(body) ? (body as JsonObject).artifactRef : undefined;
    if (typeof artifactRef !== "string" || !artifactRef) continue;
    const permitScope = permit && typeof permit === "object" && !Array.isArray(permit) ? (permit as JsonObject).scopeInput : undefined;
    const endpoint = typeof resultRecord?.finalUrl === "string" && resultRecord.finalUrl
      ? resultRecord.finalUrl
      : permitScope && typeof permitScope === "object" && !Array.isArray(permitScope) && typeof (permitScope as JsonObject).target === "string" && (permitScope as JsonObject).target
        ? (permitScope as JsonObject).target as string
        : typeof parsed.target === "string" ? parsed.target : "";
    if (!endpoint) continue;
    let primaryParam: string | null = null;
    try {
      const names = [...new URL(endpoint).searchParams.keys()].sort(sorted);
      primaryParam = names[0] ?? null;
    } catch { primaryParam = null; }
    const candidate = { endpointPath: endpoint, primaryParam };
    const existing = metadata[artifactRef];
    if (!existing || sorted(candidate.endpointPath, existing.endpointPath) < 0) metadata[artifactRef] = candidate;
  }
  return metadata;
}

async function authoritativeQa(tx: EbTransaction, engagementId: string, ir: EbFinalReportIr, manifest: EbSourceManifest): Promise<EbQaIssue[]> {
  const issues: EbQaIssue[] = [];
  const issue = (code: string, message: string, sourceRefs: string[]) => issues.push({ code, message, sourceRefs });
  const finalization = (await tx.sql.get<{ scope_revision: string; task_manifest_revision: string }>("SELECT scope_revision,task_manifest_revision FROM eb_finalizations WHERE engagement_id=? AND execution_generation=?", engagementId, manifest.executionGeneration))!;
  if (ir.scopeAndAuthorization.scopeRevision !== manifest.scopeRevision || ir.scopeAndAuthorization.scopeRevision !== finalization.scope_revision) issue("scope_revision_mismatch", "范围章节未绑定冻结范围", ["scopeAndAuthorization"]);
  if (ir.methodology.taskManifestRevision !== manifest.taskManifestRevision || ir.methodology.taskManifestRevision !== finalization.task_manifest_revision) issue("methodology_revision_mismatch", "方法章节未绑定冻结计划", ["methodology"]);
  const coverage = await queryCoverage(tx, engagementId, finalization.scope_revision, finalization.task_manifest_revision);
  const expectedCoverage = coverage.bindings.map(cell => ({ coverageCellRef: cell.cellId, status: cell.status })).sort((a, b) => a.coverageCellRef < b.coverageCellRef ? -1 : 1);
  const actualCoverage = ir.coverage.map(cell => ({ coverageCellRef: String(cell.coverageCellRef ?? ""), status: String(cell.status ?? "") })).sort((a, b) => a.coverageCellRef < b.coverageCellRef ? -1 : 1);
  if (JSON.stringify(expectedCoverage) !== JSON.stringify(actualCoverage)) issue("coverage_mismatch", "报告覆盖与产品Coverage manifest不一致", expectedCoverage.map(cell => cell.coverageCellRef));
  const assets = new Set(coverage.bindings.map(cell => cell.assetId)), testItems = new Set(coverage.bindings.map(cell => cell.testItemId));
  const blockers = coverage.bindings.filter(cell => cell.status === "blocked").length;
  if (ir.summary.assets !== assets.size || ir.summary.testItems !== testItems.size || ir.summary.findings !== ir.findings.length || ir.summary.blockers !== blockers) issue("summary_mismatch", "报告摘要必须由权威覆盖事实派生", ["summary"]);
  const isConsolidatedLeadEntry = (entry: EbSourceEntry) => entry.kind === "candidate" && entry.inclusion === "excluded" && entry.sourceId.startsWith("lead:");
  // 与宿主 ir.ts 共用同一纯函数：限制说明由冻结覆盖、冻结来源清单与封板时冻结的残余限制派生（不再混入裸 source: 键）。
  const limitations = deriveFinalReportLimitations({ coverage: coverage.bindings, sourceManifest: manifest, residualLimitations: manifest.residualLimitations ?? [] });
  if (JSON.stringify(ir.limitations) !== JSON.stringify(limitations)) issue("limitation_mismatch", "限制说明必须由权威覆盖、冻结来源与冻结残余限制派生", ["limitations"]);
  const expectedConsolidatedLeads = [...new Set(manifest.entries.filter(isConsolidatedLeadEntry).map(entry => entry.sourceId))].sort();
  const actualConsolidatedLeads = ir.audit.consolidatedLeadRefs;
  if (actualConsolidatedLeads !== undefined) {
    if (!Array.isArray(actualConsolidatedLeads) || JSON.stringify(actualConsolidatedLeads) !== JSON.stringify(expectedConsolidatedLeads)) {
      issue("consolidated_leads_mismatch", "已归并线索引用必须由冻结来源清单派生", ["audit.consolidatedLeadRefs"]);
    }
  } else if (expectedConsolidatedLeads.length > 0) {
    issue("consolidated_leads_mismatch", "已归并线索引用必须从限制说明分离并记录于 audit.consolidatedLeadRefs", ["audit.consolidatedLeadRefs"]);
  }

  const represented = new Map<string, { fullyVerified: boolean; reviewRefs: string[]; admittedEvidence: Set<string> }>();
  let originalReviewer: string | null = null;
  const auditRepresented = Array.isArray(ir.audit.representedReportRefs) ? ir.audit.representedReportRefs.filter(value => typeof value === "string") : [];
  for (const reportRef of auditRepresented) {
    const row = await tx.sql.get<{ report_revision: number; submission_kind: string; payload_hash: string; assignment_id: string; phase: string; task_manifest: string; review_case_id: string | null; snapshot_hash: string | null; snapshot_revision: number | null; snapshot_body: string | null; run_id: string; attempt_id: string; session_id: string }>(
      "SELECT r.report_revision,r.submission_kind,r.payload_hash,r.assignment_id,r.run_id,r.attempt_id,r.session_id,a.phase,a.task_manifest,c.review_case_id,c.snapshot_hash,c.snapshot_revision,c.snapshot_body FROM eb_reports r JOIN eb_assignments a ON a.assignment_id=r.assignment_id LEFT JOIN eb_review_cases c ON c.report_id=r.report_id AND c.report_revision=r.report_revision WHERE r.engagement_id=? AND r.report_id||'@'||r.report_revision=?",
      engagementId, reportRef,
    );
    const reportSource = manifest.entries.find(entry => entry.kind === "report" && entry.sourceId === reportRef && entry.inclusion === "included");
    if (!row || row.submission_kind !== "final" || !reportSource || reportSource.contentDigest !== row.payload_hash || reportSource.revision !== String(row.report_revision)) {
      issue("represented_report_mismatch", "IR represented报告集合未绑定权威final修订", [reportRef]);
      represented.set(reportRef, { fullyVerified: false, reviewRefs: [], admittedEvidence: new Set() });
      continue;
    }
    const reviewSource = manifest.entries.find(entry => entry.kind === "review" && entry.sourceId === row.review_case_id && entry.inclusion === "included");
    if (!reviewSource || reviewSource.contentDigest !== row.snapshot_hash || reviewSource.revision !== String(row.snapshot_revision)) issue("finding_review_source_mismatch", "审核来源修订或摘要与冻结manifest不符", [row.review_case_id ?? reportRef]);
    const snapshot = row.snapshot_body ? JSON.parse(row.snapshot_body) as {
      reviewCaseId?: string; solverFence?: { runId: string; attemptId: string };
      historyWatermark?: { sessionId: string; throughSequence: number };
      criteria?: Array<{ itemId: string }>; checklistResults?: Array<{ itemId: string; evidenceRefs: string[] }>;
      evidence?: Array<{ ref: string; declaredHash: string | null; hash: string }>;
    } : null;
    if (!snapshot || snapshot.solverFence?.runId !== row.run_id || snapshot.solverFence?.attemptId !== row.attempt_id || snapshot.historyWatermark?.sessionId !== row.session_id) issue("report_binding_mismatch", "represented报告运行或水位绑定不一致", [reportRef]);

    const reviewers = row.review_case_id ? await tx.sql.all<{ execution_id: string; shard_id: string; assignment_id: string; reviewer_principal: string; status: string; item_ids: string; result_body: string | null; result_digest: string | null }>(
      "SELECT execution_id,shard_id,assignment_id,reviewer_principal,status,item_ids,result_body,result_digest FROM eb_reviewer_executions WHERE engagement_id=? AND review_case_id=?", engagementId, row.review_case_id,
    ) : [];
    const completed = reviewers.filter(item => item.status === "completed" && item.result_body && item.result_digest);
    const expectedItems = snapshot?.criteria?.map(item => item.itemId) ?? [];
    const verdictByItem = new Map<string, string>();
    for (const shard of completed) {
      if (shard.assignment_id !== row.assignment_id) issue("review_binding_mismatch", "Reviewer执行不属于represented报告分派", [shard.execution_id]);
      const result = JSON.parse(shard.result_body!) as { reviewerPrincipal?: string; attemptId?: string; items?: Array<{ itemId: string; verdict: string }> };
      if (result.reviewerPrincipal !== shard.reviewer_principal || result.attemptId !== row.attempt_id) issue("review_binding_mismatch", "Reviewer结果身份或Solver尝试不一致", [shard.execution_id]);
      for (const item of result.items ?? []) if (verdictByItem.has(item.itemId)) issue("review_shard_overlap", "Reviewer分片覆盖重复", [item.itemId]);
      else verdictByItem.set(item.itemId, item.verdict);
    }
    originalReviewer ??= completed[0]?.reviewer_principal ?? reviewers[0]?.reviewer_principal ?? null;
    if (completed.length === 0 || completed.some(item => item.reviewer_principal !== originalReviewer)) issue("finding_review_identity_inconsistent", "represented报告Reviewer身份不一致", [row.review_case_id ?? reportRef]);
    const allCriteriaVerified = expectedItems.length > 0 && expectedItems.every(itemId => verdictByItem.get(itemId) === "verified") && verdictByItem.size === expectedItems.length;
    const allCriteriaTerminalBlocked = row.phase === "verified_blocked"
      && expectedItems.length > 0
      && verdictByItem.size === expectedItems.length
      && expectedItems.every(itemId => verdictByItem.get(itemId) === "verified" || verdictByItem.get(itemId) === "blocked")
      && expectedItems.some(itemId => verdictByItem.get(itemId) === "blocked");

    const admittedEvidence = new Set<string>();
    if (!allCriteriaTerminalBlocked) {
      for (const criterion of snapshot?.criteria ?? []) {
        const checklist = snapshot?.checklistResults?.find(item => item.itemId === criterion.itemId);
        if (!checklist || checklist.evidenceRefs.length === 0) {
          issue("represented_evidence_incomplete", "represented报告验收项缺少准入证据映射", [`${reportRef}:${criterion.itemId}`]);
          continue;
        }
        for (const ref of checklist.evidenceRefs) {
          const evidence = snapshot?.evidence?.find(item => item.ref === ref);
          const catalog = evidence ? await tx.sql.get<{ version: number; body: string }>("SELECT version,body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", engagementId, ref) : undefined;
          const body = catalog ? JSON.parse(catalog.body) as { content_status?: string; integrity_status?: string; content_hash?: string; work_run_id?: string; attempt_id?: string } : undefined;
          const evidenceSource = manifest.entries.find(entry => entry.kind === "evidence" && entry.sourceId === ref && entry.inclusion === "included");
          const privateRunOk = !body?.work_run_id || body.work_run_id === row.run_id && body.attempt_id === row.attempt_id;
          const admitted = Boolean(evidence && evidence.declaredHash !== null && evidence.hash === evidence.declaredHash && body?.content_status === "available" && body?.integrity_status === "verified" && body.content_hash === evidence.hash && privateRunOk && evidenceSource && evidenceSource.contentDigest === evidence.hash && evidenceSource.revision === String(catalog?.version));
          if (!admitted) issue("represented_evidence_not_admitted", "represented报告证据未完整准入", [`${reportRef}:${ref}`]);
          else admittedEvidence.add(ref);
        }
      }
    }
    const fullyVerified = allCriteriaVerified && expectedItems.length > 0 && (snapshot?.criteria ?? []).every(criterion => {
      const checklist = snapshot?.checklistResults?.find(item => item.itemId === criterion.itemId);
      return Boolean(checklist?.evidenceRefs.length) && checklist!.evidenceRefs.every(ref => admittedEvidence.has(ref));
    });
    if (!fullyVerified && !allCriteriaTerminalBlocked) issue("represented_report_not_fully_verified", "represented报告必须全部criteria verified且证据完整准入", [reportRef]);
    represented.set(reportRef, { fullyVerified, reviewRefs: completed.map(item => `${row.review_case_id}@${item.result_digest}`), admittedEvidence });
  }

  const findingIds = new Set<string>(), remediationIds: string[] = [];
  for (const finding of ir.findings) {
    if (findingIds.has(finding.findingId)) issue("finding_duplicate", "Finding标识重复", [finding.findingId]);
    findingIds.add(finding.findingId);
    if (finding.status !== "verified") issue("finding_not_verified", "正式Finding必须为verified", [finding.findingId]);
    if (finding.confidence === "unknown") issue("finding_confidence_unknown", "Finding置信度不能为unknown", [finding.findingId]);
    if (finding.assetRefs.length === 0) issue("finding_asset_missing", "Finding缺少资产绑定", [finding.findingId]);
    const reportManifests = new Map<string, { species?: unknown; assetScope?: unknown; coverageCellRefs?: unknown } | null>();
    for (const reportRef of finding.reportRefs) {
      const row = await tx.sql.get<{ assignment_id: string; task_manifest: string }>("SELECT a.assignment_id,a.task_manifest FROM eb_reports r JOIN eb_assignments a ON a.assignment_id=r.assignment_id WHERE r.engagement_id=? AND r.report_id||'@'||r.report_revision=?", engagementId, reportRef);
      reportManifests.set(reportRef, row ? JSON.parse(row.task_manifest) as { species?: unknown; assetScope?: unknown; coverageCellRefs?: unknown } : null);
    }
    const isAdaptiveFinding = finding.coverageCellRefs.length === 0
      && finding.reportRefs.length > 0
      && finding.reportRefs.every(reportRef => reportManifests.get(reportRef)?.species === "adaptive");
    if (isAdaptiveFinding) {
      const scopes = finding.reportRefs.map(reportRef => {
        const raw = reportManifests.get(reportRef)?.assetScope;
        return Array.isArray(raw) ? raw.filter((value): value is string => typeof value === "string" && value.length > 0) : [];
      });
      if (
        finding.assetRefs.length === 0
        || new Set(finding.assetRefs).size !== finding.assetRefs.length
        || scopes.some(scope => scope.length === 0 || !finding.assetRefs.every(asset => scope.includes(asset)))
      ) {
        issue("finding_asset_mismatch", "adaptive Finding资产必须唯一且属于绑定adaptive分派的冻结assetScope", [finding.findingId]);
      }
    } else {
      const findingCells = finding.coverageCellRefs.map(ref => coverage.bindings.find(cell => cell.cellId === ref));
      if (findingCells.length === 0 || findingCells.some(cell => !cell) || new Set(finding.coverageCellRefs).size !== finding.coverageCellRefs.length) issue("finding_coverage_mismatch", "Finding覆盖必须为权威覆盖内非空唯一集合", [finding.findingId]);
      const expectedAssets = [...new Set(findingCells.flatMap(cell => cell ? [cell.assetId] : []))].sort();
      if (new Set(finding.assetRefs).size !== finding.assetRefs.length || JSON.stringify([...finding.assetRefs].sort()) !== JSON.stringify(expectedAssets)) issue("finding_asset_mismatch", "Finding资产必须精确对应其权威覆盖", [finding.findingId]);
    }
    if (!finding.title || !finding.impact || !finding.reproduction || !finding.remediation) issue("finding_field_missing", "Finding事实字段缺失", [finding.findingId]);
    const evidenceSet = new Set(finding.evidenceRefs);
    if (evidenceSet.size !== finding.evidenceRefs.length) issue("finding_evidence_duplicate", "Finding证据引用重复", [finding.findingId]);
    const reviewSet = new Set(finding.reviewVerdictRefs);
    if (reviewSet.size !== finding.reviewVerdictRefs.length) issue("finding_review_duplicate", "Finding审核引用重复", [finding.findingId]);
    if (finding.reportRefs.length === 0) issue("finding_report_missing", "Finding缺少报告来源绑定", [finding.findingId]);
    for (const reportRef of finding.reportRefs) {
      const facts = represented.get(reportRef);
      if (!facts) issue("finding_report_not_represented", "Finding报告未列入IR represented集合", [reportRef]);
      if (facts && !facts.fullyVerified) issue("finding_report_not_fully_verified", "Finding报告未全部verified", [reportRef]);
      if (facts && JSON.stringify([...reviewSet].sort()) !== JSON.stringify(facts.reviewRefs.sort())) issue("finding_review_mismatch", "reviewVerdictRefs必须是review_case_id加结果摘要", [finding.findingId]);
      if (facts && (finding.evidenceRefs.length === 0 || !finding.evidenceRefs.every(ref => facts.admittedEvidence.has(ref)))) issue("finding_evidence_not_admitted", "Finding证据未通过represented报告verified checklist准入", [finding.findingId]);
      if (!isAdaptiveFinding) {
        const manifestObj = reportManifests.get(reportRef);
        const cells = manifestObj && Array.isArray(manifestObj.coverageCellRefs) ? manifestObj.coverageCellRefs as string[] : [];
        if (!finding.coverageCellRefs.every(cell => cells.includes(cell)) || new Set(finding.coverageCellRefs).size !== finding.coverageCellRefs.length) issue("finding_coverage_mismatch", "Finding覆盖不属于报告分派", [finding.findingId]);
      }
    }
  }
  for (const remediation of ir.remediation) {
    const id = String(remediation.findingId ?? "");
    remediationIds.push(id);
    if (!id || !remediation.action) issue("remediation_invalid", "修复建议缺失", [id]);
  }
  const remediationSet = new Set(remediationIds);
  if (remediationIds.length !== remediationSet.size || remediationSet.size !== ir.findings.length || !remediationIds.every(id => findingIds.has(id))) issue("remediation_mismatch", "修复建议必须与Finding一一对应", remediationIds);
  if (represented.size > 0 && String(ir.audit.reviewedBy ?? "") !== originalReviewer) issue("reviewer_identity_mismatch", "IR审核身份与权威Reviewer事实不符", [String(ir.audit.reviewedBy ?? "")]);
  const manifestReports = manifest.entries.filter(entry => entry.kind === "report" && entry.inclusion === "included").map(entry => entry.sourceId);
  if (!manifestReports.every(reportRef => represented.has(reportRef))) issue("report_omitted", "权威final报告被报告IR遗漏", manifestReports.filter(reportRef => !represented.has(reportRef)));
  return issues.sort((a, b) => `${a.code}:${a.sourceRefs.join("\n")}` < `${b.code}:${b.sourceRefs.join("\n")}` ? -1 : 1);
}

async function requireIndependentQa(tx: EbTransaction, engagementId: string, ir: EbFinalReportIr, input: EbReportQaCommitRequest, config?: EzBuddyConfiguration): Promise<void> {
  const qaPrincipalId = input.qaPrincipalId, approvalId = input.reviewerApprovalId;
  const original = String(ir.audit.reviewedBy ?? "");
  if (!config?.approvedQaReviewerIds?.includes(qaPrincipalId)) throw new DomainError("qa_not_independent", "QA主体没有可信部署审核身份批准");
  if (!qaPrincipalId || !approvalId || qaPrincipalId === original) throw new DomainError("qa_not_independent", "QA主体必须独立于原Reviewer");
  const binding = await tx.sql.get<{ authorization_ref: string }>("SELECT authorization_ref FROM eb_processing_bindings WHERE job_id=?", input.execution.jobId);
  const row = await tx.sql.get<{ approved_by: string; body: string }>("SELECT approved_by,body FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", engagementId, approvalId);
  const authorization = row ? JSON.parse(row.body) as { roles?: string[]; subjectPrincipal?: string; expiresAt?: string } : undefined;
  const frozen = input.execution.input as { request?: { qaPrincipalId?: string } };
  if (binding?.authorization_ref !== approvalId || authorization?.subjectPrincipal !== qaPrincipalId || frozen.request?.qaPrincipalId !== qaPrincipalId) throw new DomainError("qa_not_independent", "QA授权、冻结Job与请求主体不一致");
  if (!authorization?.roles?.includes("qa") || !authorization.expiresAt || Date.parse(authorization.expiresAt) <= Date.parse(await tx.sql.now())) throw new DomainError("qa_not_independent", "QA主体未绑定有效qa行政授权");
  if (!row?.approved_by || row.approved_by === qaPrincipalId) throw new DomainError("qa_not_independent", "QA批准人与主体未分离");
}

function requireFrozenReportJob<T extends { execution: EbJobExecution; requestId: string; engagementId: string }>(input: T, version: string): void {
  const frozen = input.execution.input as { version?: string; request?: JsonObject };
  const { execution: _execution, ...request } = input;
  if (frozen?.version !== version || !frozen.request || digest(frozen.request) !== digest(request as unknown as JsonObject)) throw new DomainError("conflict", "报告提交与冻结Job输入不符");
}


async function requireWritableReportPhase(tx: EbTransaction, engagementId: string, generation: number): Promise<void> {
  const row = await tx.sql.get<{ phase: string }>("SELECT phase FROM eb_finalizations WHERE engagement_id=? AND execution_generation=?", engagementId, generation);
  if (!row || !["source_set_frozen", "aggregating", "draft_ready", "qa_failed"].includes(row.phase)) throw new DomainError("stale_version", `当前最终化phase不允许创建报告修订：${row?.phase ?? "missing"}`);
}

export async function commitReportWriter(tx: EbTransaction, principal: EbPrincipal, input: EbReportWriterCommitRequest): Promise<EbFinalReportRevision> {
  requireHost(principal, input.engagementId);
  const prior = await priorRequest(tx, principal, "eb.report.writer.commit", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbFinalReportRevision;
  requireFrozenReportJob(input, "eb.report.writer-job/3");
  const control = await requireControl(tx.sql, input.engagementId, principal.id);
  if (control.revision !== input.expectedRevision) throw new DomainError("stale_version", "报告Writer控制修订已过期");
  const manifest = await requireCurrentManifest(tx, input.engagementId, control.execution_generation);
  await requireWritableReportPhase(tx, input.engagementId, control.execution_generation);
  if (input.ir.sourceManifestDigest !== manifest.digest || input.ir.engagementId !== input.engagementId) throw new DomainError("source_snapshot_changed", "报告IR未绑定当前冻结来源");
  const nextRevision = Number((await tx.sql.get<{ value: number }>("SELECT COALESCE(MAX(report_revision),0) AS value FROM eb_report_revisions WHERE engagement_id=?", input.engagementId))!.value) + 1;
  if (input.ir.finalReportRevision !== nextRevision) throw new DomainError("stale_version", "报告修订必须连续递增");
  const bytes = decodeFatalUtf8(input.markdownBase64);
  const rendered = renderAuthorityMarkdown(input.ir);
  const markdownDigest = byteDigest(bytes);
  const irDigest = digest(input.ir as unknown as JsonObject);
  if (input.markdownDigest !== markdownDigest || input.renderDigest !== irDigest || rendered !== Buffer.from(bytes).toString("utf8")) throw new DomainError("artifact_integrity_failed", "Markdown不是当前IR的确定性渲染结果");
  requireUtc(input.createdAt);
  if (Date.parse(input.createdAt) > Date.parse(await tx.sql.now()) + 300_000) throw new DomainError("invalid_input", "Writer时间不能超前Authority时钟");
  const output: EbFinalReportRevision = { reportRevision: nextRevision, engagementId: input.engagementId, executionGeneration: control.execution_generation, sourceManifestDigest: manifest.digest, status: "qa_running", artifactRef: `urn:eb-report-artifact:${markdownDigest}`, artifactDigest: markdownDigest };
  const changed = await tx.sql.run(
    "INSERT INTO eb_report_revisions(engagement_id,report_revision,execution_generation,source_manifest_digest,ir_digest,ir_body,status,artifact_ref,artifact_digest,body) VALUES(?,?,?,?,?,?,?,?,?,?)",
    input.engagementId, nextRevision, output.executionGeneration, manifest.digest, irDigest, JSON.stringify(input.ir), output.status, output.artifactRef, markdownDigest, JSON.stringify(output),
  );
  // 主键 (engagement_id, report_revision) 使并发重复插入直接抛唯一约束；AFTER INSERT 租户回填触发器会计入额外 1 行变更，故只断言本行已写入。
  if (changed.changes < 1) throw new DomainError("stale_version", "报告修订并发冲突");
  await tx.sql.run("INSERT INTO eb_report_artifacts(artifact_digest,engagement_id,report_revision,body_base64,byte_length,created_at) VALUES(?,?,?,?,?,?)", markdownDigest, input.engagementId, nextRevision, input.markdownBase64, bytes.length, input.createdAt);
  await commitJobResult(tx, principal, input.execution, { version: "eb.report.writer-result/2", reportRevision: nextRevision, irDigest, renderDigest: irDigest, artifactDigest: markdownDigest });
  await updateFinalizationPhaseBody(tx, input.engagementId, control.execution_generation, "draft_ready", { selectedReportRevision: nextRevision }, nextRevision);
  await advanceControl(tx, input.engagementId, input.expectedRevision);
  return rememberRequest(tx, principal, "eb.report.writer.commit", input as unknown as JsonObject, output as unknown as JsonObject) as unknown as EbFinalReportRevision;
}

export async function commitReportQa(tx: EbTransaction, principal: EbPrincipal, input: EbReportQaCommitRequest, config?: EzBuddyConfiguration): Promise<EbReportQaRecord> {
  requireHost(principal, input.engagementId);
  const prior = await priorRequest(tx, principal, "eb.report.qa.commit", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbReportQaRecord;
  requireFrozenReportJob(input, "eb.report.qa-job/3");
  const control = await requireControl(tx.sql, input.engagementId, principal.id);
  if (control.revision !== input.expectedRevision || control.execution_generation !== input.executionGeneration) throw new DomainError("stale_version", "报告QA控制修订或代际已过期");
  const row = await requireReportRow(tx, input.engagementId, input.finalReportRevision);
  if (row.execution_generation !== input.executionGeneration || row.source_manifest_digest !== input.sourceManifestDigest || row.status !== "qa_running") throw new DomainError("stale_version", "QA必须绑定当前qa_running修订且失败后不能同修订重试");
  if (await tx.sql.get("SELECT 1 FROM eb_report_qa_records WHERE engagement_id=? AND report_revision=?", input.engagementId, input.finalReportRevision)) throw new DomainError("stale_version", "报告修订已有QA结果，修复必须创建新修订");
  await requireArtifact(tx, input.engagementId, input.finalReportRevision, input.artifactRef, input.artifactDigest);
  const ir = JSON.parse(row.ir_body) as EbFinalReportIr;
  const issues = await authoritativeQa(tx, input.engagementId, ir, JSON.parse((await tx.sql.get<{body:string}>("SELECT body FROM eb_source_manifests WHERE engagement_id=? AND execution_generation=? AND manifest_digest=?", input.engagementId, input.executionGeneration, row.source_manifest_digest))!.body) as EbSourceManifest);
  await requireIndependentQa(tx, input.engagementId, ir, input, config);
  const status = issues.length === 0 ? "qa_passed" : "qa_failed";
  const checkedAt = await tx.sql.now();
  requireUtc(checkedAt);
  const output: EbReportQaRecord = { ...input, issues, status, checkedAt };
  await tx.sql.run(
    "INSERT INTO eb_report_qa_records(engagement_id,request_id,report_revision,execution_generation,source_manifest_digest,artifact_ref,artifact_digest,qa_principal_id,reviewer_approval_id,passed,issues,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    input.engagementId, input.requestId, input.finalReportRevision, input.executionGeneration, input.sourceManifestDigest, input.artifactRef, input.artifactDigest, input.qaPrincipalId, input.reviewerApprovalId, status === "qa_passed" ? 1 : 0, JSON.stringify(issues), JSON.stringify(output),
  );
  const body = JSON.stringify({ ...reportRevision(row, input.engagementId, input.finalReportRevision), status, artifactRef: input.artifactRef, artifactDigest: input.artifactDigest });
  await tx.sql.run("UPDATE eb_report_revisions SET status=?,body=? WHERE engagement_id=? AND report_revision=?", status, body, input.engagementId, input.finalReportRevision);
  await commitJobResult(tx, principal, input.execution, { version: "eb.report.qa-result/2", status, issues, checkedManifestDigest: input.sourceManifestDigest });
  await updateFinalizationPhaseBody(tx, input.engagementId, input.executionGeneration, status);
  await advanceControl(tx, input.engagementId, input.expectedRevision);
  return rememberRequest(tx, principal, "eb.report.qa.commit", input as unknown as JsonObject, output as unknown as JsonObject) as unknown as EbReportQaRecord;
}


export async function publishReport(tx: EbTransaction, principal: EbPrincipal, input: EbReportPublishRequest): Promise<EbPublicationRecord> {
  if (principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "正式报告只允许同项目操作者发布");
  const prior = await priorRequest(tx, principal, "eb.report.publish", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbPublicationRecord;
  requireUtc(input.publishedAt);
  if (Date.parse(input.publishedAt) > Date.parse(await tx.sql.now()) + 300_000) throw new DomainError("invalid_input", "发布时间不能超前Authority时钟");
  const control = await requireControl(tx.sql, input.engagementId);
  if (control.revision !== input.expectedRevision || control.execution_generation !== input.executionGeneration) throw new DomainError("stale_version", "发布控制修订或执行代际已过期");
  const row = await requireReportRow(tx, input.engagementId, input.finalReportRevision);
  if (row.execution_generation !== input.executionGeneration || row.status !== "qa_passed" || row.artifact_ref !== input.artifactRef || row.artifact_digest !== input.artifactDigest) throw new DomainError("qa_required", "发布必须绑定已通过QA的当前Artifact");
  const selected = await tx.sql.get<{ selected_report_revision: number | null }>("SELECT selected_report_revision FROM eb_finalizations WHERE engagement_id=? AND execution_generation=?", input.engagementId, input.executionGeneration);
  if (selected?.selected_report_revision !== input.finalReportRevision) throw new DomainError("stale_version", "只能发布当前selected报告修订");
  await requireArtifact(tx, input.engagementId, input.finalReportRevision, input.artifactRef, input.artifactDigest);
  const output: EbPublicationRecord = { ...input, publishedBy: principal.id };
  await tx.sql.run(
    "INSERT INTO eb_report_publications(publication_id,engagement_id,report_revision,execution_generation,artifact_ref,artifact_digest,published_by,published_at,body) VALUES(?,?,?,?,?,?,?,?,?)",
    input.publicationId, input.engagementId, input.finalReportRevision, input.executionGeneration, input.artifactRef, input.artifactDigest, principal.id, input.publishedAt, JSON.stringify(output),
  );
  const body = JSON.stringify({ ...reportRevision(row, input.engagementId, input.finalReportRevision), status: "published" });
  await tx.sql.run("UPDATE eb_report_revisions SET status='published',body=? WHERE engagement_id=? AND report_revision=?", body, input.engagementId, input.finalReportRevision);
  await updateFinalizationPhaseBody(tx, input.engagementId, input.executionGeneration, "published");
  await advanceControl(tx, input.engagementId, input.expectedRevision);
  return rememberRequest(tx, principal, "eb.report.publish", input as unknown as JsonObject, output as unknown as JsonObject) as unknown as EbPublicationRecord;
}

export async function queryReportRevision(tx: EbTransaction, principal: EbPrincipal, input: { engagementId: string; finalReportRevision: number }): Promise<EbFinalReportRevision> {
  if (principal.role !== "host" && principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "报告查询身份与项目不符");
  const row = await requireReportRow(tx, input.engagementId, input.finalReportRevision);
  return reportRevision(row, input.engagementId, input.finalReportRevision);
}

export async function queryReportArtifact(tx: EbTransaction, principal: EbPrincipal, input: { engagementId: string; finalReportRevision?: number }): Promise<EbPublishedReportArtifact> {
  if (principal.role !== "host" && principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "报告正文查询身份与项目不符");
  const control = await tx.sql.get<ControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", input.engagementId);
  const finalization = control ? await tx.sql.get<{ phase: string; selected_report_revision: number | null }>("SELECT phase,selected_report_revision FROM eb_finalizations WHERE engagement_id=? AND execution_generation=?", input.engagementId, control.execution_generation) : undefined;
  const explicitRevision = input.finalReportRevision !== undefined;
  const revision = input.finalReportRevision ?? (finalization?.phase === "published" ? finalization.selected_report_revision : null);
  if (!revision || !control) throw new DomainError("report_not_published", "当前没有可读取的已发布报告修订");
  const row = await tx.sql.get<Awaited<ReturnType<typeof requireReportRow>>>("SELECT * FROM eb_report_revisions WHERE engagement_id=? AND report_revision=?", input.engagementId, revision);
  if (row?.status !== "published" || !row.artifact_ref || !row.artifact_digest || !explicitRevision && row.execution_generation !== control.execution_generation) throw new DomainError("report_not_published", "只能读取具有显式发布记录的报告修订");
  const stored = await tx.sql.get<{ body: string }>("SELECT body FROM eb_report_publications WHERE engagement_id=? AND report_revision=? AND execution_generation=? AND artifact_ref=? AND artifact_digest=?", input.engagementId, revision, row.execution_generation, row.artifact_ref, row.artifact_digest);
  if (!stored) throw new DomainError("report_not_published", "报告缺少一致的显式发布记录");
  const publication = JSON.parse(stored.body) as EbPublicationRecord;
  if (publication.engagementId !== input.engagementId || publication.finalReportRevision !== revision || publication.executionGeneration !== row.execution_generation || publication.artifactRef !== row.artifact_ref || publication.artifactDigest !== row.artifact_digest) throw new DomainError("artifact_integrity_failed", "报告发布记录与权威修订不符");
  const bytes = await requireArtifact(tx, input.engagementId, revision, row.artifact_ref, row.artifact_digest);
  if (bytes.byteLength > 16_777_216) throw new DomainError("artifact_integrity_failed", "报告正文超过受控读取上限");
  let markdown: string;
  try { markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new DomainError("artifact_integrity_failed", "报告正文不是有效UTF-8"); }
  return { ...reportRevision(row, input.engagementId, revision), markdown, byteLength: bytes.byteLength, publication };
}


export async function finalizationPreflight(tx: EbTransaction, principal: EbPrincipal, input: EbFinalizationPreflightRequest): Promise<EbFinalizationPreflightResult> {
  requireHost(principal, input.engagementId);
  const state = await requireControl(tx.sql, input.engagementId, principal.id);
  if (state.revision !== input.expectedRevision || state.execution_generation !== input.executionGeneration) throw new DomainError("stale_version", "封板预检控制修订或代际已经变化");
  const pointer = await productPointers(tx, input.engagementId);
  const intent = await tx.sql.get<{ job_id: string; decision_body: string; receipt_body: string }>(`SELECT job_id,decision_body,receipt_body FROM eb_planner_decisions WHERE engagement_id=? ORDER BY CAST(${tx.sql.jsonValue("receipt_body", "currentControlRevision")} AS BIGINT) DESC, decision_id DESC LIMIT 1`, input.engagementId);
  const decision = intent ? JSON.parse(intent.decision_body) as { kind?: string; scopeRevision?: string; planRevision?: string; snapshotDigest?: string } : null;
  const receipt = intent ? JSON.parse(intent.receipt_body) as { kind?: string; decisionId?: string; effect?: { kind?: string } } : null;
  const plannerSnapshot = decision?.snapshotDigest ? await tx.sql.get<{ header: string }>(`SELECT header FROM eb_planner_snapshots WHERE engagement_id=? AND ${tx.sql.jsonValue("header", "snapshotDigest")}=? ORDER BY snapshot_id DESC LIMIT 1`, input.engagementId, decision.snapshotDigest) : undefined;
  const plannerHeader = plannerSnapshot ? JSON.parse(plannerSnapshot.header) as { executionGeneration?: number; managerEpoch?: number } : null;
  const validIntent = plannerHeader?.executionGeneration === state.execution_generation && plannerHeader.managerEpoch === state.manager_epoch && decision?.kind === "seal_ready" && receipt?.kind === "seal_ready" && receipt.effect?.kind === "seal_intent" && decision.scopeRevision === pointer?.scope_revision && decision.planRevision === pointer?.plan_revision;
  const watermark = await tx.sql.get<{ value: number }>("SELECT COALESCE(MAX(intake_sequence),0) AS value FROM eb_candidates WHERE engagement_id=? AND execution_generation=?", input.engagementId, input.executionGeneration);
  const barrier = await readCandidateBarrier(tx, principal, { engagementId: input.engagementId, executionGeneration: input.executionGeneration, expectedIntakeWatermark: Number(watermark?.value ?? 0) });
  const now = await tx.sql.now();
  const residualWatermark = await currentResidualWatermark(tx, input.engagementId);
  const residuals = (await residualState(tx, input.engagementId, now)).map(subject => ({ ...subject, dispositionStatus: subject.disposition === null ? "not_disposed" as const : "accepted_with_limitations" as const, residualWatermark }));
  const blockers: string[] = [];
  if (!validIntent) blockers.push("finalization_intent_required");
  if (!pointer?.scope_revision || !pointer.plan_revision) blockers.push("source_snapshot_changed");
  if (barrier.unresolvedCount || barrier.archiveGapCount || barrier.unresolvedLeadCount) blockers.push("candidate_incomplete");
  for (const subject of residuals) if (subject.disposition === null) blockers.push(`residual_incomplete:${subject.subjectId}`);
  if (pointer?.scope_revision && pointer.plan_revision) blockers.push(...await coverageClosureBlockers(tx, input.engagementId, pointer.scope_revision, pointer.plan_revision, now));
  try { await validatePhysicalAndSpool(tx, input.engagementId, state, now); } catch (error) { if (error instanceof DomainError) blockers.push(`${error.code}:${error.message}`); else throw error; }
  const pendingJobs = await tx.sql.all<{ job_id: string }>("SELECT job_id FROM eb_jobs WHERE engagement_id=? AND (status IN ('queued','deferred_queued','running') OR active_run_ref IS NOT NULL) ORDER BY job_id", input.engagementId);
  blockers.push(...pendingJobs.map(job => `job_incomplete:${job.job_id}`));
  // 悬空执行花名册（queued/working/settling 的 Solver/Retester 成员）阻断封板，杜绝 Manager 侧幽灵成员与 lost 执行逃逸终态。
  blockers.push(...(await danglingExecutionRoster(tx, input.engagementId)).map(member => `roster_dangling:${member.name}`));
  const pendingRetries = await unresolvedPlannerRetries(tx, input.engagementId, validIntent ? intent!.job_id : null);
  blockers.push(...pendingRetries.map(job => `planner_retry:${job.root_job_id}`));
  const auditBarrier = await observerAuditBarrierState(tx, input.engagementId, input.executionGeneration);
  blockers.push(...auditBarrier.openProcessGapIds.map(id => `audit_gap_open:${id}`));
  if (auditBarrier.observerWatermark < auditBarrier.finalEventWatermark) {
    blockers.push("observer_watermark_lag");
  }
  return { engagementId: input.engagementId, revision: state.revision, executionGeneration: state.execution_generation, scopeRevision: pointer?.scope_revision ?? null, taskManifestRevision: pointer?.plan_revision ?? null, plannerJobId: validIntent ? intent!.job_id : null, plannerDecisionRef: validIntent ? receipt!.decisionId! : null, candidateIntakeWatermark: barrier.intakeWatermark, dispositionWatermark: barrier.dispositionWatermark, residualWatermark, residualManifestDigest: await residualManifestDigest(tx, input.engagementId, now), residuals, blockers: [...new Set(blockers)].sort() };
}

export async function prepareReportInputs(tx: EbTransaction, principal: EbPrincipal, input: EbReportInputsQueryRequest): Promise<EbReportInputs> {
  requireHost(principal, input.engagementId);
  const state = await requireControl(tx.sql, input.engagementId, principal.id);
  if (state.execution_generation !== input.executionGeneration) throw new DomainError("stale_version", "报告冻结材料不是当前执行代际");
  const manifest = await requireCurrentManifest(tx, input.engagementId, input.executionGeneration);
  if (manifest.digest !== input.sourceManifestDigest || manifestDigest((({ digest: _digest, ...value }) => value)(manifest)) !== manifest.digest) throw new DomainError("source_snapshot_changed", "报告冻结来源清单摘要已经变化");
  const reports: EbReportInputs["reports"] = [];
  for (const source of manifest.entries.filter(entry => entry.kind === "report" && entry.inclusion === "included")) {
    const row = await tx.sql.get<{ report_id: string; report_revision: number; request_id: string; payload_hash: string; submission_kind: string; session_id: string; report_artifact_ref: string; body: string }>("SELECT * FROM eb_reports WHERE engagement_id=? AND report_id||'@'||report_revision=?", input.engagementId, source.sourceId);
    const review = row ? await tx.sql.get<{ review_case_id: string; snapshot_revision: number; snapshot_hash: string; snapshot_body: string }>("SELECT review_case_id,snapshot_revision,snapshot_hash,snapshot_body FROM eb_review_cases WHERE engagement_id=? AND report_id=? AND report_revision=?", input.engagementId, row.report_id, row.report_revision) : undefined;
    const reviewSource = review ? manifest.entries.find(entry => entry.kind === "review" && entry.sourceId === review.review_case_id && entry.inclusion === "included") : undefined;
    if (!row || row.submission_kind !== "final" || source.contentDigest !== row.payload_hash || source.revision !== String(row.report_revision) || !review?.snapshot_body || reviewSource?.contentDigest !== review.snapshot_hash || reviewSource.revision !== String(review.snapshot_revision)) throw new DomainError("source_snapshot_changed", "报告或审核修订与冻结来源不符");
    const snapshot = JSON.parse(review.snapshot_body) as EbReviewSnapshot;
    const { snapshotHash, ...snapshotBody } = snapshot;
    if (snapshotHash !== review.snapshot_hash || digest(snapshotBody as unknown as JsonObject) !== snapshotHash || snapshot.reportId !== row.report_id || snapshot.reportRevision !== row.report_revision || snapshot.reportArtifactRef !== row.report_artifact_ref || snapshot.payloadHash !== row.payload_hash || snapshot.historyWatermark.sessionId !== row.session_id) throw new DomainError("source_snapshot_changed", "冻结报告审核快照绑定损坏");
    const executions = await tx.sql.all<{ result_body: string; result_digest: string }>("SELECT result_body,result_digest FROM eb_reviewer_executions WHERE engagement_id=? AND review_case_id=? AND snapshot_hash=? AND status='completed' ORDER BY shard_id", input.engagementId, review.review_case_id, snapshotHash);
    const reviewResults = executions.map(execution => {
      const result = JSON.parse(execution.result_body) as EbReviewerShardResult;
      if (digest(result as unknown as JsonObject) !== execution.result_digest || result.snapshotHash !== snapshotHash || result.reportRevision !== snapshot.reportRevision || result.assignmentId !== snapshot.assignmentId || result.attemptId !== snapshot.solverFence.attemptId || result.manifestHash !== snapshot.taskManifestHash) throw new DomainError("source_snapshot_changed", "审核分片与冻结报告不符");
      return result;
    });
    const receipt = await tx.sql.get<{ result: string }>("SELECT result FROM eb_authority_requests WHERE engagement_id=? AND request_id=? AND operation='eb.report.accept' UNION ALL SELECT result FROM eb_recovered_report_receipts WHERE engagement_id=? AND request_id=? LIMIT 1", input.engagementId, row.request_id, input.engagementId, row.request_id);
    const accepted = receipt ? JSON.parse(receipt.result) as EbReportAcceptResult : undefined;
    if (!accepted || accepted.status !== "REPORT_ACCEPTED" || accepted.reportRevision !== snapshot.reportRevision || accepted.reviewCaseId !== snapshot.reviewCaseId) throw new DomainError("source_snapshot_changed", "报告缺少一致的权威准入回执");
    reports.push({ snapshot, accepted, reviewResults, reportMarkdown: "", reportContentHash: snapshot.contentHash });
  }
  const coverage = await queryCoverage(tx, input.engagementId, manifest.scopeRevision, manifest.taskManifestRevision);
  const latest = await tx.sql.get<{ value: number }>("SELECT COALESCE(MAX(report_revision),0) AS value FROM eb_report_revisions WHERE engagement_id=?", input.engagementId);
  const httpEvidenceMetadata = await extractHttpEvidenceMetadata(tx, input.engagementId);
  return { nextReportRevision: Number(latest?.value ?? 0) + 1, manifest, coverageBindings: coverage.bindings, reports, ...(Object.keys(httpEvidenceMetadata).length ? { httpEvidenceMetadata } : {}) };
}


export async function readReportInputs(prepared: EbReportInputs, readArtifact: (source: { sessionId: string; ref: string; expectedHash: string }) => Promise<Uint8Array>): Promise<EbReportInputs> {
  const output = structuredClone(prepared);
  for (const report of output.reports) {
    const bytes = await readArtifact({ sessionId: report.snapshot.solverSession, ref: report.snapshot.reportArtifactRef, expectedHash: report.reportContentHash });
    if (bytes.length > 1_048_576 || byteDigest(bytes) !== report.reportContentHash) throw new DomainError("artifact_integrity_failed", "Solver报告原文摘要与冻结快照不符");
    try { report.reportMarkdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new DomainError("artifact_integrity_failed", "Solver报告不是有效UTF-8"); }
  }
  return output;
}

export function assertSameReportInputs(left: EbReportInputs, right: EbReportInputs): void {
  if (digest(left as unknown as JsonObject) !== digest(right as unknown as JsonObject)) throw new DomainError("source_snapshot_changed", "报告原文读取期间冻结材料发生变化");
}
