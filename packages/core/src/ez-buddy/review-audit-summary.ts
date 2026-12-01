import { createHash } from "node:crypto";
import type {
  AuditSourceItem, AuditSummary, AuditSummaryQuery, EbPrincipal, EbReviewAuditSummaryPrepareRequest,
  EbReviewAuditSummaryQueryRequest, EbReviewSnapshot, FrozenAuditSource, JsonObject, JsonValue, LegacyFrozenAuditSource, ReviewAuditSource,
} from "@taric/schemas";
import { ContractValidationError as DomainError, validateContract } from "../validation.js";
import { canonicalJson, digest } from "./digest.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";
import { readReviewCase, storedReviewSnapshot, verifyReviewSourceBytes } from "./reviews.js";
import { appendAuditText, auditTextCollector } from "./audit-text-projection.js";
import { auditRedactor, type RedactedAuditText } from "./audit-text-redaction.js";
import type { EbTransaction } from "./transaction.js";

const policyVersion = "review-audit/1";
const legacyPolicyVersion = "review-audit-legacy/1";
const inputBudgetBytes = 16384;
const mandatoryBudgetBytes = 4096;
const summaryTextBytes = 256;
const prepareOperation = "eb.review.audit-summary.prepare";

type Availability = NonNullable<AuditSourceItem["availability"]>;
type CatalogRow = {
  body: string; engagement_id: string; session_id: string; artifact_id: string;
  version: number; work_run_id: string | null; attempt_id: string | null; category: string | null;
};
type SessionRow = { mode: string; work_run_id: string | null; attempt_id: string | null; generation: number | null; owner_host: string | null };
type HistoryRow = { sequence: number; content_ref: string; content_hash: string; previous_hash: string | null; body: string };
type HistoryHead = { sequence: number; head_hash: string | null };
type CachedSummary = { source_read_seq: number; source_manifest_digest: string; summary_digest: string; body_checksum: string; body: string };
type SourceIdentity = Pick<AuditSourceItem, "ref" | "revision" | "hash">;
type ArtifactSource = SourceIdentity & {
  kind: "report" | "evidence"; mandatory: false; sessionId: string;
  size: number; textPayload: boolean; mediaType: string; availability: Availability | null; catalogDigest: string;
};
type ChecklistSource = SourceIdentity & {
  kind: "checklist"; mandatory: true; requirement: string; conclusion: string | null;
};
type HistorySource = SourceIdentity & { kind: "history"; mandatory: false; sessionId: string; sequence: number };
export type FrozenReviewAuditEntry = ArtifactSource | ChecklistSource | HistorySource;
export type FrozenReviewAuditManifest = {
  source: ReviewAuditSource; entries: FrozenReviewAuditEntry[]; historyHead: HistoryHead;
};
type SourceProvenance = Pick<FrozenAuditSource, "sourceReadSeq"> | Pick<LegacyFrozenAuditSource, "kind" | "verifiedAtReadSeq">;
type AuditReadState = { manifest: FrozenReviewAuditManifest; cached: AuditSummary | undefined };
export type ReadArtifactPage = (source: ArtifactSource, cursor?: string) => Promise<Record<string, unknown>>;

function parseJson(body: string): JsonValue {
  try { return JSON.parse(body) as JsonValue; }
  catch { throw new DomainError("source_snapshot_changed", "冻结来源无法解析"); }
}

function archivedBodyHash(body: string): string {
  // History append stores canonical JSON, whose exact UTF-8 bytes are the committed digest.
  return `sha256:${createHash("sha256").update(body, "utf8").digest("hex")}`;
}

function object(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

type TextProjection = Pick<AuditSourceItem, "text" | "limitations"> & { truncated: boolean };
function approvedText(state: JsonValue | undefined, value?: RedactedAuditText): TextProjection {
  if (state === "not_collected") return { text: null, limitations: [state], truncated: false };
  const limitations = state === "preview_only" || state === "redacted" ? [state] : state === "collected" ? [] : ["unknown"];
  if (value?.redacted && !limitations.includes("redacted")) limitations.push("redacted");
  return { text: value?.text ?? null, limitations, truncated: value?.truncated ?? false };
}

function redactAuditText(text: string, limit: number, startByte = 0): RedactedAuditText {
  const redactor = auditRedactor(limit, startByte);
  redactor.write(text);
  return redactor.finish();
}

function historyProjection(event: JsonObject, limit: number, startByte: number): TextProjection {
  const message = object(event.message);
  const content = message ? message.content : event.text;
  const capture = object((message ?? event).capture)?.state;
  if (capture === "not_collected") return approvedText(capture);
  if (typeof content === "string") return approvedText(capture, redactAuditText(content, limit, startByte));
  const redactor = auditRedactor(limit, startByte);
  let hasText = false;
  if (message && Array.isArray(content)) {
    for (const part of content) {
      const value = object(part);
      if (value?.type !== "text" || typeof value.text !== "string") continue;
      if (hasText) redactor.write("\n");
      redactor.write(value.text);
      hasText = true;
    }
  }
  return approvedText(capture, hasText ? redactor.finish() : undefined);
}

function artifactProjection(result: ReturnType<ReturnType<typeof auditTextCollector>["finish"]>): TextProjection {
  if (result.http) {
    const request = approvedText(result.request.state, result.request.text);
    const { body, customResponseHeaders } = result.capture;
    const bodyState = body === "redacted_full" && result.response.text ? "redacted" : undefined;
    const response = approvedText(result.response.state ?? bodyState, result.response.text);
    const limitations = [...request.limitations.map(state => `request_${state}`), ...response.limitations];
    if (customResponseHeaders === "not_captured" || customResponseHeaders === "captured_redacted") {
      limitations.push(`custom_response_headers_${customResponseHeaders}`);
    }
    return { ...response, limitations };
  }
  if (result.captured) return approvedText(result.captured.state, result.captured.text);
  if (result.raw) return approvedText(undefined, result.raw);
  return { text: null, limitations: [result.invalidUtf8 ? "non_text" : "unknown"], truncated: false };
}

function compareEntries(left: SourceIdentity, right: SourceIdentity): number {
  if (left.ref !== right.ref) return left.ref < right.ref ? -1 : 1;
  if (left.revision === right.revision) return 0;
  return left.revision < right.revision ? -1 : 1;
}

export async function readFrozenReviewSnapshot(tx: EbTransaction, principal: EbPrincipal, input: EbReviewAuditSummaryQueryRequest): Promise<EbReviewSnapshot> {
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

async function frozenSourceProvenance(
  tx: EbTransaction, engagementId: string, snapshot: EbReviewSnapshot, allowLegacy: boolean,
): Promise<SourceProvenance> {
  const revision = tx.sql.jsonValue("payload", "snapshotRevision", "number");
  const caseId = tx.sql.jsonValue("payload", "reviewCaseId");
  const hash = tx.sql.jsonValue("payload", "snapshotHash");
  const events = await tx.sql.all<{ commit_seq: number }>(
    `SELECT commit_seq FROM events WHERE event_type='eb.review.freeze' AND subject_id=? AND ${caseId}=? AND ${revision}=? AND ${hash}=? LIMIT 2`,
    engagementId, snapshot.reviewCaseId, snapshot.snapshotRevision, snapshot.snapshotHash,
  );
  const sequence = Number(events[0]?.commit_seq);
  if (events.length === 1 && Number.isSafeInteger(sequence) && sequence >= 1) return { sourceReadSeq: sequence };

  if (events.length === 0 && allowLegacy && tx.sql.backend === "sqlite" &&
      await tx.sql.get("SELECT 1 FROM metadata WHERE key='legacy_authority_read_only' AND value='1'")) {
    const marker = await tx.sql.get<{ verified_at_read_seq: number }>(
      `SELECT verified_at_read_seq FROM eb_legacy_review_snapshots
       WHERE engagement_id=? AND review_case_id=? AND snapshot_revision=? AND snapshot_hash=?
         AND verified_at_read_seq <= (SELECT MAX(commit_seq) FROM events)`,
      engagementId, snapshot.reviewCaseId, snapshot.snapshotRevision, snapshot.snapshotHash,
    );
    if (marker && Number.isSafeInteger(marker.verified_at_read_seq) && marker.verified_at_read_seq >= 1) {
      const conflicting = await tx.sql.get(
        `SELECT 1 FROM events WHERE event_type='eb.review.freeze' AND subject_id=? AND ${caseId}=? AND ${revision}=? LIMIT 1`,
        engagementId, snapshot.reviewCaseId, snapshot.snapshotRevision,
      );
      if (!conflicting) return { kind: "legacy_migrated", verifiedAtReadSeq: marker.verified_at_read_seq };
    }
  }
  throw new DomainError("source_snapshot_changed", "指定审核快照缺少唯一的冻结提交序号");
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
): Promise<{ head: HistoryHead; entries: HistorySource[] }> {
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
  const entries: HistorySource[] = [];
  let last = 0;
  let previousHash: string | null = null;
  while (last < throughSequence) {
    const row = await tx.sql.get<HistoryRow>(
      "SELECT sequence,content_ref,content_hash,previous_hash,body FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id=? AND sequence=?",
      engagementId, sessionId, branchId, last + 1,
    );
    if (!row) throw new DomainError("source_incomplete", "连续历史缺少归档段");
    const expected = snapshot.historySegments[last];
    const ref = `history:${engagementId}:${sessionId}:${branchId}:${last + 1}`;
    if (!expected || expected.sequence !== row.sequence || row.content_ref !== ref || expected.ref !== ref ||
        row.previous_hash !== previousHash || expected.previousHash !== previousHash ||
        row.content_hash !== expected.hash || row.content_hash !== archivedBodyHash(row.body)) {
      throw new DomainError("source_snapshot_changed", "归档段与冻结历史摘要不符");
    }
    entries.push({ kind: "history", mandatory: false, ref, revision: String(row.sequence), hash: row.content_hash, sessionId, sequence: row.sequence });
    previousHash = row.content_hash;
    last = row.sequence;
  }
  if (previousHash !== snapshot.historyHeadHash) throw new DomainError("source_snapshot_changed", "归档历史与冻结头摘要不符");
  return { head, entries };
}

export async function readFrozenReviewArtifact(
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
        frozenCatalog.byte_length !== row.byte_length || frozenCatalog.payload_kind !== row.payload_kind ||
        frozenCatalog.media_type !== row.media_type)) {
    throw new DomainError("source_snapshot_changed", "证据目录与冻结版本或摘要不符");
  }
  const availability = row.content_status === "expired" ? "expired" : row.content_status === "unavailable" ? "unavailable" : null;
  if (row.content_status === "pending") throw new DomainError("archive_pending", "证据正文尚未归档");
  if (!availability && (row.content_status !== "available" || row.integrity_status !== "verified")) {
    throw new DomainError("source_snapshot_changed", "证据目录完整性状态不符");
  }
  return {
    kind, mandatory: false, ref, revision: String(record.version), hash, sessionId: record.session_id,
    size: row.byte_length, textPayload: row.payload_kind === "text", mediaType: String(row.media_type ?? ""), availability, catalogDigest: digest(row),
  };
}

/** Load the full frozen source identity and recheck current scope before any projection is used. */
export async function readFrozenReviewAuditManifest(
  tx: EbTransaction, principal: EbPrincipal, input: EbReviewAuditSummaryQueryRequest, binding?: FrozenAuditSource, allowLegacy = false,
): Promise<FrozenReviewAuditManifest> {
  const snapshot = await readFrozenReviewSnapshot(tx, principal, input);
  const provenance = await frozenSourceProvenance(tx, principal.engagementId, snapshot, allowLegacy && !binding);
  if (binding && (binding.snapshotHash !== snapshot.snapshotHash || !("sourceReadSeq" in provenance) || binding.sourceReadSeq !== provenance.sourceReadSeq)) {
    throw new DomainError("source_snapshot_changed", "审核快照与来源读取序号绑定不符");
  }
  const { head, entries: history } = await readHistory(tx, principal.engagementId, snapshot);
  const checklist = new Map(snapshot.checklistResults.map(item => [item.itemId, item.conclusion]));
  const criteria = snapshot.criteria.map<ChecklistSource>(criterion => {
    const conclusion = checklist.get(criterion.itemId) ?? null;
    return {
      kind: "checklist", mandatory: true, ref: criterion.itemId, revision: String(snapshot.snapshotRevision),
      hash: digest({ requirement: criterion.text, conclusion }), requirement: criterion.text, conclusion,
    };
  }).sort(compareEntries);
  const report = await readFrozenReviewArtifact(tx, principal.engagementId, snapshot, "report", snapshot.reportArtifactRef, snapshot.contentHash);
  const artifacts = [report];
  for (const item of snapshot.evidence) {
    if (item.ref === report.ref) {
      if (item.hash !== report.hash) throw new DomainError("source_snapshot_changed", "重复的报告引用带有不同摘要");
      continue;
    }
    artifacts.push(await readFrozenReviewArtifact(tx, principal.engagementId, snapshot, "evidence", item.ref, item.hash, item.catalog));
  }
  const entries = [...criteria, ...[...artifacts, ...history].sort(compareEntries)];
  if (new Set(entries.map(item => item.ref)).size !== entries.length) throw new DomainError("source_snapshot_changed", "冻结来源包含重复引用");
  const identity = {
    reviewCaseId: snapshot.reviewCaseId, snapshotRevision: snapshot.snapshotRevision, snapshotHash: snapshot.snapshotHash, ...provenance,
  };
  const source: ReviewAuditSource = {
    ...identity,
    sourceManifestDigest: digest({
      engagementId: principal.engagementId, ...identity, historyWatermark: snapshot.historyWatermark, historyHeadHash: snapshot.historyHeadHash,
      entries: entries.map(({ kind, ref, revision, hash, mandatory }) => ({ kind, ref, revision, hash, mandatory })),
    }),
  };
  if (binding && source.sourceManifestDigest !== binding.sourceManifestDigest) {
    throw new DomainError("source_snapshot_changed", "完整审计来源清单摘要不符");
  }
  return { source, entries, historyHead: head };
}

const isArtifact = (item: FrozenReviewAuditEntry): item is ArtifactSource => item.kind === "report" || item.kind === "evidence";
const sourceIdentity = ({ ref, revision, hash }: SourceIdentity): SourceIdentity => ({ ref, revision, hash });

/** Consume to completion before using any bytes, since the source hash is checked after the final page. */
export async function* verifyAuditArtifact(
  source: ArtifactSource, read: ReadArtifactPage, { preserveUnavailable = false } = {},
): AsyncGenerator<Buffer> {
  if (source.availability) return;
  yield* verifyReviewSourceBytes(source, async cursor => {
    try { return await read(source, cursor); }
    catch (error) {
      if (error instanceof DomainError && error.code === "conflict") throw new DomainError("source_snapshot_changed", "证据页摘要或完整性不符");
      if (error instanceof DomainError && (error.code === "validation_error" || error.code === "unavailable_host" && !preserveUnavailable)) {
        throw new DomainError("source_incomplete", "冻结证据缺少正文页");
      }
      throw error;
    }
  });
}

export async function readAuditHistoryEvent(tx: EbTransaction, engagementId: string, source: HistorySource): Promise<JsonObject> {
  const stored = await tx.sql.get<HistoryRow>(
    "SELECT * FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?",
    engagementId, source.sessionId, source.sequence,
  );
  if (!stored) throw new DomainError("source_incomplete", "冻结历史缺少正文");
  const event = object(parseJson(stored.body));
  if (!event || stored.content_ref !== source.ref || stored.content_hash !== source.hash || archivedBodyHash(stored.body) !== source.hash) {
    throw new DomainError("source_snapshot_changed", "冻结历史正文摘要不符");
  }
  return event;
}

export type ReadHistoryEvent = (source: HistorySource) => Promise<JsonObject>;

export async function readAuditSourceProjection(
  source: FrozenReviewAuditEntry, readArtifactPage: ReadArtifactPage, readHistoryEvent: ReadHistoryEvent, limit: number, { startByte = 0, sourcePage = false } = {},
): Promise<{ row: AuditSourceItem; truncated: boolean }> {
  const identity = sourceIdentity(source);
  let projection: TextProjection;
  if (source.kind === "checklist") {
    const { requirement, conclusion } = source;
    const limitations = conclusion === null ? ["missing_checklist_result"] : [];
    if (sourcePage) {
      const redactor = auditRedactor(limit, startByte);
      redactor.write("要求\n");
      redactor.write(requirement);
      if (conclusion !== null) {
        redactor.write("\n结论\n");
        redactor.write(conclusion);
      }
      const { text, redacted, truncated } = redactor.finish();
      if (redacted) limitations.push("redacted");
      projection = { text, limitations, truncated };
    } else {
      const requirementText = redactAuditText(requirement, limit);
      const conclusionText = conclusion === null ? null : redactAuditText(conclusion, limit);
      const text = JSON.stringify({ requirement: requirementText.text, conclusion: conclusionText?.text ?? null });
      const truncated = requirementText.truncated || conclusionText?.truncated === true || Buffer.byteLength(text, "utf8") > limit;
      if (requirementText.redacted || conclusionText?.redacted) limitations.push("redacted");
      projection = { text, limitations, truncated };
    }
  } else if (source.kind === "history") {
    projection = historyProjection(await readHistoryEvent(source), limit, startByte);
  } else if (source.availability) {
    return { row: { ...identity, availability: source.availability, limitations: [source.availability], text: null }, truncated: false };
  } else {
    const collector = source.textPayload ? auditTextCollector(limit, source.mediaType, startByte) : undefined;
    try {
      for await (const bytes of verifyAuditArtifact(source, readArtifactPage, { preserveUnavailable: sourcePage })) collector?.write(bytes);
    } catch (error) {
      if (!sourcePage || !(error instanceof DomainError) || error.code !== "unavailable_host") throw error;
      return { row: { ...identity, availability: "unavailable", limitations: ["unavailable"], text: null }, truncated: false };
    }
    projection = collector ? artifactProjection(collector.finish()) : { text: null, limitations: ["non_text"], truncated: false };
  }
  const { truncated, ...display } = projection;
  return { row: { ...identity, ...display }, truncated };
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

function auditSummaryIdentity(source: ReviewAuditSource) {
  return "kind" in source ? { source, policyVersion: legacyPolicyVersion } as const : { source, policyVersion } as const;
}

/** Cursor identity commits to immutable input and policy. Displayed bytes have their own digest. */
export function auditSummaryDigest(source: ReviewAuditSource): string {
  return digest(auditSummaryIdentity(source));
}

function assemble(source: ReviewAuditSource, view: AuditSummary["view"], totalCount: number, rows: AuditSourceItem[]): AuditSummaryQuery {
  const body = { ...auditSummaryIdentity(source), inputBudgetBytes, view, totalCount, rows, omittedCount: totalCount - rows.length } as const;
  return { ...body, digest: auditSummaryDigest(source), projectionDigest: digest(body) };
}

const digestPlaceholder = `sha256:${"0".repeat(64)}`;
function fits(
  { source, totalCount }: Pick<AuditSummaryQuery, "source" | "totalCount">, view: AuditSummary["view"], rows: AuditSourceItem[],
  budget: number,
): boolean {
  return jsonBytes({
    ...auditSummaryIdentity(source), totalCount, inputBudgetBytes, view, rows, omittedCount: totalCount - rows.length,
    digest: digestPlaceholder, projectionDigest: digestPlaceholder,
  }) <= budget;
}

function shortProjection(row: AuditSourceItem, truncated: boolean): AuditSourceItem {
  if (row.text === null || !truncated && Buffer.byteLength(row.text, "utf8") <= summaryTextBytes) return row;
  const prefix = { text: "", truncated: false };
  appendAuditText(prefix, row.text, summaryTextBytes - 3);
  return { ...row, text: `${prefix.text}…`, limitations: [...row.limitations, "summary_excerpt"] };
}


function readCache(row: CachedSummary): AuditSummary {
  const value = parseJson(row.body);
  try { validateContract("ebAuditSummary", value); }
  catch { throw new DomainError("source_snapshot_changed", "持久审计摘要不符合严格合同"); }
  const summary = value as unknown as AuditSummary;
  const { digest: storedDigest, projectionDigest, ...body } = summary;
  if (summary.view === "paged" || storedDigest !== row.summary_digest || storedDigest !== auditSummaryDigest(summary.source) ||
      digest(body) !== projectionDigest || digest(summary) !== row.body_checksum ||
      summary.source.sourceReadSeq !== Number(row.source_read_seq) ||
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
  const preparing = "requestId" in input;
  if (preparing) await priorRequest(tx, principal, prepareOperation, input as EbReviewAuditSummaryPrepareRequest);
  const rows = await tx.sql.all<CachedSummary>(
    "SELECT source_read_seq,source_manifest_digest,summary_digest,body_checksum,body FROM eb_review_audit_summaries WHERE engagement_id=? AND review_case_id=? AND snapshot_revision=? AND policy_version=? LIMIT 2",
    principal.engagementId, input.reviewCaseId, input.snapshotRevision, policyVersion,
  );
  if (rows.length > 1) throw new DomainError("source_snapshot_changed", "审核摘要有多个冻结来源绑定");
  const cached = rows[0] && readCache(rows[0]);
  const manifest = await readFrozenReviewAuditManifest(tx, principal, input, cached?.source, !preparing);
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

export async function verifyArtifactWithoutProjection(source: ArtifactSource, read: ReadArtifactPage): Promise<void> {
  for await (const _page of verifyAuditArtifact(source, read)) { /* Verify all pages. */ }
}

export async function buildAuditSummary(state: AuditReadState, read: ReadArtifactPage, readHistory: ReadHistoryEvent): Promise<AuditSummaryQuery> {
  const { entries, source } = state.manifest;
  const artifacts = entries.filter(isArtifact);
  const cachedLimitations = new Map(state.cached?.rows.map(row => [row.ref, row.limitations]) ?? []);
  // Saved bytes are checked on load. Visible text always uses the current projector.
  const retainHistoricalGaps = (row: AuditSourceItem): AuditSourceItem => {
    if (!row.availability) return row;
    const previous = cachedLimitations.get(row.ref) ?? [];
    return { ...row, limitations: [...new Set([...previous.filter(item => item !== "expired" && item !== "unavailable"), ...row.limitations])] };
  };

  const header = { source, totalCount: entries.length };
  const mandatory: AuditSourceItem[] = [];
  for (const item of entries) {
    if (!item.mandatory) break;
    const { row, truncated } = await readAuditSourceProjection(item, read, readHistory, mandatoryBudgetBytes);
    mandatory.push(row);
    if (truncated || !fits(header, "summary", mandatory, mandatoryBudgetBytes)) {
      for (const artifact of artifacts) await verifyArtifactWithoutProjection(artifact, read);
      return assemble(source, "paged", entries.length, []);
    }
  }

  let fullRows: AuditSourceItem[] | undefined = [...mandatory];
  const summaryRows = [...mandatory];
  let summaryComplete = false;
  for (const item of entries.slice(mandatory.length)) {
    if (summaryComplete && !fullRows) {
      if (isArtifact(item)) await verifyArtifactWithoutProjection(item, read);
      continue;
    }
    const projected = await readAuditSourceProjection(item, read, readHistory, fullRows ? inputBudgetBytes : summaryTextBytes);
    const { truncated } = projected;
    const row = retainHistoricalGaps(projected.row);
    if (fullRows) {
      fullRows.push(row);
      if (truncated || !fits(header, "full", fullRows, inputBudgetBytes)) fullRows = undefined;
    }
    if (!summaryComplete) {
      summaryRows.push(shortProjection(row, truncated));
      if (!fits(header, "summary", summaryRows, inputBudgetBytes)) {
        summaryRows.pop();
        summaryComplete = true;
      }
    }
  }
  return fullRows
    ? assemble(source, "full", entries.length, fullRows)
    : assemble(source, "summary", entries.length, summaryRows);
}

export async function saveAuditSummary(
  tx: EbTransaction, principal: EbPrincipal, input: EbReviewAuditSummaryPrepareRequest, state: AuditReadState, summary: AuditSummaryQuery,
): Promise<AuditSummary> {
  if (summary.policyVersion !== policyVersion) throw new DomainError("source_snapshot_changed", "持久审计摘要缺少冻结提交序号");
  const prior = await priorRequest(tx, principal, prepareOperation, input);
  const current = state.cached ?? summary;
  if (prior) {
    if (prior.digest !== current.digest) throw new DomainError("source_snapshot_changed", "请求回执与已冻结摘要不符");
    tx.auditSuppressed = true;
  } else {
    const persist = current.view !== "paged";
    if (persist && !state.cached) {
      await tx.sql.run(
        "INSERT INTO eb_review_audit_summaries(engagement_id,review_case_id,snapshot_revision,source_manifest_digest,policy_version,source_read_seq,summary_digest,body_checksum,body) VALUES(?,?,?,?,?,?,?,?,?)",
        principal.engagementId, input.reviewCaseId, input.snapshotRevision, current.source.sourceManifestDigest, policyVersion,
        current.source.sourceReadSeq, current.digest, digest(current), canonicalJson(current),
      );
    }
    tx.auditSuppressed = !persist;
    // Store only the receipt's digest. Replay must recheck current visibility before releasing text.
    if (persist) await rememberRequest(tx, principal, prepareOperation, input, { digest: current.digest });
  }
  return summary;
}
