import { createHash } from "node:crypto";
import type {
  AuditSourceItem, AuditSummary, EbPrincipal, EbReviewAuditSummaryPrepareRequest,
  EbReviewAuditSummaryQueryRequest, EbReviewSnapshot, FrozenAuditSource, JsonObject, JsonValue,
} from "@taric/schemas";
import { ContractValidationError as DomainError, validateContract } from "../validation.js";
import { canonicalJson, digest } from "./digest.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";
import { readReviewCase, redactText, storedReviewSnapshot } from "./reviews.js";
import type { EbTransaction } from "./transaction.js";

const policyVersion = "review-audit/1";
const inputBudgetBytes = 16384;
const mandatoryBudgetBytes = 4096;
const summaryTextBytes = 256;
const historyPageSize = 128;
const prepareOperation = "eb.review.audit-summary.prepare";

type Availability = NonNullable<AuditSourceItem["availability"]>;
type CatalogRow = {
  body: string; engagement_id: string; session_id: string; artifact_id: string;
  version: number; work_run_id: string | null; attempt_id: string | null; category: string | null;
};
type SessionRow = { mode: string; work_run_id: string | null; attempt_id: string | null; generation: number | null; owner_host: string | null };
type HistoryRow = { sequence: number; content_ref: string; content_hash: string; previous_hash: string | null; body: string };
type HistoryHead = { sequence: number; head_hash: string | null };
type CachedSummary = { source_read_seq: number; source_manifest_digest: string; summary_digest: string; body: string };
type SourceIdentity = Pick<AuditSourceItem, "ref" | "revision" | "hash">;
type ArtifactSource = SourceIdentity & {
  kind: "report" | "evidence"; mandatory: false; sessionId: string;
  size: number; textPayload: boolean; availability: Availability | null; catalogDigest: string;
};
type InlineSource = SourceIdentity & {
  kind: "checklist" | "history"; mandatory: boolean; projection: Pick<AuditSourceItem, "text" | "limitations">;
};
export type FrozenReviewAuditEntry = ArtifactSource | InlineSource;
export type FrozenReviewAuditManifest = {
  source: FrozenAuditSource; entries: FrozenReviewAuditEntry[]; historyHead: HistoryHead;
};
type AuditReadState = { manifest: FrozenReviewAuditManifest; cached: AuditSummary | undefined };
type ReadArtifactPage = (source: ArtifactSource, cursor?: string) => Promise<Record<string, unknown>>;

function parseJson(body: string): JsonValue {
  try { return JSON.parse(body) as JsonValue; }
  catch { throw new DomainError("source_snapshot_changed", "冻结来源无法解析"); }
}

function object(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function evidenceText(value: JsonObject): Pick<AuditSourceItem, "text" | "limitations"> {
  const capture = object(value.capture);
  const state = capture?.state;
  const text = typeof value.text === "string" ? value.text : null;
  if (state === "not_collected") return { text: null, limitations: [state] };
  const approvedText = text === null ? null : redactText(text);
  const limitations = state === "preview_only" || state === "redacted" ? [state] : state === "collected" ? [] : ["unknown"];
  if (approvedText !== text && !limitations.includes("redacted")) limitations.push("redacted");
  return { text: approvedText, limitations };
}

function historyProjection(event: JsonObject): Pick<AuditSourceItem, "text" | "limitations"> {
  const message = object(event.message);
  if (!message) return evidenceText(event);
  const content = message.content;
  const parts = Array.isArray(content) ? content.flatMap(part => {
    const value = object(part);
    return value?.type === "text" && typeof value.text === "string" ? [value.text] : [];
  }) : [];
  const text = typeof content === "string" ? content : parts.length ? parts.join("\n") : null;
  return evidenceText({ text, ...(message.capture === undefined ? {} : { capture: message.capture }) });
}

function artifactProjection(text: string): Pick<AuditSourceItem, "text" | "limitations"> {
  let json: JsonObject | undefined;
  if (text.trimStart().startsWith("{")) {
    try { json = object(JSON.parse(text) as JsonValue); }
    catch { /* A plain-text artifact may start with a brace. */ }
  }
  if (json?.version === "eb.http.evidence/1") {
    const request = evidenceText(object(json.request) ?? {});
    const response = evidenceText(object(json.response) ?? {});
    return { text: response.text, limitations: [...new Set([...request.limitations, ...response.limitations])] };
  }
  if (json && object(json.capture)) return evidenceText(json);
  return evidenceText({ text });
}

function compareEntries(left: SourceIdentity, right: SourceIdentity): number {
  if (left.ref !== right.ref) return left.ref < right.ref ? -1 : 1;
  if (left.revision === right.revision) return 0;
  return left.revision < right.revision ? -1 : 1;
}

async function readSnapshot(tx: EbTransaction, principal: EbPrincipal, input: EbReviewAuditSummaryQueryRequest): Promise<EbReviewSnapshot> {
  if (principal.role !== "operator" || principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "审计来源只允许当前项目操作员读取");
  }
  const review = await readReviewCase(tx, principal, input.reviewCaseId);
  const revision = await tx.sql.get<{ body: string; snapshot_hash: string }>(
    "SELECT body,snapshot_hash FROM eb_review_snapshot_revisions WHERE review_case_id=? AND revision=?",
    input.reviewCaseId, input.snapshotRevision,
  );
  if (!revision || input.snapshotRevision > review.snapshot_revision) throw new DomainError("archive_pending", "指定的审核快照修订尚未归档");
  let snapshot: EbReviewSnapshot | null;
  try { snapshot = storedReviewSnapshot({ ...review, snapshot_revision: input.snapshotRevision, snapshot_body: revision.body, snapshot_hash: revision.snapshot_hash }); }
  catch { throw new DomainError("source_snapshot_changed", "审核快照摘要或归属不符"); }
  if (!snapshot || snapshot.assignmentId !== review.assignment_id || snapshot.reportId !== review.report_id ||
      snapshot.reportRevision !== review.report_revision ||
      (input.snapshotRevision === review.snapshot_revision && (review.snapshot_hash !== revision.snapshot_hash || review.snapshot_body !== revision.body))) {
    throw new DomainError("source_snapshot_changed", "审核快照与审核案例绑定不符");
  }
  return snapshot;
}

async function freezeSequence(tx: EbTransaction, engagementId: string, snapshot: EbReviewSnapshot): Promise<number> {
  const revision = tx.sql.jsonValue("payload", "snapshotRevision", "number");
  const caseId = tx.sql.jsonValue("payload", "reviewCaseId");
  const hash = tx.sql.jsonValue("payload", "snapshotHash");
  const events = await tx.sql.all<{ commit_seq: number }>(
    `SELECT commit_seq FROM events WHERE event_type='eb.review.freeze' AND subject_id=? AND ${caseId}=? AND ${revision}=? AND ${hash}=? LIMIT 2`,
    engagementId, snapshot.reviewCaseId, snapshot.snapshotRevision, snapshot.snapshotHash,
  );
  const sequence = Number(events[0]?.commit_seq);
  if (events.length !== 1 || !Number.isSafeInteger(sequence) || sequence < 1) {
    throw new DomainError("source_snapshot_changed", "指定审核快照缺少唯一的冻结提交序号");
  }
  return sequence;
}

async function readSession(tx: EbTransaction, engagementId: string, sessionId: string): Promise<SessionRow> {
  const session = await tx.sql.get<SessionRow>(
    "SELECT mode,work_run_id,attempt_id,generation,owner_host FROM artifact_sessions WHERE engagement_id=? AND session_id=?",
    engagementId, sessionId,
  );
  if (!session) throw new DomainError("source_acl_denied", "审计来源目前没有同项目会话绑定");
  return session;
}

function assertRunBinding(session: SessionRow, snapshot: EbReviewSnapshot): void {
  const fence = snapshot.solverFence;
  if (session.mode !== "run-bound" || session.work_run_id !== fence.runId || session.attempt_id !== fence.attemptId ||
      session.generation !== fence.generation || session.owner_host !== fence.owner) {
    throw new DomainError("source_acl_denied", "审计来源目前没有审核执行绑定");
  }
}

async function readHistory(
  tx: EbTransaction, engagementId: string, snapshot: EbReviewSnapshot,
): Promise<{ head: HistoryHead; entries: InlineSource[] }> {
  const { sessionId, branchId, throughSequence } = snapshot.historyWatermark;
  if (sessionId !== snapshot.solverSession || branchId !== "main") throw new DomainError("source_snapshot_changed", "历史水位不属于审核会话");
  assertRunBinding(await readSession(tx, engagementId, sessionId), snapshot);
  const head = await tx.sql.get<HistoryHead>(
    "SELECT sequence,head_hash FROM eb_history_heads WHERE engagement_id=? AND session_id=? AND branch_id=?",
    engagementId, sessionId, branchId,
  ) ?? { sequence: 0, head_hash: null };
  if (head.sequence < throughSequence) throw new DomainError("archive_pending", "审核会话的连续历史水位尚未归档");
  if (snapshot.historySegments.length !== throughSequence) throw new DomainError("source_incomplete", "审核快照缺少历史来源尾页");
  if (head.sequence === throughSequence && head.head_hash !== snapshot.historyHeadHash) {
    throw new DomainError("source_snapshot_changed", "历史头摘要不匹配冻结水位");
  }
  if (head.sequence > throughSequence) {
    const currentHead = await tx.sql.get<{ content_hash: string }>(
      "SELECT content_hash FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id=? AND sequence=?",
      engagementId, sessionId, branchId, head.sequence,
    );
    if (!currentHead) throw new DomainError("source_incomplete", "历史水位缺少对应尾段");
    if (currentHead.content_hash !== head.head_hash) throw new DomainError("source_snapshot_changed", "当前历史水位的摘要不符");
  }
  const entries: InlineSource[] = [];
  let last = 0;
  let previousHash: string | null = null;
  while (last < throughSequence) {
    const page = await tx.sql.all<HistoryRow>(
      "SELECT sequence,content_ref,content_hash,previous_hash,body FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id=? AND sequence>? AND sequence<=? ORDER BY sequence LIMIT ?",
      engagementId, sessionId, branchId, last, throughSequence, historyPageSize,
    );
    if (!page.length) throw new DomainError("source_incomplete", "连续历史缺少尾页");
    for (const row of page) {
      const expected = snapshot.historySegments[last];
      const ref = `history:${engagementId}:${sessionId}:${branchId}:${last + 1}`;
      if (row.sequence !== last + 1) throw new DomainError("source_incomplete", "连续历史缺少归档段");
      const event = object(parseJson(row.body));
      if (!event || !expected || expected.sequence !== row.sequence || row.content_ref !== ref || expected.ref !== ref ||
          row.previous_hash !== previousHash || expected.previousHash !== previousHash ||
          row.content_hash !== expected.hash || row.content_hash !== digest(event)) {
        throw new DomainError("source_snapshot_changed", "归档段与冻结历史摘要不符");
      }
      entries.push({ kind: "history", mandatory: false, ref, revision: String(row.sequence), hash: row.content_hash, projection: historyProjection(event) });
      previousHash = row.content_hash;
      last = row.sequence;
    }
  }
  if (previousHash !== snapshot.historyHeadHash) throw new DomainError("source_snapshot_changed", "归档历史与冻结头摘要不符");
  return { head, entries };
}

async function readArtifact(
  tx: EbTransaction, engagementId: string, snapshot: EbReviewSnapshot, kind: ArtifactSource["kind"],
  ref: string, hash: string, frozenCatalog?: JsonObject,
): Promise<ArtifactSource> {
  const record = await tx.sql.get<CatalogRow>("SELECT * FROM artifact_catalog WHERE content_ref=?", ref);
  if (!record) throw new DomainError("source_incomplete", "证据目录缺少冻结来源");
  if (record.engagement_id !== engagementId) throw new DomainError("source_acl_denied", "证据目录不属于当前项目");
  const row = object(parseJson(record.body));
  if (!row || row.engagement_id !== engagementId || [row.category, record.category].some(value => value === "task_credential" || value === "credential" || value === "credentials")) {
    throw new DomainError("source_acl_denied", "证据目录目前不允许审计读取");
  }
  if (record.work_run_id !== null && record.work_run_id !== snapshot.solverFence.runId ||
      row.work_run_id !== undefined && row.work_run_id !== snapshot.solverFence.runId) {
    throw new DomainError("source_acl_denied", "证据目录属于其他审核分派");
  }
  const session = await readSession(tx, engagementId, record.session_id);
  if (kind === "report" || session.mode === "run-bound") {
    assertRunBinding(session, snapshot);
    if (record.work_run_id !== snapshot.solverFence.runId || row.work_run_id !== snapshot.solverFence.runId ||
        record.attempt_id !== snapshot.solverFence.attemptId || row.attempt_id !== snapshot.solverFence.attemptId ||
        row.generation !== snapshot.solverFence.generation || kind === "report" && record.session_id !== snapshot.solverSession) {
      throw new DomainError("source_acl_denied", "证据目录目前没有精确审核执行归属");
    }
  } else if (session.mode !== "host-session" || record.work_run_id !== null || row.work_run_id !== undefined) {
    throw new DomainError("source_acl_denied", "证据目录目前没有审核会话归属");
  }
  if (row.content_ref !== ref || row.artifact_id !== record.artifact_id || row.version !== record.version ||
      !Number.isSafeInteger(record.version) || record.version < 1 || ref !== `${record.artifact_id}@v${record.version}` ||
      row.session_id !== record.session_id || row.content_hash !== hash || row.storage_mode !== "taric_stored" ||
      typeof row.byte_length !== "number" || !Number.isSafeInteger(row.byte_length) || row.byte_length < 0 ||
      frozenCatalog && (frozenCatalog.manifest_hash !== row.manifest_hash || frozenCatalog.session_id !== row.session_id ||
        frozenCatalog.byte_length !== row.byte_length || frozenCatalog.payload_kind !== row.payload_kind)) {
    throw new DomainError("source_snapshot_changed", "证据目录与冻结版本或摘要不符");
  }
  const availability = row.content_status === "expired" ? "expired" : row.content_status === "unavailable" ? "unavailable" : null;
  if (row.content_status === "pending") throw new DomainError("archive_pending", "证据正文尚未归档");
  if (!availability && (row.content_status !== "available" || row.integrity_status !== "verified")) {
    throw new DomainError("source_snapshot_changed", "证据目录完整性状态不符");
  }
  return {
    kind, mandatory: false, ref, revision: String(record.version), hash, sessionId: record.session_id,
    size: row.byte_length, textPayload: row.payload_kind === "text", availability, catalogDigest: digest(row),
  };
}

/** Load the full frozen source identity and recheck current scope before any projection is used. */
export async function readFrozenReviewAuditManifest(
  tx: EbTransaction, principal: EbPrincipal, input: EbReviewAuditSummaryQueryRequest, binding?: FrozenAuditSource,
): Promise<FrozenReviewAuditManifest> {
  const snapshot = await readSnapshot(tx, principal, input);
  const sourceReadSeq = await freezeSequence(tx, principal.engagementId, snapshot);
  if (binding && (binding.snapshotHash !== snapshot.snapshotHash || binding.sourceReadSeq !== sourceReadSeq)) {
    throw new DomainError("source_snapshot_changed", "审核快照与来源读取序号绑定不符");
  }
  const { head, entries: history } = await readHistory(tx, principal.engagementId, snapshot);
  const checklist = new Map(snapshot.checklistResults.map(item => [item.itemId, item.conclusion]));
  const criteria: InlineSource[] = snapshot.criteria.map<InlineSource>(criterion => {
    const conclusion = checklist.get(criterion.itemId) ?? null;
    const text = JSON.stringify({ requirement: criterion.text, conclusion });
    const projection = { text: JSON.stringify({ requirement: redactText(criterion.text), conclusion: conclusion === null ? null : redactText(conclusion) }), limitations: conclusion === null ? ["missing_checklist_result"] : [] };
    if (projection.text !== text) projection.limitations.push("redacted");
    return { kind: "checklist", mandatory: true, ref: criterion.itemId, revision: String(snapshot.snapshotRevision), hash: digest({ requirement: criterion.text, conclusion }), projection };
  }).sort(compareEntries);
  const report = await readArtifact(tx, principal.engagementId, snapshot, "report", snapshot.reportArtifactRef, snapshot.contentHash);
  const artifacts = [report];
  for (const item of snapshot.evidence) {
    if (item.ref === report.ref) {
      if (item.hash !== report.hash) throw new DomainError("source_snapshot_changed", "重复的报告引用带有不同摘要");
      continue;
    }
    artifacts.push(await readArtifact(tx, principal.engagementId, snapshot, "evidence", item.ref, item.hash, item.catalog));
  }
  const entries = [...criteria, ...[...artifacts, ...history].sort(compareEntries)];
  if (new Set(entries.map(item => item.ref)).size !== entries.length) throw new DomainError("source_snapshot_changed", "冻结来源包含重复引用");
  const source = {
    reviewCaseId: input.reviewCaseId, snapshotRevision: snapshot.snapshotRevision, snapshotHash: snapshot.snapshotHash, sourceReadSeq,
    sourceManifestDigest: digest({
      engagementId: principal.engagementId, reviewCaseId: snapshot.reviewCaseId, snapshotRevision: snapshot.snapshotRevision, snapshotHash: snapshot.snapshotHash,
      sourceReadSeq, historyWatermark: snapshot.historyWatermark, historyHeadHash: snapshot.historyHeadHash,
      entries: entries.map(({ kind, ref, revision, hash, mandatory }) => ({ kind, ref, revision, hash, mandatory })),
    }),
  };
  if (binding && source.sourceManifestDigest !== binding.sourceManifestDigest) {
    throw new DomainError("source_snapshot_changed", "完整审计来源清单摘要不符");
  }
  return { source, entries, historyHead: head };
}

/** Verify the whole artifact before releasing even a shortened approved projection. */
export async function readAuditSourceProjection(source: FrozenReviewAuditEntry, read: ReadArtifactPage): Promise<AuditSourceItem> {
  const identity = { ref: source.ref, revision: source.revision, hash: source.hash };
  if ("projection" in source) return { ...identity, ...source.projection };
  if (source.availability) return { ...identity, availability: source.availability, limitations: [source.availability], text: null };
  const parts: Buffer[] = [];
  const hash = createHash("sha256");
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let offset = 0;
  do {
    let page: Record<string, unknown>;
    try { page = await read(source, cursor); }
    catch (error) {
      if (error instanceof DomainError && error.code === "conflict") throw new DomainError("source_snapshot_changed", "证据页摘要或完整性不符");
      if (error instanceof DomainError && (error.code === "unavailable_host" || error.code === "validation_error")) {
        throw new DomainError("source_incomplete", "冻结证据缺少正文页");
      }
      throw error;
    }
    const bytes = Buffer.from(String(page.data), "base64");
    if (page.content_ref !== source.ref || String(page.version) !== source.revision || page.content_hash !== source.hash ||
        page.chunk_verified !== true || page.byte_offset !== offset || page.byte_length !== bytes.length || offset + bytes.length > source.size) {
      throw new DomainError("source_snapshot_changed", "证据页与冻结版本或读取位置不符");
    }
    if (bytes.length === 0 && source.size !== 0) throw new DomainError("source_incomplete", "冻结证据缺少正文页");
    offset += bytes.length;
    hash.update(bytes);
    if (source.textPayload) parts.push(bytes);
    cursor = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
    if (cursor !== undefined && cursors.has(cursor)) throw new DomainError("source_incomplete", "冻结证据页游标循环");
    if (cursor !== undefined) cursors.add(cursor);
  } while (cursor !== undefined);
  if (offset !== source.size) throw new DomainError("source_incomplete", "冻结证据缺少正文尾页");
  if (`sha256:${hash.digest("hex")}` !== source.hash) throw new DomainError("source_snapshot_changed", "完整证据正文摘要不符");
  if (!source.textPayload) return { ...identity, limitations: ["non_text"], text: null };
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts)); }
  catch { return { ...identity, limitations: ["non_text"], text: null }; }
  return { ...identity, ...artifactProjection(text) };
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

function assemble(
  source: FrozenAuditSource, view: AuditSummary["view"], totalCount: number, rows: AuditSourceItem[], frozenDigest?: string,
): AuditSummary {
  const body = { source, policyVersion, inputBudgetBytes, view, totalCount, rows, omittedCount: totalCount - rows.length } as const;
  const checksum = digest(body);
  return frozenDigest ? { ...body, digest: frozenDigest, projectionDigest: checksum } : { ...body, digest: checksum };
}

const digestPlaceholder = `sha256:${"0".repeat(64)}`;
function fits(
  summary: Pick<AuditSummary, "source" | "totalCount">, view: AuditSummary["view"], rows: AuditSourceItem[],
  budget: number, projected = false, omittedCount = summary.totalCount - rows.length,
): boolean {
  return jsonBytes({
    ...summary, policyVersion, inputBudgetBytes, view, rows, omittedCount, digest: digestPlaceholder,
    ...(projected ? { projectionDigest: digestPlaceholder } : {}),
  }) <= budget;
}

function shortProjection(row: AuditSourceItem): AuditSourceItem {
  if (row.text === null || Buffer.byteLength(row.text, "utf8") <= summaryTextBytes) return row;
  let text = "";
  let bytes = 0;
  for (const codePoint of row.text) {
    bytes += Buffer.byteLength(codePoint, "utf8");
    if (bytes + 3 > summaryTextBytes) break;
    text += codePoint;
  }
  return { ...row, text: `${text}…`, limitations: [...row.limitations, "summary_excerpt"] };
}

function boundedSummary(
  source: FrozenAuditSource, all: AuditSourceItem[], mandatoryCount: number,
): AuditSummary {
  const header = { source, totalCount: all.length };
  const mandatory = all.slice(0, mandatoryCount);
  if (!fits(header, "summary", mandatory, mandatoryBudgetBytes)) return assemble(source, "paged", all.length, []);
  if (fits(header, "full", all, inputBudgetBytes)) return assemble(source, "full", all.length, all);
  const rows = mandatory;
  for (const item of all.slice(mandatoryCount)) {
    const candidate = shortProjection(item);
    rows.push(candidate);
    if (!fits(header, "summary", rows, inputBudgetBytes, false, Math.max(1, all.length - rows.length))) {
      rows.pop();
      break;
    }
    // A summary that shows every identity can still contain shortened text.
    if (rows.length === all.length) break;
  }
  return assemble(source, "summary", all.length, rows);
}

function currentProjection(summary: AuditSummary, manifest: FrozenReviewAuditManifest): AuditSummary {
  const unavailable = new Map(manifest.entries.flatMap(item => "availability" in item && item.availability ? [[item.ref, item.availability] as const] : []));
  if (summary.rows.every(item => !unavailable.has(item.ref) || item.availability === unavailable.get(item.ref))) return summary;
  const header = { source: summary.source, totalCount: summary.totalCount };
  const rows = summary.rows.map(row => {
    const availability = unavailable.get(row.ref);
    if (!availability) return row;
    return { ...row, availability, limitations: [...new Set([...row.limitations, availability])], text: null };
  });
  const mandatory = rows.filter(row => row.ref.startsWith("criterion:"));
  if (!fits(header, "summary", mandatory, mandatoryBudgetBytes, true)) {
    return assemble(summary.source, "paged", summary.totalCount, [], summary.digest);
  }
  if (fits(header, summary.view, rows, inputBudgetBytes, true)) {
    return assemble(summary.source, summary.view, summary.totalCount, rows, summary.digest);
  }
  while (rows.length > mandatory.length && !fits(header, "summary", rows, inputBudgetBytes, true)) rows.pop();
  return assemble(summary.source, "summary", summary.totalCount, rows, summary.digest);
}

function readCache(row: CachedSummary): AuditSummary {
  const value = parseJson(row.body);
  try { validateContract("ebAuditSummary", value); }
  catch { throw new DomainError("source_snapshot_changed", "持久审计摘要不符合严格合同"); }
  const summary = value as unknown as AuditSummary;
  const { digest: storedDigest, ...body } = summary;
  if (summary.view === "paged" || summary.projectionDigest !== undefined || storedDigest !== row.summary_digest ||
      digest(body) !== storedDigest || summary.source.sourceReadSeq !== Number(row.source_read_seq) ||
      summary.source.sourceManifestDigest !== row.source_manifest_digest || jsonBytes(summary) > inputBudgetBytes) {
    throw new DomainError("source_snapshot_changed", "持久审计摘要或绑定损坏");
  }
  return summary;
}

export async function loadAuditSummary(
  tx: EbTransaction, principal: EbPrincipal, input: EbReviewAuditSummaryQueryRequest,
): Promise<AuditReadState> {
  // Authorize the case before looking up a saved result or replay receipt.
  await readReviewCase(tx, principal, input.reviewCaseId);
  if ("requestId" in input) await priorRequest(tx, principal, prepareOperation, input as EbReviewAuditSummaryPrepareRequest);
  const rows = await tx.sql.all<CachedSummary>(
    "SELECT source_read_seq,source_manifest_digest,summary_digest,body FROM eb_review_audit_summaries WHERE engagement_id=? AND review_case_id=? AND snapshot_revision=? AND policy_version=? LIMIT 2",
    principal.engagementId, input.reviewCaseId, input.snapshotRevision, policyVersion,
  );
  if (rows.length > 1) throw new DomainError("source_snapshot_changed", "审核摘要有多个冻结来源绑定");
  const cached = rows[0] && readCache(rows[0]);
  const manifest = await readFrozenReviewAuditManifest(tx, principal, input, cached?.source);
  if (cached && digest(cached.source) !== digest(manifest.source)) {
    throw new DomainError("source_snapshot_changed", "持久审计摘要来源不匹配审核快照");
  }
  return { manifest, cached };
}

export function assertAuditSourcesUnchanged(first: FrozenReviewAuditManifest, current: FrozenReviewAuditManifest): void {
  if (digest(first.source) !== digest(current.source) || digest(first.historyHead) !== digest(current.historyHead) ||
      first.entries.some((item, index) => "catalogDigest" in item && item.catalogDigest !== (current.entries[index] as ArtifactSource).catalogDigest)) {
    throw new DomainError("source_snapshot_changed", "读取期间审核会话水位或证据目录已变化");
  }
}

export async function buildAuditSummary(state: AuditReadState, read: ReadArtifactPage): Promise<AuditSummary> {
  const { entries, source } = state.manifest;
  if (state.cached) {
    for (const item of entries) if (!("projection" in item)) await readAuditSourceProjection(item, read);
    return state.cached;
  }
  const mandatory = entries.filter(item => item.mandatory);
  const mandatoryRows = [];
  for (const item of mandatory) mandatoryRows.push(await readAuditSourceProjection(item, read));
  const rows = mandatoryRows;
  for (const item of entries.slice(mandatory.length)) rows.push(await readAuditSourceProjection(item, read));
  return boundedSummary(source, rows, mandatory.length);
}

export function auditSummaryResponse(state: AuditReadState, prepared: AuditSummary): AuditSummary {
  return currentProjection(state.cached ?? prepared, state.manifest);
}

export async function saveAuditSummary(
  tx: EbTransaction, principal: EbPrincipal, input: EbReviewAuditSummaryPrepareRequest, state: AuditReadState, summary: AuditSummary,
): Promise<AuditSummary> {
  const prior = await priorRequest(tx, principal, prepareOperation, input);
  const current = state.cached ?? summary;
  if (prior) {
    if (prior.digest !== current.digest) throw new DomainError("source_snapshot_changed", "请求回执与已冻结摘要不符");
    tx.auditSuppressed = true;
  } else {
    const persist = current.view !== "paged" && !state.manifest.entries.some(item => "availability" in item && item.availability);
    if (persist && !state.cached) {
      await tx.sql.run(
        "INSERT INTO eb_review_audit_summaries(engagement_id,review_case_id,snapshot_revision,source_manifest_digest,policy_version,source_read_seq,summary_digest,body) VALUES(?,?,?,?,?,?,?,?)",
        principal.engagementId, input.reviewCaseId, input.snapshotRevision, current.source.sourceManifestDigest, policyVersion,
        current.source.sourceReadSeq, current.digest, canonicalJson(current),
      );
    }
    tx.auditSuppressed = !persist;
    // Store only the receipt's digest. Replay must recheck current visibility before releasing text.
    if (persist) await rememberRequest(tx, principal, prepareOperation, input, { digest: current.digest });
  }
  return auditSummaryResponse(state, summary);
}
