import type { EbPrincipal, EbReviewFreezeRequest, EbReviewQueryRequest, EbReviewSnapshot, EbReportAcceptRequest, EbTaskManifest, JsonObject } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import { compileSchema } from "../validation.js";
import { coreSchema } from "@taric/schemas";
const reportSchema = compileSchema({ $defs: coreSchema.$defs, $ref: "#/$defs/ebReportAcceptRequest" });
const snapshotSchema = compileSchema({ $defs: coreSchema.$defs, $ref: "#/$defs/ebReviewSnapshot" });
function requireSchema(kind: "report" | "snapshot", value: unknown): void {
  if (!(kind === "report" ? reportSchema : snapshotSchema)(value)) throw new DomainError("conflict", "持久审核材料不符合严格合同");
}
import type { EbTransaction } from "./transaction.js";
import { canonicalJson, digest } from "./digest.js";
import { priorRequest, rememberRequest, requireControl } from "./processing-authorization.js";
import { historicalExecution } from "./effects.js";
import { catalogSource, type CatalogSource, type ReportTestHooks } from "./reports.js";
import { createHash } from "node:crypto";

type CaseRow = { review_case_id: string; assignment_id: string; report_id: string; report_revision: number; assembly_id: string; phase: string; snapshot_revision: number; snapshot_body: string | null; snapshot_hash: string | null };
type ReportRow = { body: string; submission_kind: string; session_id: string; report_id: string; report_revision: number; report_artifact_ref: string; payload_hash: string; assignment_id: string; run_id: string; attempt_id: string };
type SourceBody = Omit<EbReviewSnapshot, "snapshotRevision" | "snapshotHash">;
export type ReviewPreparation = { prior?: JsonObject; source?: SourceBody; sourceDigest?: string; report?: EbReportAcceptRequest; sources?: CatalogSource[]; materials?: Map<string, string> };
export const EB_REVIEW_POLICY = { version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 131072, maxInputTokensPerShard: 12000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 } as const;

export function redactText(value: string): string {
  return value
    .replace(/^([\t ]*(?:authorization|cookie)[\t ]*:[\t ]*)[^\r\n]*/gim, "$1\"[已脱敏]\"")
    .replace(/((?:["']?)(authorization|password|passwd|secret|token|cookie)(?:["']?)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&<>]+)/gi, "$1\"[已脱敏]\"");
}

export function reviewItemMetrics(source: SourceBody, materials: Map<string, string>): EbReviewSnapshot["reviewItems"] {
  const report = materials.get(source.reportArtifactRef);
  if (report === undefined) throw new DomainError("conflict", "冻结审核缺少报告完整正文");
  const evidence = new Map<string, string>();
  for (const item of source.evidence) {
    const text = materials.get(item.ref);
    if (text === undefined) throw new DomainError("conflict", "冻结审核缺少证据完整正文");
    evidence.set(item.ref, text);
  }
  return source.criteria.map(criterion => {
    const checklist = source.checklistResults.find(item => item.itemId === criterion.itemId);
    // 先脱敏各原文再序列化，避免 JSON 转义边界让敏感值跨越键名或漏脱敏。
    const text = JSON.stringify({
      version: "host-review-item/1", criterion: { ...criterion, text: redactText(criterion.text) }, report: redactText(report),
      evidence: source.evidence.filter(item => checklist?.evidenceRefs.includes(item.ref)).map(item => ({ ref: item.ref, text: redactText(evidence.get(item.ref) ?? "") })),
    });
    const redactedBytes = Buffer.byteLength(text, "utf8");
    return { itemId: criterion.itemId, redactedBytes, tokenCount: Math.max(1, Math.ceil(redactedBytes / 4)), contentHash: digest(text) };
  });
}

export function expectedReviewShards(snapshot: EbReviewSnapshot): string[][] {
  const shards: string[][] = [];
  let current: string[] = [], bytes = 0, tokens = EB_REVIEW_POLICY.promptTokens + EB_REVIEW_POLICY.outputTokens;
  const byId = new Map(snapshot.reviewItems.map(item => [item.itemId, item]));
  const flush = (): void => {
    if (current.length === 0) return;
    shards.push(current);
    current = [];
    bytes = 0;
    tokens = EB_REVIEW_POLICY.promptTokens + EB_REVIEW_POLICY.outputTokens;
  };
  for (const criterion of snapshot.criteria) {
    const item = byId.get(criterion.itemId);
    if (!item || item.redactedBytes < 1 || item.tokenCount < 1) throw new DomainError("conflict", "审核快照缺少确定性分片度量");
    const oversized = item.redactedBytes > EB_REVIEW_POLICY.maxRedactedBytesPerShard || item.tokenCount + EB_REVIEW_POLICY.promptTokens + EB_REVIEW_POLICY.outputTokens > EB_REVIEW_POLICY.maxInputTokensPerShard || 1 > EB_REVIEW_POLICY.maxItemsPerShard;
    if (oversized) {
      flush();
      shards.push([item.itemId]);
      continue;
    }
    const exceeds = current.length > 0 && (current.length + 1 > EB_REVIEW_POLICY.maxItemsPerShard || bytes + item.redactedBytes > EB_REVIEW_POLICY.maxRedactedBytesPerShard || tokens + item.tokenCount > EB_REVIEW_POLICY.maxInputTokensPerShard);
    if (exceeds) flush();
    current.push(item.itemId);
    bytes += item.redactedBytes;
    tokens += item.tokenCount;
  }
  flush();
  return shards;
}

export async function requireReviewManager(tx: EbTransaction, principal: EbPrincipal, engagementId: string): Promise<void> {
  if (principal.role !== "host" || principal.engagementId !== engagementId) throw new DomainError("authorization_error", "审核只接受当前项目管理主机");
  await requireControl(tx.sql, engagementId, principal.id);
}
export async function readReviewCase(tx: EbTransaction, principal: EbPrincipal, reviewCaseId: string): Promise<CaseRow> {
  const row = await tx.sql.get<CaseRow>("SELECT * FROM eb_review_cases WHERE review_case_id=? AND engagement_id=?", reviewCaseId, principal.engagementId);
  if (!row) throw new DomainError("authorization_error", "审核案例不属于当前项目");
  return row;
}
export function storedReviewSnapshot(row: CaseRow): EbReviewSnapshot | null {
  if (row.snapshot_revision === 0 && row.snapshot_body === null && row.snapshot_hash === null) return null;
  if (!row.snapshot_body) throw new DomainError("conflict", "审核快照指针损坏");
  let snapshot: EbReviewSnapshot;
  try { snapshot = JSON.parse(row.snapshot_body) as EbReviewSnapshot; }
  catch { throw new DomainError("conflict", "审核快照正文无法解析"); }
  requireSchema("snapshot", snapshot);
  const { snapshotHash, ...body } = snapshot;
  if (snapshot.reviewCaseId !== row.review_case_id || snapshot.snapshotRevision !== row.snapshot_revision || snapshotHash !== row.snapshot_hash || snapshotHash !== digest(body)) throw new DomainError("conflict", "审核快照摘要或指针损坏");
  return snapshot;
}

/** 短事务只读取权威材料；正文全字节校验在事务外进行。 */
export async function prepareReview(tx: EbTransaction, principal: EbPrincipal, request: EbReviewFreezeRequest): Promise<ReviewPreparation> {
  await requireReviewManager(tx, principal, request.engagementId);
  const prior = await priorRequest(tx, principal, "eb.review.freeze", request);
  if (prior) return { prior };
  const row = await readReviewCase(tx, principal, request.reviewCaseId);
  const report = await tx.sql.get<ReportRow>("SELECT * FROM eb_reports WHERE report_id=? AND report_revision=? AND engagement_id=?", row.report_id, row.report_revision, principal.engagementId);
  const latest = await tx.sql.get<{ revision: number }>("SELECT MAX(report_revision) AS revision FROM eb_reports WHERE assignment_id=? AND engagement_id=?", row.assignment_id, principal.engagementId);
  if (!report || report.assignment_id !== row.assignment_id || report.submission_kind !== "final" || report.report_revision !== latest?.revision) throw new DomainError("conflict", "审核必须绑定分派最新最终报告");
  const body = JSON.parse(report.body) as EbReportAcceptRequest;
  requireSchema("report", body);
  if (body.engagementId !== principal.engagementId || body.assignmentId !== row.assignment_id || body.reportId !== row.report_id || body.payloadHash !== report.payload_hash || body.reportArtifactRef !== report.report_artifact_ref || body.submissionKind !== "final" || body.fence.runId !== report.run_id || body.fence.attemptId !== report.attempt_id || body.historyWatermark.sessionId !== report.session_id) throw new DomainError("conflict", "报告持久字段与受理原文不一致");
  const { run, runBody } = await historicalExecution(tx.sql, principal.engagementId, body.fence);
  if (run.generation !== body.fence.generation || runBody.attempt_ref !== body.fence.attemptId || runBody.task_session_ref !== report.session_id || runBody.eb_manager_epoch !== body.fence.managerEpoch) throw new DomainError("conflict", "历史执行与报告会话不一致");
  const assignment = await tx.sql.get<{ task_manifest: string; job_id: string; scope_revision: string; deadline_at: string }>("SELECT * FROM eb_assignments WHERE assignment_id=? AND engagement_id=?", row.assignment_id, principal.engagementId);
  const job = assignment ? await tx.sql.get<{ work_item_id: string; input_digest: string; input_body: string }>("SELECT * FROM eb_jobs WHERE job_id=? AND engagement_id=?", assignment.job_id, principal.engagementId) : undefined;
  if (!assignment || !job || job.work_item_id !== body.fence.workItemId) throw new DomainError("conflict", "审核分派与执行任务不一致");
  const taskManifest = JSON.parse(assignment.task_manifest) as EbTaskManifest;
  if (digest(JSON.parse(job.input_body)) !== job.input_digest || digest({ taskManifest, scopeRevision: assignment.scope_revision, deadlineAt: assignment.deadline_at }) !== job.input_digest) throw new DomainError("conflict", "审核分派输入摘要不一致");
  const assembly = await tx.sql.get<{ body: string; report_id: string; report_revision: number }>("SELECT * FROM eb_evidence_assemblies WHERE assembly_id=? AND engagement_id=?", row.assembly_id, principal.engagementId);
  if (!assembly || assembly.report_id !== row.report_id || assembly.report_revision !== row.report_revision) throw new DomainError("conflict", "审核证据汇编归属不一致");
  const assemblyBody = JSON.parse(assembly.body) as { historyWatermark: EbReportAcceptRequest["historyWatermark"]; evidenceDeclarations: { ref: string; hash: string | null; status: string; trust: string }[] };
  const declarations = assemblyBody.evidenceDeclarations;
  if (!Array.isArray(declarations) || declarations.length !== body.evidenceRefs.length || new Set(declarations.map((d) => d.ref)).size !== declarations.length || declarations.some((item) => !body.evidenceRefs.some((decl) => decl.ref === item.ref && decl.hash === item.hash) || !["pending", "verified_bytes"].includes(item.status) || item.trust !== "untrusted") || digest(assemblyBody.historyWatermark) !== digest(body.historyWatermark)) throw new DomainError("conflict", "汇编证据与报告声明不一致");
  if (digest(request.sourceWatermark) !== digest(body.historyWatermark) || body.historyWatermark.branchId !== "main") throw new DomainError("conflict", "冻结水位必须精确匹配受理报告");
  const session = await tx.sql.get<{ mode: string; work_run_id: string; attempt_id: string; generation: number; owner_host: string }>("SELECT * FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, report.session_id);
  if (!session || session.mode !== "run-bound" || session.work_run_id !== body.fence.runId || session.attempt_id !== body.fence.attemptId || session.generation !== body.fence.generation || session.owner_host !== body.fence.owner) throw new DomainError("authorization_error", "报告会话绑定失效");
  const sources: CatalogSource[] = [];
  const sourceFor = async (ref: string): Promise<CatalogSource> => {
    const source = await catalogSource(tx, principal, ref);
    if (!source) throw new DomainError("conflict", "来源正文尚未归档");
    // 执行私有来源只能来自本分派；无执行归属的项目共享来源仍可读取。
    if (source.row.work_run_id && source.row.work_run_id !== body.fence.runId) throw new DomainError("authorization_error", "不能读取其他分派私有来源");
    if (!sources.some((item) => item.ref === ref)) sources.push(source);
    return source;
  };
  const reportSource = await sourceFor(report.report_artifact_ref);
  if (reportSource.sessionId !== report.session_id || reportSource.row.work_run_id !== body.fence.runId || reportSource.row.attempt_id !== body.fence.attemptId || reportSource.row.generation !== body.fence.generation) throw new DomainError("authorization_error", "报告 Artifact 执行归属不一致");
  const evidence: EbReviewSnapshot["evidence"] = [];
  for (const declaration of body.evidenceRefs) {
    const source = await sourceFor(declaration.ref);
    if (typeof source.row.content_hash !== "string" || declaration.hash !== null && declaration.hash !== source.row.content_hash) throw new DomainError("conflict", "证据声明摘要不符");
    // 汇编保留受理时的机械状态；当前目录与事务外全字节核验决定是否就绪。
    evidence.push({ ref: declaration.ref, declaredHash: declaration.hash, hash: source.row.content_hash, catalog: source.row, trust: "untrusted" });
  }
  const historySegments: EbReviewSnapshot["historySegments"] = [];
  let previous: string | null = null;
  for (let sequence = 1; sequence <= request.sourceWatermark.throughSequence; sequence++) {
    const segment = await tx.sql.get<{ content_hash: string; previous_hash: string | null; content_ref: string; body: string }>("SELECT * FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, report.session_id, sequence);
    const ref = `history:${principal.engagementId}:${report.session_id}:main:${sequence}`;
    if (!segment || segment.previous_hash !== previous || segment.content_ref !== ref || digest(JSON.parse(segment.body)) !== segment.content_hash) throw new DomainError("conflict", "历史链不连续或规范摘要损坏");
    historySegments.push({ sequence, ref, hash: segment.content_hash, previousHash: previous });
    previous = segment.content_hash;
  }
  const criteria = taskManifest.acceptanceCriteria.map((text, index) => ({ itemId: `criterion:${index + 1}`, text }));
  const source: SourceBody = { version: "eb.review.snapshot/1", reviewCaseId: row.review_case_id, assignmentId: row.assignment_id, reportId: row.report_id, reportRevision: row.report_revision, solverFence: body.fence, fenceHash: digest(body.fence), solverSession: report.session_id, taskManifest, taskManifestHash: digest(taskManifest), reportArtifactRef: report.report_artifact_ref, payloadHash: report.payload_hash, contentHash: String(reportSource.row.content_hash), criteria, checklistResults: body.checklistResults, missingChecklistItems: criteria.filter((item) => !body.checklistResults.some((result) => result.itemId === item.itemId)).map((item) => item.itemId), reviewItems: [], evidence, historyWatermark: body.historyWatermark, historyHeadHash: previous, historySegments, coverageManifestRef: taskManifest.coverageManifestRef, coverageCellRefs: taskManifest.coverageCellRefs };
  return { source, sourceDigest: digest({ source, report: body, catalogs: sources.map((item) => item.catalogDigest) }), report: body, sources };
}

type VerifiedReviewSource = { ref: string; hash: string; size: number; revision?: string };

export async function* verifyReviewSourceBytes(
  source: VerifiedReviewSource,
  read: (cursor?: string) => Promise<Record<string, unknown>>,
): AsyncGenerator<Buffer> {
  const hash = createHash("sha256");
  let cursor: string | undefined;
  let length = 0;
  do {
    const page = await read(cursor);
    const bytes = Buffer.from(String(page.data), "base64");
    if (page.content_ref !== source.ref || page.content_hash !== source.hash ||
        source.revision !== undefined && String(page.version) !== source.revision ||
        page.chunk_verified !== true || page.byte_offset !== length || page.byte_length !== bytes.length ||
        length + bytes.length > source.size) {
      throw new DomainError("source_snapshot_changed", "证据页与冻结版本或读取位置不符");
    }
    if (!bytes.length && (source.size !== 0 || page.next_cursor)) {
      throw new DomainError("source_incomplete", "冻结证据缺少正文页");
    }
    length += bytes.length;
    hash.update(bytes);
    yield bytes;
    cursor = typeof page.next_cursor === "string" && page.next_cursor ? page.next_cursor : undefined;
  } while (cursor !== undefined);
  if (length !== source.size) throw new DomainError("source_incomplete", "冻结证据缺少正文尾页");
  if (`sha256:${hash.digest("hex")}` !== source.hash) throw new DomainError("source_snapshot_changed", "完整证据正文摘要不符");
}

export async function verifyReviewBytes(preparation: ReviewPreparation, read: (source: CatalogSource, cursor?: string) => Promise<Record<string, unknown>>): Promise<ReviewPreparation> {
  const materials = new Map<string, string>();
  for (const source of preparation.sources!) {
    const parts: Buffer[] = [];
    try {
      for await (const bytes of verifyReviewSourceBytes({
        ref: source.ref, hash: String(source.row.content_hash), size: Number(source.row.byte_length),
      }, cursor => read(source, cursor))) parts.push(bytes);
    } catch (error) {
      if (error instanceof DomainError && (error.code === "source_snapshot_changed" || error.code === "source_incomplete")) {
        throw new DomainError("conflict", error.message);
      }
      throw error;
    }
    materials.set(source.ref, Buffer.concat(parts).toString("utf8"));
  }
  return { ...preparation, materials };
}
export async function freezeReview(tx: EbTransaction, principal: EbPrincipal, request: EbReviewFreezeRequest, verified: ReviewPreparation, hooks?: ReportTestHooks): Promise<JsonObject> {
  const current = await prepareReview(tx, principal, request);
  if (current.prior) return current.prior;
  if (current.sourceDigest !== verified.sourceDigest) throw new DomainError("stale_version", "冻结前来源目录或材料已变化");
  if (!verified.materials) throw new DomainError("conflict", "冻结审核缺少完整正文度量");
  current.source = { ...current.source!, reviewItems: reviewItemMetrics(current.source!, verified.materials) };
  const row = await readReviewCase(tx, principal, request.reviewCaseId);
  const snapshot = storedReviewSnapshot(row);
  const resultFor = (value: EbReviewSnapshot): JsonObject => ({ reviewCaseId: value.reviewCaseId, phase: "awaiting_audit", snapshotRevision: value.snapshotRevision, snapshotHash: value.snapshotHash });
  if (snapshot) {
    const { snapshotHash: _hash, snapshotRevision: _revision, ...oldSource } = snapshot;
    if (digest(oldSource) === digest(current.source!)) return rememberRequest(tx, principal, "eb.review.freeze", request, resultFor(snapshot));
  }
  if (row.snapshot_revision !== request.expectedSnapshotRevision) throw new DomainError("stale_version", "审核快照修订已过期");
  const body = { ...current.source!, snapshotRevision: row.snapshot_revision + 1 };
  const next: EbReviewSnapshot = { ...body, snapshotHash: digest(body) };
  requireSchema("snapshot", next);
  tx.auditMetadata = { reviewCaseId: next.reviewCaseId, snapshotRevision: next.snapshotRevision, snapshotHash: next.snapshotHash };
  await tx.sql.run("INSERT INTO eb_review_snapshot_revisions(review_case_id,revision,body,snapshot_hash) VALUES(?,?,?,?)", row.review_case_id, next.snapshotRevision, canonicalJson(next), next.snapshotHash);
  hooks?.fault?.("review.after-insert");
  const changed = await tx.sql.run("UPDATE eb_review_cases SET snapshot_revision=?,snapshot_hash=?,snapshot_body=?,phase='awaiting_audit' WHERE review_case_id=? AND engagement_id=? AND snapshot_revision=?", next.snapshotRevision, next.snapshotHash, canonicalJson(next), row.review_case_id, principal.engagementId, request.expectedSnapshotRevision);
  if (changed.changes !== 1) throw new DomainError("stale_version", "审核快照并发修订失败");
  await tx.sql.run("UPDATE eb_evidence_assemblies SET status='ready',body=? WHERE assembly_id=? AND engagement_id=?", canonicalJson({ historyWatermark: next.historyWatermark, historyStatus: "ready", evidenceDeclarations: next.evidence.map((item) => ({ ref: item.ref, hash: item.declaredHash, status: "verified_bytes", trust: "untrusted" })), missingChecklistItems: next.missingChecklistItems, coverageCellRefs: next.coverageCellRefs }), row.assembly_id, principal.engagementId);
  await tx.sql.run("UPDATE eb_assignments SET phase='awaiting_audit',revision=revision+1 WHERE assignment_id=? AND engagement_id=?", row.assignment_id, principal.engagementId);
  return rememberRequest(tx, principal, "eb.review.freeze", request, resultFor(next));
}
export async function queryReview(tx: EbTransaction, principal: EbPrincipal, request: EbReviewQueryRequest): Promise<JsonObject> {
  await requireReviewManager(tx, principal, request.engagementId);
  const row = await readReviewCase(tx, principal, request.reviewCaseId);
  const snapshot = storedReviewSnapshot(row);
  return { reviewCaseId: row.review_case_id, phase: row.phase, currentSnapshot: snapshot as unknown as JsonObject | null };
}
