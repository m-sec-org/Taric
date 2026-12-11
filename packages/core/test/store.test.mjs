import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_VERSION } from "@taric/schemas";
import { AUTHORITY_SQL_SCHEMA_VERSION, AUTHORITY_SQL_TABLES, AuthorityStore, SqliteAuthorityDriver, uuidv7 } from "../dist/index.js";

test("store commits records, events and idempotent results", async () => {
  const store = new AuthorityStore();
  const record = { id: uuidv7(), engagement_id: uuidv7(), kind: "claim", proposition: "safe" };
  const first = (await store.commit(record, "L1", "once"));
  const second = (await store.commit(record, "L1", "once"));
  assert.deepEqual(second, first);
  assert.equal((await store.get(record.id)).trust_level, "L1");
  assert.equal((await store.verifyAudit()).valid, true);
  (await store.close());
});

test("ordinary recall excludes proposals and machine candidates unless requested", async () => {
  const store = new AuthorityStore();
  const engagement_id = uuidv7();
  (await store.commit({ id: uuidv7(), engagement_id, kind: "finding", title: "verified" }, "L2"));
  (await store.commit({ id: uuidv7(), engagement_id, kind: "claim", title: "candidate" }, "L1"));
  assert.equal((await store.list(engagement_id)).length, 1);
  assert.equal((await store.list(engagement_id, { includeCandidates: true })).length, 2);
  (await store.close());
});

test("SqliteAuthorityDriver rejects unbound legacy rows with conflict and rolls back cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "taric-node-sqlite-tenant-"));
  const dbPath = join(dir, "legacy-unbound.sqlite");
  try {
    const seed = new DatabaseSync(dbPath);
    try {
      seed.exec(AUTHORITY_SQL_TABLES);
      seed.prepare("INSERT INTO metadata(key,value) VALUES('schema_version',?),('storage_format',?)").run(SCHEMA_VERSION, AUTHORITY_SQL_SCHEMA_VERSION);
      seed.prepare(
        "INSERT INTO eb_assignments(assignment_id,job_id,engagement_id,scope_revision,deadline_at,task_manifest,control_revision,phase,revision) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(uuidv7(), uuidv7(), uuidv7(), "orphan-scope", new Date(Date.now() + 600000).toISOString(), "{}", 0, "executing", 1);
    } finally {
      seed.close();
    }
    const driver = new SqliteAuthorityDriver(dbPath);
    try {
      await assert.rejects(driver.ready, (error) => error?.code === "conflict");
    } finally {
      await driver.close();
    }
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const columns = verify.prepare("PRAGMA table_info(eb_assignments)").all().map((c) => c.name);
      assert.equal(columns.includes("tenant_id"), false);
      const trigger = verify.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='eb_assignments_tenant_nonempty'").get();
      assert.equal(trigger, undefined);
    } finally {
      verify.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
