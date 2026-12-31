import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { AUTHORITY_SQL_INDEXES, AUTHORITY_SQL_SCHEMA_VERSION, AUTHORITY_SQL_TABLES, assertSqliteTenantBindingsComplete, canonicalEbJson, compileSchema, ContractValidationError, digestEbJson, sqliteTenantLayoutStatements } from "@taric/core";
import { coreSchema, SCHEMA_VERSION, type EbReviewSnapshot, type JsonObject } from "@taric/schemas";

const LEGACY_FORMAT = "authority-sql/5+ez-buddy-lifecycle/9+ez-buddy-workbench/19";
const READ_ONLY_MARKER = "legacy_authority_read_only";
const snapshotSchema = compileSchema({ $defs: coreSchema.$defs, $ref: "#/$defs/ebReviewSnapshot" });

export type LegacyAuthorityBlocker = { code: string; count: number };
export type LegacyAuthorityInspection = {
  schemaVersion: string;
  storageFormat: string;
  readSeq: number;
  engagementCount: number;
  reviewSnapshotCount: number;
  freezeGapCount: number;
  historyGapCount: number;
  blockers: LegacyAuthorityBlocker[];
  eligible: boolean;
};
export type LegacyAuthorityMigration = Pick<LegacyAuthorityInspection, "storageFormat" | "readSeq" | "engagementCount" | "reviewSnapshotCount" | "freezeGapCount" | "historyGapCount"> & {
  sourcePath: string;
  destinationPath: string;
  sourceStorageFormat: string;
};

type EventRow = { commit_seq: number; event_id: string; event_type: string; subject_id: string | null; payload: string; prev_hash: string | null; hash: string; created_at: string };
type HistoryHead = { engagement_id: string; session_id: string; branch_id: string; sequence: number; head_hash: string | null; work_run_id: string | null; binding: string | null };
type HistorySegment = { engagement_id: string; session_id: string; branch_id: string; sequence: number; content_ref: string; content_hash: string; previous_hash: string | null; body: string };
type ReviewCase = { engagement_id: string; review_case_id: string; assignment_id: string; report_id: string; report_revision: number; snapshot_revision: number; snapshot_hash: string | null; snapshot_body: string | null };
type SnapshotRevision = { review_case_id: string; revision: number; snapshot_hash: string; body: string };
type ReportLink = { engagement_id: string; assignment_id: string; submission_kind: string; payload_hash: string; report_artifact_ref: string; run_id: string; attempt_id: string; session_id: string };
type Check = (code: string, count?: number) => void;
type Verification = { inspection: LegacyAuthorityInspection; gaps: Array<SnapshotRevision & { engagement_id: string }> };

function object(body: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(body);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
  } catch { }
  return undefined;
}

function digestBytes(value: string): string {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function table(db: Database, name: string): boolean {
  return Boolean(db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
}

function metadata(db: Database, key: string): string {
  return db.query<{ value: string }, [string]>("SELECT value FROM metadata WHERE key=?").get(key)?.value ?? "";
}

function sourceDatabase(databasePath: string): Database {
  if (!databasePath.trim() || !statSync(databasePath).isFile()) throw new ContractValidationError("invalid_input", "source must be an existing SQLite file");
  return new Database(resolve(databasePath), { readonly: true, strict: true });
}

const pendingChecks = [
  ["pending_runs", "work_runs WHERE status NOT IN ('completed','failed','cancelled','lost')"],
  ["pending_attempts", "attempts WHERE status NOT IN ('completed','failed','cancelled','lost')"],
  ["pending_work_items", "records WHERE kind='work_item' AND COALESCE(json_extract(body,'$.status'),'') NOT IN ('completed','failed','cancelled','lost')"],
  ["pending_jobs", "eb_jobs WHERE status NOT IN ('completed','failed','cancelled') OR active_run_ref IS NOT NULL OR next_attempt_at IS NOT NULL"],
  ["pending_effects", "eb_runtime_effects WHERE status NOT IN ('applied','failed')"],
  ["pending_actions", "action_intents WHERE status NOT IN ('denied','executed','failed','late_result_quarantine')"],
  ["pending_reviewers", "eb_reviewer_executions WHERE status NOT IN ('completed','cancelled')"],
  ["pending_providers", "eb_provider_requests WHERE status NOT IN ('completed','error')"],
  ["pending_provider_reservations", "eb_provider_budget_accounts WHERE reserved_tokens<>0 OR reserved_bytes<>0 OR reserved_cost_micros<>0"],
  ["pending_candidate_consumers", "eb_candidates WHERE consumer_state IN ('pending','running') AND queue='execution'"],
  ["pending_planner_jobs", "eb_planner_schedule WHERE pending_job_id IS NOT NULL"],
  ["pending_recovery_deliveries", "eb_recovery_deliveries WHERE result_body IS NULL"],
  ["pending_artifact_uploads", "artifact_uploads"],
  ["pending_artifact_publications", "artifact_publications WHERE phase NOT IN ('committed','quarantined')"],
] as const;

function verifyEvents(db: Database, block: Check) {
  let readSeq = 0;
  let previous: string | null = null;
  const tagged = new Map<string, string>();
  const untagged = new Map<string, number>();
  for (const row of db.query<EventRow, []>("SELECT * FROM events ORDER BY commit_seq").iterate()) {
    const payload = object(row.payload);
    const expected = digestBytes(JSON.stringify({
      event_id: row.event_id, eventType: row.event_type, subjectId: row.subject_id ?? undefined,
      payload, prev_hash: row.prev_hash, created_at: row.created_at,
    }));
    if (!payload || row.commit_seq !== readSeq + 1 || row.prev_hash !== previous || row.hash !== expected) block("invalid_event_chain");
    readSeq = row.commit_seq;
    previous = row.hash;
    if (row.event_type !== "eb.review.freeze" || !payload) continue;
    const engagementId = row.subject_id;
    if (!engagementId || payload.engagement_id !== engagementId) { block("invalid_freeze_event"); continue; }
    const { reviewCaseId, snapshotRevision, snapshotHash } = payload;
    if (reviewCaseId === undefined && snapshotRevision === undefined && snapshotHash === undefined) {
      untagged.set(engagementId, (untagged.get(engagementId) ?? 0) + 1);
      continue;
    }
    if (typeof reviewCaseId !== "string" || typeof snapshotRevision !== "number" || !Number.isSafeInteger(snapshotRevision) ||
        snapshotRevision < 1 || typeof snapshotHash !== "string") { block("invalid_freeze_event"); continue; }
    const key = JSON.stringify([engagementId, reviewCaseId, snapshotRevision]);
    if (tagged.has(key)) block("invalid_freeze_event");
    tagged.set(key, snapshotHash);
  }
  return { readSeq, tagged, untagged };
}

function verifyHistory(db: Database, block: Check): number {
  const heads = db.query<HistoryHead, []>(`SELECT h.*, a.work_run_id, a.binding_id AS binding FROM eb_history_heads h
    LEFT JOIN artifact_sessions a ON a.engagement_id=h.engagement_id AND a.session_id=h.session_id`);
  const segments = db.query<HistorySegment, [string, string, string]>(`SELECT * FROM eb_history_segments
    WHERE engagement_id=? AND session_id=? AND branch_id=? ORDER BY sequence`);
  let gapCount = 0;
  for (const head of heads.iterate()) {
    let sequence = 0;
    let previous: string | null = null;
    let tailSequence = head.sequence;
    let tailHash = head.head_hash;
    if (head.branch_id !== "main" || head.binding === null || !Number.isSafeInteger(head.sequence) || head.sequence < 0) block("invalid_history_head");
    for (const row of segments.iterate(head.engagement_id, head.session_id, head.branch_id)) {
      const event = object(row.body);
      const ref = `history:${row.engagement_id}:${row.session_id}:main:${row.sequence}`;
      if (!event || row.body !== canonicalEbJson(event) || row.content_hash !== digestBytes(row.body) || row.content_ref !== ref) {
        block("invalid_history_segment");
      }
      if (row.sequence > head.sequence) {
        if (row.sequence === tailSequence + 1 && row.previous_hash !== tailHash) block("invalid_history_segment");
        if (row.sequence > tailSequence + 1) gapCount += 1;
        if (tailSequence === head.sequence && row.sequence === head.sequence + 1) block("invalid_history_head");
        tailSequence = row.sequence;
        tailHash = row.content_hash;
        continue;
      }
      if (row.sequence !== sequence + 1 || row.previous_hash !== previous) block("invalid_history_segment");
      sequence = row.sequence;
      previous = row.content_hash;
    }
    if (sequence !== head.sequence || previous !== head.head_hash) block("invalid_history_head");
  }
  block("invalid_history_head", rowCount(db, `eb_history_segments s WHERE NOT EXISTS (SELECT 1 FROM eb_history_heads h
    WHERE h.engagement_id=s.engagement_id AND h.session_id=s.session_id AND h.branch_id=s.branch_id)`));
  return gapCount;
}

function rowCount(db: Database, sql: string): number {
  return db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${sql}`).get()!.count;
}

function verifyReviews(db: Database, events: ReturnType<typeof verifyEvents>, block: Check): Verification["gaps"] {
  const receipts = new Map<string, string>();
  for (const row of db.query<{ engagement_id: string; result: string }, []>("SELECT engagement_id,result FROM eb_authority_requests WHERE operation='eb.review.freeze'").iterate()) {
    const receipt = object(row.result);
    if (!receipt || typeof receipt.reviewCaseId !== "string" || typeof receipt.snapshotRevision !== "number" ||
        !Number.isSafeInteger(receipt.snapshotRevision) || receipt.snapshotRevision < 1 ||
        typeof receipt.snapshotHash !== "string" || receipt.phase !== "awaiting_audit") { block("invalid_freeze_receipt"); continue; }
    const key = JSON.stringify([row.engagement_id, receipt.reviewCaseId, receipt.snapshotRevision]);
    if (receipts.has(key) && receipts.get(key) !== receipt.snapshotHash) block("invalid_freeze_receipt");
    receipts.set(key, receipt.snapshotHash);
  }
  const cases = db.query<ReviewCase, []>("SELECT * FROM eb_review_cases");
  const revisions = db.query<SnapshotRevision, [string]>("SELECT * FROM eb_review_snapshot_revisions WHERE review_case_id=? ORDER BY revision");
  const reportMatch = db.query<ReportLink, [string, number]>("SELECT * FROM eb_reports WHERE report_id=? AND report_revision=?");
  const segmentAt = db.query<HistorySegment, [string, string, number]>("SELECT * FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?");
  const gaps: Verification["gaps"] = [];
  for (const review of cases.iterate()) {
    let latest: SnapshotRevision | undefined;
    for (const row of revisions.iterate(review.review_case_id)) {
      const key = JSON.stringify([review.engagement_id, review.review_case_id, row.revision]);
      const previousRevision = latest?.revision ?? 0;
      latest = row;
      const snapshot = object(row.body);
      if (!snapshot || !snapshotSchema(snapshot) || row.body !== canonicalEbJson(snapshot) ||
          row.revision !== previousRevision + 1 || row.revision > review.snapshot_revision) { block("invalid_review_snapshot"); continue; }
      const { snapshotHash, ...body } = snapshot;
      const source = snapshot as unknown as EbReviewSnapshot;
      const report = reportMatch.get(review.report_id, review.report_revision);
      if (snapshotHash !== row.snapshot_hash || snapshotHash !== digestEbJson(body) ||
          source.reviewCaseId !== review.review_case_id || source.snapshotRevision !== row.revision || source.assignmentId !== review.assignment_id ||
          source.reportId !== review.report_id || source.reportRevision !== review.report_revision ||
          source.fenceHash !== digestEbJson(source.solverFence) || source.taskManifestHash !== digestEbJson(source.taskManifest) ||
          !report || report.engagement_id !== review.engagement_id || report.assignment_id !== review.assignment_id || report.submission_kind !== "final" ||
          report.payload_hash !== source.payloadHash || report.report_artifact_ref !== source.reportArtifactRef || report.session_id !== source.solverSession ||
          report.run_id !== source.solverFence.runId || report.attempt_id !== source.solverFence.attemptId ||
          source.historyWatermark.sessionId !== report.session_id || source.historyWatermark.throughSequence !== source.historySegments.length ||
          source.historyHeadHash !== (source.historySegments.at(-1)?.hash ?? null) ||
          source.historySegments.some((reference, index) => {
            const segment = segmentAt.get(review.engagement_id, report.session_id, index + 1);
            return !segment || reference.sequence !== segment.sequence || reference.ref !== segment.content_ref ||
              reference.hash !== segment.content_hash || reference.previousHash !== segment.previous_hash;
          })) { block("invalid_review_snapshot"); continue; }
      const tagged = events.tagged.get(key);
      if (tagged !== undefined) {
        if (tagged !== row.snapshot_hash) block("invalid_freeze_event");
        events.tagged.delete(key);
      } else {
        const remaining = events.untagged.get(review.engagement_id) ?? 0;
        if (remaining > 0 && receipts.get(key) === row.snapshot_hash) {
          gaps.push({ ...row, engagement_id: review.engagement_id });
          events.untagged.set(review.engagement_id, remaining - 1);
        } else block("unverified_freeze_gap");
      }
      receipts.delete(key);
    }
    if (review.snapshot_revision !== (latest?.revision ?? 0) || review.snapshot_hash !== (latest?.snapshot_hash ?? null) ||
        review.snapshot_body !== (latest?.body ?? null)) block("invalid_review_head");
  }
  block("invalid_review_snapshot", rowCount(db, "eb_review_snapshot_revisions s WHERE NOT EXISTS (SELECT 1 FROM eb_review_cases c WHERE c.review_case_id=s.review_case_id)"));
  block("invalid_freeze_event", events.tagged.size);
  block("invalid_freeze_receipt", receipts.size);
  return gaps;
}

function inspect(db: Database): Verification {
  const blockers: LegacyAuthorityBlocker[] = [];
  const block: Check = (code, count = 1) => {
    if (count === 0) return;
    const existing = blockers.find(item => item.code === code);
    if (existing) existing.count += count;
    else blockers.push({ code, count });
  };
  const hasMetadata = table(db, "metadata");
  const schemaVersion = hasMetadata ? metadata(db, "schema_version") : "";
  const storageFormat = hasMetadata ? metadata(db, "storage_format") : "";
  const inspection: LegacyAuthorityInspection = {
    schemaVersion, storageFormat, readSeq: 0, engagementCount: 0, reviewSnapshotCount: 0, freezeGapCount: 0, historyGapCount: 0, blockers, eligible: false,
  };
  if (schemaVersion !== SCHEMA_VERSION || storageFormat !== LEGACY_FORMAT) {
    block("unsupported_legacy_format");
    return { inspection, gaps: [] };
  }
  const quickCheck = db.query<{ quick_check: string }, []>("PRAGMA quick_check(1)").get();
  if (quickCheck?.quick_check !== "ok") {
    block("invalid_sqlite_integrity");
    return { inspection, gaps: [] };
  }
  const providerColumns = db.query<{ name: string }, []>("PRAGMA table_info(eb_provider_requests)").all();
  const historyColumns = db.query<{ name: string }, []>("PRAGMA table_info(eb_history_segments)").all();
  const historyHeadColumns = db.query<{ name: string }, []>("PRAGMA table_info(eb_history_heads)").all();
  if (providerColumns.some(column => column.name === "token_meter_digest") ||
      historyColumns.length !== 8 || historyHeadColumns.length !== 5 ||
      metadata(db, READ_ONLY_MARKER) || table(db, "eb_legacy_review_snapshots")) {
    block("invalid_legacy_layout");
    return { inspection, gaps: [] };
  }
  for (const [code, query] of pendingChecks) block(code, rowCount(db, query));
  const events = verifyEvents(db, block);
  const historyGapCount = verifyHistory(db, block);
  const gaps = verifyReviews(db, events, block);
  Object.assign(inspection, {
    readSeq: events.readSeq,
    engagementCount: rowCount(db, "records WHERE kind='engagement'"),
    reviewSnapshotCount: rowCount(db, "eb_review_snapshot_revisions"),
    freezeGapCount: gaps.length,
    historyGapCount,
    eligible: blockers.length === 0,
  });
  return { inspection, gaps };
}

export function inspectLegacyAuthority(databasePath: string): LegacyAuthorityInspection {
  const db = sourceDatabase(databasePath);
  try { return db.transaction(() => inspect(db).inspection)(); }
  finally { db.close(); }
}

export function isMigratedLegacyAuthority(databasePath: string): boolean {
  try { if (!statSync(databasePath).isFile()) return false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const db = sourceDatabase(databasePath);
  try {
    return table(db, "metadata") && metadata(db, "schema_version") === SCHEMA_VERSION &&
      metadata(db, "storage_format") === AUTHORITY_SQL_SCHEMA_VERSION && metadata(db, READ_ONLY_MARKER) === "1";
  } finally { db.close(); }
}

function rebuildHistory(db: Database): void {
  const heads = db.query<HistoryHead, []>(`SELECT h.*, a.work_run_id, a.binding_id AS binding FROM legacy_history_heads h
    JOIN artifact_sessions a ON a.engagement_id=h.engagement_id AND a.session_id=h.session_id`);
  const segments = db.query<HistorySegment, [string, string]>("SELECT * FROM legacy_history_segments WHERE engagement_id=? AND session_id=? ORDER BY sequence");
  const putSession = db.query("INSERT INTO eb_history_sessions(engagement_id,session_id,work_run_id,body) VALUES(?,?,?,?)");
  const putBranch = db.query("INSERT INTO eb_history_branches(engagement_id,session_id,branch_id,body) VALUES(?,?,'main',?)");
  const putHead = db.query("INSERT INTO eb_history_heads(engagement_id,session_id,branch_id,sequence,head_hash,durable_head) VALUES(?,?,'main',?,?,?)");
  const putSegment = db.query(`INSERT INTO eb_history_segments(engagement_id,session_id,sequence,branch_id,event_id,parent_event_id,content_ref,content_hash,previous_hash,descriptor_digest,body)
    VALUES(?,?,?,'main',?,?,?,?,?,?,?)`);
  for (const { engagement_id, session_id, work_run_id, sequence, head_hash } of heads.iterate()) {
    putSession.run(engagement_id, session_id, work_run_id, '{"fence":null}');
    putBranch.run(engagement_id, session_id, '{"active":true}');
    let previous: HistorySegment | undefined;
    let durableHead: string | null = null;
    for (const row of segments.iterate(engagement_id, session_id)) {
      const descriptor = digestEbJson({ ref: row.content_ref, event: object(row.body)! });
      const parent = previous && previous.sequence === row.sequence - 1 ? previous.content_ref : null;
      putSegment.run(engagement_id, session_id, row.sequence, row.content_ref, parent, row.content_ref, row.content_hash, row.previous_hash, descriptor, row.body);
      if (row.sequence === sequence) durableHead = row.content_ref;
      previous = row;
    }
    putHead.run(engagement_id, session_id, sequence, head_hash, durableHead);
  }
  db.exec("DROP TABLE legacy_history_segments; DROP TABLE legacy_history_heads;");
}

function migrateCopy(db: Database): LegacyAuthorityInspection {
  const { inspection, gaps } = inspect(db);
  if (!inspection.eligible) throw new ContractValidationError("conflict", `legacy authority migration blocked: ${inspection.blockers.map(({ code, count }) => `${code} (${count})`).join(", ")}`);
  db.exec(`ALTER TABLE eb_provider_requests ADD COLUMN token_meter_digest TEXT;
    ALTER TABLE eb_history_segments RENAME TO legacy_history_segments;
    ALTER TABLE eb_history_heads RENAME TO legacy_history_heads;`);
  db.exec(AUTHORITY_SQL_TABLES);
  const recoveryColumns = db.prepare("PRAGMA table_info(eb_manager_recovery_snapshots)").all() as Array<{ name: string }>;
  if (!recoveryColumns.some((column) => column.name === "fingerprint")) db.exec("ALTER TABLE eb_manager_recovery_snapshots ADD COLUMN fingerprint TEXT");
  if (!recoveryColumns.some((column) => column.name === "change_token")) db.exec("ALTER TABLE eb_manager_recovery_snapshots ADD COLUMN change_token TEXT NULL");
  if (!recoveryColumns.some((column) => column.name === "items_pruned")) db.exec("ALTER TABLE eb_manager_recovery_snapshots ADD COLUMN items_pruned INTEGER NOT NULL DEFAULT 0");
  const contextRevisionColumns = db.prepare("PRAGMA table_info(eb_context_revisions)").all() as Array<{ name: string }>;
  if (!contextRevisionColumns.some((column) => column.name === "body_compressed")) db.exec("ALTER TABLE eb_context_revisions ADD COLUMN body_compressed BLOB NULL");
  if (!contextRevisionColumns.some((column) => column.name === "storage_encoding")) db.exec("ALTER TABLE eb_context_revisions ADD COLUMN storage_encoding TEXT NOT NULL DEFAULT 'identity'");
  if (!contextRevisionColumns.some((column) => column.name === "chain_digest")) db.exec("ALTER TABLE eb_context_revisions ADD COLUMN chain_digest TEXT NULL");
  const jobHoldReasonColumns = db.prepare("PRAGMA table_info(eb_jobs)").all() as Array<{ name: string }>;
  if (!jobHoldReasonColumns.some((column) => column.name === "hold_reason")) db.exec("ALTER TABLE eb_jobs ADD COLUMN hold_reason TEXT NULL");
  const auditObsColumns = db.prepare("PRAGMA table_info(eb_audit_observations)").all() as Array<{ name: string }>;
  if (!auditObsColumns.some((column) => column.name === "model_profile_ref")) db.exec("ALTER TABLE eb_audit_observations ADD COLUMN model_profile_ref TEXT");
  rebuildHistory(db);
  db.exec(AUTHORITY_SQL_INDEXES);
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS artifact_history_fts USING fts5(content_ref UNINDEXED, normalized_text, tokenize='unicode61')");
  const mark = db.query("INSERT INTO eb_legacy_review_snapshots(engagement_id,review_case_id,snapshot_revision,snapshot_hash,verified_at_read_seq) VALUES(?,?,?,?,?)");
  for (const gap of gaps) mark.run(gap.engagement_id, gap.review_case_id, gap.revision, gap.snapshot_hash, inspection.readSeq);
  db.query("INSERT INTO metadata(key,value) VALUES(?,'1')").run(READ_ONLY_MARKER);
  db.exec(`INSERT OR IGNORE INTO eb_tenants(tenant_id,body,created_at) VALUES('local-single-tenant','{"tenantId":"local-single-tenant"}',strftime('%Y-%m-%dT%H:%M:%fZ','now'));
INSERT OR IGNORE INTO eb_engagement_tenants(engagement_id,tenant_id) SELECT id,'local-single-tenant' FROM records WHERE kind='engagement';`);
  for (const statement of sqliteTenantLayoutStatements(table => (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name))) db.exec(statement);
  assertSqliteTenantBindingsComplete(table => Boolean(db.query(`SELECT 1 FROM ${table} WHERE tenant_id='' LIMIT 1`).get()));
  db.query("UPDATE metadata SET value=? WHERE key='storage_format'").run(AUTHORITY_SQL_SCHEMA_VERSION);
  return inspection;
}

function requireNewDestination(path: string): void {
  for (const entry of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    try { lstatSync(entry); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    throw new ContractValidationError("conflict", "migration destination already exists");
  }
}

export function migrateLegacyAuthority(paths: { sourcePath: string; destinationPath: string }): LegacyAuthorityMigration {
  if (!paths.destinationPath.trim()) throw new ContractValidationError("invalid_input", "migration destination is required");
  const sourcePath = resolve(paths.sourcePath);
  const destinationPath = resolve(paths.destinationPath);
  requireNewDestination(destinationPath);
  const staging = mkdtempSync(join(dirname(destinationPath), ".taric-migration-"));
  try {
    const copyPath = join(staging, "authority.sqlite");
    const source = sourceDatabase(sourcePath);
    // VACUUM INTO uses a SQLite read snapshot, including committed pages still in WAL.
    try { source.query("VACUUM INTO ?").run(copyPath); }
    finally { source.close(); }
    const copy = new Database(copyPath, { readwrite: true, strict: true });
    let inspection: LegacyAuthorityInspection;
    try {
      copy.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
      inspection = copy.transaction(() => migrateCopy(copy)).immediate();
    } finally { copy.close(); }
    requireNewDestination(destinationPath);
    // Publish a fully committed file atomically. linkSync fails if the destination won the race.
    linkSync(copyPath, destinationPath);
    const { readSeq, engagementCount, reviewSnapshotCount, freezeGapCount, historyGapCount } = inspection;
    return { sourcePath, destinationPath, sourceStorageFormat: inspection.storageFormat, storageFormat: AUTHORITY_SQL_SCHEMA_VERSION, readSeq, engagementCount, reviewSnapshotCount, freezeGapCount, historyGapCount };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
