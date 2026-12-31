import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { AUTHORITY_SQL_SCHEMA_VERSION, AUTHORITY_SQL_TABLES } from "@taric/core";
import { SCHEMA_VERSION } from "@taric/schemas";
import * as driver from "../src/index.js";

const legacyFormat = "authority-sql/5+ez-buddy-lifecycle/9+ez-buddy-workbench/19";
const now = "2026-01-01T00:00:00.000Z";
const id = (suffix: number): string => `01234567-89ab-7abc-8000-${String(suffix).padStart(12, "0")}`;
const engagementId = id(1), assignmentId = id(2), reportId = id(3), reviewCaseId = id(4), assemblyId = id(5);
const sessionId = "archive-session";
const historyRef = `history:${engagementId}:${sessionId}:main:1`;
const sha256 = (value: string): string => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const canonical = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
};
const historyBody = '{"text":"Synthetic operator note"}';
const historyHash = sha256(historyBody);
const taskManifest = {
  title: "Check report", objective: "Verify documentation", acceptanceCriteria: ["Documentation exists"],
  coverageManifestRef: id(6), coverageCellRefs: [id(7)], sourceRefs: [], credentialRefs: [],
};
const solverFence = { workItemId: id(8), runId: id(9), attemptId: id(10), generation: 1, owner: "fixture", managerEpoch: 1 };
const snapshot = {
  version: "eb.review.snapshot/1", reviewCaseId, snapshotRevision: 1, assignmentId, reportId, reportRevision: 1,
  solverFence, fenceHash: sha256(canonical(solverFence)), solverSession: sessionId,
  taskManifest, taskManifestHash: sha256(canonical(taskManifest)), reportArtifactRef: "local-report", payloadHash: sha256("report payload"),
  contentHash: sha256("report"), criteria: [], checklistResults: [], missingChecklistItems: [], reviewItems: [], evidence: [],
  historyWatermark: { sessionId, branchId: "main", throughSequence: 1 }, historyHeadHash: historyHash,
  historySegments: [{ sequence: 1, ref: historyRef, hash: historyHash, previousHash: null }],
  coverageManifestRef: id(6), coverageCellRefs: [id(7)],
};
const snapshotHash = sha256(canonical(snapshot));
const snapshotBody = canonical({ ...snapshot, snapshotHash });

function insertFreeze(db: Database, identity: Record<string, unknown> = {}, commitSeq = 1): void {
  const payload = { engagement_id: engagementId, actor_id: "fixture", ...identity };
  const event_id = id(20 + commitSeq);
  const eventType = "eb.review.freeze";
  const prev_hash = (db.query("SELECT hash FROM events ORDER BY commit_seq DESC LIMIT 1").get() as { hash: string } | null)?.hash ?? null;
  const hash = sha256(JSON.stringify({ event_id, eventType, subjectId: engagementId, payload, prev_hash, created_at: now }));
  db.query("INSERT INTO events VALUES(?,?,?,?,?,?,?,?)").run(commitSeq, event_id, eventType, engagementId, JSON.stringify(payload), prev_hash, hash, now);
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function fixture(): { db: Database; sourcePath: string; destinationPath: string } {
  const directory = mkdtempSync(join(tmpdir(), "taric-legacy-authority-"));
  const sourcePath = join(directory, "source.sqlite");
  const destinationPath = join(directory, "copy.sqlite");
  const db = new Database(sourcePath);
  cleanup.push(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(AUTHORITY_SQL_TABLES);
  db.exec(`
    ALTER TABLE eb_provider_requests DROP COLUMN token_meter_digest;
    DROP TABLE eb_history_segments;
    DROP TABLE eb_history_heads;
    CREATE TABLE eb_history_segments (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, sequence INTEGER NOT NULL, branch_id TEXT NOT NULL CHECK(branch_id='main'), content_ref TEXT NOT NULL, content_hash TEXT NOT NULL, previous_hash TEXT, body TEXT NOT NULL, PRIMARY KEY(engagement_id,session_id,branch_id,sequence));
    CREATE TABLE eb_history_heads (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, branch_id TEXT NOT NULL CHECK(branch_id='main'), sequence INTEGER NOT NULL DEFAULT 0, head_hash TEXT, PRIMARY KEY(engagement_id,session_id,branch_id));
  `);
  const newTables = [
    "eb_leads", "eb_lead_revisions", "eb_legacy_review_snapshots", "eb_review_audit_summaries", "eb_review_observation_revisions",
    "eb_run_relays", "eb_state_fold_state", "eb_state_fold_nodes", "eb_state_fold_summaries", "eb_state_fold_generations", "eb_state_fold_seals",
    "eb_history_sessions", "eb_history_branches", "eb_history_compactions", "eb_summary_manifests", "eb_history_recall_dispositions",
  ];
  for (const table of newTables) db.exec(`DROP TABLE IF EXISTS ${table}`);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
  db.query("INSERT INTO metadata VALUES('schema_version',?),('storage_format',?),('display_sequence','1'),('indexed_seq','0')").run(SCHEMA_VERSION, legacyFormat);
  db.query("INSERT INTO records VALUES(?,?,'engagement','L2',1,NULL,'{}',?,?)").run(engagementId, engagementId, now, now);
  db.query("INSERT INTO artifact_sessions VALUES(?,?,?,'archive-binding',?,'run-bound',?,?,1,'fixture')").run(engagementId, sessionId, join(directory, "content"), now, solverFence.runId, solverFence.attemptId);
  db.query("INSERT INTO eb_history_segments VALUES(?,?,1,'main',?,?,NULL,?)").run(engagementId, sessionId, historyRef, historyHash, historyBody);
  db.query("INSERT INTO eb_history_heads VALUES(?,?,'main',1,?)").run(engagementId, sessionId, historyHash);
  db.query("INSERT INTO eb_review_cases VALUES(?,?,?,?,1,?,'awaiting_audit',1,?,?)").run(reviewCaseId, engagementId, assignmentId, reportId, assemblyId, snapshotHash, snapshotBody);
  db.query("INSERT INTO eb_review_snapshot_revisions VALUES(?,1,?,?)").run(reviewCaseId, snapshotBody, snapshotHash);
  db.query("INSERT INTO eb_reports VALUES(?,?,'report-request',?,1,'final',?,?,?,?,?,?)").run(reportId, engagementId, assignmentId, snapshot.payloadHash, snapshot.reportArtifactRef, solverFence.runId, solverFence.attemptId, sessionId, "{}");
  db.query("INSERT INTO eb_authority_requests VALUES(?,'legacy-freeze','eb.review.freeze','fixture','request',?)").run(
    engagementId, canonical({ reviewCaseId, snapshotRevision: 1, snapshotHash, phase: "awaiting_audit" }),
  );
  insertFreeze(db);
  return { db, sourcePath, destinationPath };
}

function metadata(db: Database, key: string): unknown {
  return db.query("SELECT value FROM metadata WHERE key=?").get(key);
}

test("publishes a current archive from committed WAL and preserves the source and artifact root", async () => {
  const { db, sourcePath, destinationPath } = fixture();
  const before = readFileSync(sourcePath);
  expect(driver.inspectLegacyAuthority(sourcePath)).toMatchObject({
    storageFormat: legacyFormat, readSeq: 1, engagementCount: 1, reviewSnapshotCount: 1, freezeGapCount: 1, blockers: [], eligible: true,
  });
  expect(driver.migrateLegacyAuthority({ sourcePath, destinationPath })).toMatchObject({
    storageFormat: AUTHORITY_SQL_SCHEMA_VERSION, sourceStorageFormat: legacyFormat, readSeq: 1, freezeGapCount: 1,
  });
  expect(readFileSync(sourcePath)).toEqual(before);
  expect(metadata(db, "storage_format")).toEqual({ value: legacyFormat });
  expect(metadata(db, "legacy_authority_read_only")).toBeNull();
  expect(driver.isMigratedLegacyAuthority(sourcePath)).toBe(false);
  expect(driver.isMigratedLegacyAuthority(destinationPath)).toBe(true);
  const copy = new Database(destinationPath, { readonly: true });
  try {
    expect(copy.query("SELECT root FROM artifact_sessions").get()).toEqual(db.query("SELECT root FROM artifact_sessions").get());
    expect(copy.query("SELECT body,content_hash,previous_hash,content_ref,event_id,parent_event_id FROM eb_history_segments").get()).toEqual({
      body: historyBody, content_hash: historyHash, previous_hash: null, content_ref: historyRef, event_id: historyRef, parent_event_id: null,
    });
    expect(copy.query("SELECT sequence,head_hash,durable_head FROM eb_history_heads").get()).toEqual({ sequence: 1, head_hash: historyHash, durable_head: historyRef });
    expect(copy.query("SELECT snapshot_revision,snapshot_hash,verified_at_read_seq FROM eb_legacy_review_snapshots").get()).toEqual({ snapshot_revision: 1, snapshot_hash: snapshotHash, verified_at_read_seq: 1 });
    expect(copy.query("SELECT token_meter_digest FROM eb_provider_requests").all()).toEqual([]);
    // 迁移后 events 新增 tenant_id 列（B3-6 全表多租户）：原列逐行保留，审计事件绑定到迁移租户。
    const eventColumns = "commit_seq,event_id,event_type,subject_id,payload,prev_hash,hash,created_at";
    expect(copy.query(`SELECT ${eventColumns} FROM events ORDER BY commit_seq`).all()).toEqual(db.query(`SELECT ${eventColumns} FROM events ORDER BY commit_seq`).all());
    expect(copy.query("SELECT DISTINCT tenant_id FROM events").all()).toEqual([{ tenant_id: "local-single-tenant" }]);
  } finally { copy.close(); }
  const reader = new driver.BunSqliteAuthorityDriver(destinationPath, { readonly: true });
  try {
    await reader.ready;
    expect(await reader.get("SELECT count(*) AS count FROM eb_review_cases")).toEqual({ count: 1 });
    await expect(reader.run("DELETE FROM eb_review_cases")).rejects.toThrow();
  } finally { await reader.close(); }
  const normalDriver = new driver.BunSqliteAuthorityDriver(destinationPath);
  try { await expect(normalDriver.ready).rejects.toMatchObject({ code: "authorization_error" }); }
  finally { await normalDriver.close(); }
});

test("preserves an existing destination byte for byte", () => {
  const { sourcePath, destinationPath } = fixture();
  writeFileSync(destinationPath, "existing");
  expect(() => driver.migrateLegacyAuthority({ sourcePath, destinationPath })).toThrow("migration destination already exists");
  expect(readFileSync(destinationPath, "utf8")).toBe("existing");
});

test.each([
  ["pending_artifact_uploads", `INSERT INTO artifact_uploads VALUES('upload', '${engagementId}', '${sessionId}', '{}', '${now}')`],
  ["pending_jobs", `INSERT INTO eb_jobs(job_id,engagement_id,work_item_id,kind,input_digest,input_body,active_run_ref,next_attempt_at,result_ref,budget_body,status) VALUES('job','${engagementId}','work','planner','hash','{}',NULL,NULL,NULL,'{}','queued')`],
  ["pending_effects", `INSERT INTO eb_runtime_effects(effect_id,engagement_id,run_id,attempt_id,fence_body,kind,status,manager_epoch,request_revision,identity_body,identity_hash,idempotency_key) VALUES('effect','${engagementId}','run','attempt','{}','stop','requested',1,1,'{}','hash','key')`],
  ["invalid_history_head", "UPDATE eb_history_heads SET head_hash='changed'"],
  ["invalid_history_segment", `UPDATE eb_history_segments SET body='{"text": "Synthetic operator note"}'`],
  ["invalid_event_chain", "UPDATE events SET hash='changed'"],
  ["invalid_review_snapshot", "UPDATE eb_review_snapshot_revisions SET snapshot_hash='changed'"],
  ["unverified_freeze_gap", "DELETE FROM eb_authority_requests"],
  ["unverified_freeze_gap", "DELETE FROM events"],
])("blocks %s before publishing a copy", (code, sql) => {
  const { db, sourcePath, destinationPath } = fixture();
  db.exec(sql);
  expect(driver.inspectLegacyAuthority(sourcePath)).toMatchObject({ eligible: false, blockers: expect.arrayContaining([{ code, count: 1 }]) });
  expect(() => driver.migrateLegacyAuthority({ sourcePath, destinationPath })).toThrow();
  expect(existsSync(destinationPath)).toBe(false);
  expect(metadata(db, "storage_format")).toEqual({ value: legacyFormat });
});

test("preserves a native freeze identity without adding legacy provenance", () => {
  const { db, sourcePath, destinationPath } = fixture();
  db.exec("DELETE FROM events");
  insertFreeze(db, { reviewCaseId, snapshotRevision: 1, snapshotHash });
  expect(driver.migrateLegacyAuthority({ sourcePath, destinationPath })).toMatchObject({ freezeGapCount: 0 });
  const copy = new Database(destinationPath, { readonly: true });
  try { expect(copy.query("SELECT * FROM eb_legacy_review_snapshots").all()).toEqual([]); }
  finally { copy.close(); }
});

test("retains a stored fragment beyond a history gap without advancing its head", () => {
  const { db, sourcePath, destinationPath } = fixture();
  const thirdRef = `history:${engagementId}:${sessionId}:main:3`;
  db.query("INSERT INTO eb_history_segments VALUES(?,?,3,'main',?,?,?,?)").run(
    engagementId, sessionId, thirdRef, historyHash, sha256("missing predecessor"), historyBody,
  );
  expect(driver.inspectLegacyAuthority(sourcePath)).toMatchObject({ eligible: true, historyGapCount: 1 });
  expect(driver.migrateLegacyAuthority({ sourcePath, destinationPath })).toMatchObject({ historyGapCount: 1 });
  const copy = new Database(destinationPath, { readonly: true });
  try {
    expect(copy.query("SELECT sequence, durable_head FROM eb_history_heads").get()).toEqual({ sequence: 1, durable_head: historyRef });
    expect(copy.query("SELECT content_ref, parent_event_id FROM eb_history_segments WHERE sequence=3").get()).toEqual({ content_ref: thirdRef, parent_event_id: null });
  } finally { copy.close(); }
});

test("rejects a conflicting tagged freeze even when an untagged event and receipt exist", () => {
  const { db, sourcePath, destinationPath } = fixture();
  insertFreeze(db, { reviewCaseId, snapshotRevision: 1, snapshotHash: sha256("conflict") }, 2);
  expect(driver.inspectLegacyAuthority(sourcePath)).toMatchObject({ eligible: false, blockers: expect.arrayContaining([{ code: "invalid_freeze_event", count: 1 }]) });
  expect(() => driver.migrateLegacyAuthority({ sourcePath, destinationPath })).toThrow();
  expect(existsSync(destinationPath)).toBe(false);
});
