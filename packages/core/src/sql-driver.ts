import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { uuidv7 } from "./identity.js";
import { SCHEMA_VERSION } from "@taric/schemas";
import { compatibilityDiagnosticDetails, ContractValidationError } from "./validation.js";
import { AUTHORITY_SQL_TABLES, AUTHORITY_SQL_INDEXES, AUTHORITY_SQL_INITIAL_METADATA, AUTHORITY_SQL_SCHEMA_VERSION, AUTHORITY_PG_METADATA_GUARD, AUTHORITY_PG_TENANT_LAYOUT, assertSqliteTenantBindingsComplete, missingAuditObservationsLayout, missingObserverAuditStateLayout, missingPlannerAuthorizationSelectionLayout, missingTenantLayout, PG_TENANT_SESSION_SETTING, sqliteTenantLayoutStatements } from "./sql-schema.js";
import { currentTenantContext } from "./ez-buddy/tenant.js";

/** Bun 运行时没有 node:sqlite 内置模块：延迟到构造 node 驱动时才加载，
 * 让本模块（以及整个 core barrel）可在注入第三方驱动的宿主中被导入。 */
let nodeSqliteModule: typeof import("node:sqlite") | undefined;
async function loadNodeSqlite(): Promise<typeof import("node:sqlite")> {
  return nodeSqliteModule ??= await import("node:sqlite");
}

export type SqlTransactionMode = "read" | "write";
export interface SqlRunResult { changes: number; lastInsertRowid?: number | bigint; }
/** Lightweight per-driver counters used by bounded diagnostics and benchmarks. */
export interface SqlMetrics {
  statements: number;
  rows_returned: number;
  rows_affected: number;
  queue_wait_ms: number;
  sql_elapsed_ms: number;
}
export type SqlMetricsSnapshot = Readonly<SqlMetrics>;
/** Core owns all transitions. Drivers own connections, clocks and SQL dialects. */
export interface AuthoritySqlDriver {
  readonly backend: "sqlite" | "postgresql";
  readonly filename: string;
  readonly authorityId: string;
  readonly ready: Promise<void>;
  get<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row | undefined>;
  all<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row[]>;
  run(sql: string, ...values: unknown[]): Promise<SqlRunResult>;
  exec(sql: string): Promise<void>;
  transaction<T>(mode: SqlTransactionMode, operation: () => T | Promise<T>): Promise<T>;
  now(): Promise<string>;
  dataVersion(): Promise<number | string>;
  jsonValue(column: string, field: string, type?: "text" | "number" | "boolean"): string;
  dateValue(expression: string): string;
  metrics(): SqlMetricsSnapshot;
  close(): Promise<void>;
}

function statementCount(sql: string): number {
  return Math.max(1, sql.split(";").map((part) => part.trim()).filter(Boolean).length);
}

class ConnectionQueue {
  private tail: Promise<void> = Promise.resolve();
  run<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
  drain(): Promise<void> { return this.tail; }
}
const sqliteQueues = new Map<string, ConnectionQueue>();
interface SqliteScope { driver: SqliteAuthorityDriver; mode: SqlTransactionMode; active: boolean; savepoints: { next: number }; children: ConnectionQueue; }
const sqliteScope = new AsyncLocalStorage<SqliteScope>();

export class SqliteAuthorityDriver implements AuthoritySqlDriver {
  readonly backend = "sqlite" as const;
  readonly filename: string;
  readonly authorityId: string;
  private db?: DatabaseSync;
  private readonly queue: ConnectionQueue;
  private readonly sqlMetrics: SqlMetrics = { statements: 0, rows_returned: 0, rows_affected: 0, queue_wait_ms: 0, sql_elapsed_ms: 0 };
  private initialization?: Promise<void>;
  private closed = false;
  constructor(filename = ":memory:") {
    this.filename = filename;
    this.authorityId = filename === ":memory:" ? `memory:${randomUUID()}` : `sqlite:${resolve(filename)}`;
    if (filename === ":memory:") this.queue = new ConnectionQueue();
    else {
      const key = resolve(filename);
      this.queue = sqliteQueues.get(key) ?? new ConnectionQueue();
      sqliteQueues.set(key, this.queue);
    }
  }
  get ready(): Promise<void> {
    return this.initialization ??= (async () => {
      const { DatabaseSync } = await loadNodeSqlite();
      const db = this.db = new DatabaseSync(this.filename);
      return this.queue.run(() => {
        const hasMetadata = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata'").get());
        const hasRecords = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'").get());
        const schema = hasMetadata ? db.prepare("SELECT value FROM metadata WHERE key='schema_version'").get() as { value?: string } | undefined : undefined;
        if ((hasMetadata || hasRecords) && schema?.value !== SCHEMA_VERSION) throw new ContractValidationError("unsupported_schema_version", "authority schema version is incompatible", compatibilityDiagnosticDetails({ backend: "sqlite", expected: { schema_version: SCHEMA_VERSION }, ...(schema?.value ? { observed: { schema_version: schema.value } } : {}), failed_marker: "metadata.schema_version" }));
        const storageFormat = hasMetadata ? db.prepare("SELECT value FROM metadata WHERE key='storage_format'").get() as { value?: string } | undefined : undefined;
        if (hasMetadata && storageFormat?.value !== AUTHORITY_SQL_SCHEMA_VERSION) throw new ContractValidationError("unsupported_schema_version", "authority storage format is incompatible", compatibilityDiagnosticDetails({ backend: "sqlite", expected: { storage_format: AUTHORITY_SQL_SCHEMA_VERSION }, ...(storageFormat?.value ? { observed: { storage_format: storageFormat.value } } : {}), failed_marker: "metadata.storage_format" }));
        const proposals = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposals'").get();
        if (proposals) {
          const columns = new Set((db.prepare("PRAGMA table_info(proposals)").all() as Array<{ name: string }>).map((column) => column.name));
          const required = ["expected_version", "target_id", "client_request_id", "canonical_id", "canonical_version"];
          const missing = required.filter((field) => !columns.has(field));
          if (missing.length) throw new ContractValidationError("unsupported_schema_version", "authority proposal identity format is incompatible", compatibilityDiagnosticDetails({ backend: "sqlite", expected: { proposal_identity: "v1" }, observed: { proposal_identity: "legacy" }, failed_marker: "proposals.identity", missing }));
        }
        db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec(AUTHORITY_SQL_TABLES);
          db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS artifact_history_fts USING fts5(content_ref UNINDEXED, normalized_text, tokenize='unicode61')");
          const columns = db.prepare("PRAGMA table_info(artifact_catalog)").all() as Array<{ name: string }>;
          if (!columns.some((column) => column.name === "media_type")) db.exec("ALTER TABLE artifact_catalog ADD COLUMN media_type TEXT");
          const recoveryColumns = db.prepare("PRAGMA table_info(eb_manager_recovery_snapshots)").all() as Array<{ name: string }>;
          if (!recoveryColumns.some((column) => column.name === "fingerprint")) db.exec("ALTER TABLE eb_manager_recovery_snapshots ADD COLUMN fingerprint TEXT");
          if (!recoveryColumns.some((column) => column.name === "change_token")) db.exec("ALTER TABLE eb_manager_recovery_snapshots ADD COLUMN change_token TEXT NULL");
          if (!recoveryColumns.some((column) => column.name === "items_pruned")) db.exec("ALTER TABLE eb_manager_recovery_snapshots ADD COLUMN items_pruned INTEGER NOT NULL DEFAULT 0");
          const contextRevisionColumns = db.prepare("PRAGMA table_info(eb_context_revisions)").all() as Array<{ name: string }>;
          if (!contextRevisionColumns.some((column) => column.name === "body_compressed")) db.exec("ALTER TABLE eb_context_revisions ADD COLUMN body_compressed BLOB NULL");
          if (!contextRevisionColumns.some((column) => column.name === "storage_encoding")) db.exec("ALTER TABLE eb_context_revisions ADD COLUMN storage_encoding TEXT NOT NULL DEFAULT 'identity'");
          if (!contextRevisionColumns.some((column) => column.name === "chain_digest")) db.exec("ALTER TABLE eb_context_revisions ADD COLUMN chain_digest TEXT NULL");
          const jobColumns = db.prepare("PRAGMA table_info(eb_jobs)").all() as Array<{ name: string }>;
          if (!jobColumns.some((column) => column.name === "hold_reason")) db.exec("ALTER TABLE eb_jobs ADD COLUMN hold_reason TEXT NULL");
          const auditObsColumns = db.prepare("PRAGMA table_info(eb_audit_observations)").all() as Array<{ name: string }>;
          if (!auditObsColumns.some((column) => column.name === "model_profile_ref")) db.exec("ALTER TABLE eb_audit_observations ADD COLUMN model_profile_ref TEXT");
          db.exec(AUTHORITY_SQL_INDEXES);
          for (const statement of sqliteTenantLayoutStatements(table => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name))) db.exec(statement);
          assertSqliteTenantBindingsComplete(table => Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE tenant_id='' LIMIT 1`).get()));
          for (const [key, value] of AUTHORITY_SQL_INITIAL_METADATA) db.prepare("INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING").run(key, value);
          db.exec("COMMIT");
        } catch (error) { db.exec("ROLLBACK"); throw error; }
      });
    })();
  }
  private async access<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.closed) throw new ContractValidationError("conflict", "authority store is closed");
    const scope = sqliteScope.getStore();
    if (scope?.driver === this && scope.active) {
      const started = performance.now();
      try { return await operation(); } finally { this.sqlMetrics.sql_elapsed_ms += performance.now() - started; }
    }
    await this.ready;
    const queued = performance.now();
    return this.queue.run(async () => {
      this.sqlMetrics.queue_wait_ms += performance.now() - queued;
      const started = performance.now();
      try { return await operation(); } finally { this.sqlMetrics.sql_elapsed_ms += performance.now() - started; }
    });
  }
  async get<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row | undefined> {
    return this.access(() => { this.sqlMetrics.statements += statementCount(sql); const row = this.db!.prepare(sql).get(...values as SQLInputValue[]) as Row | undefined; if (row) this.sqlMetrics.rows_returned++; return row; });
  }
  async all<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row[]> {
    return this.access(() => { this.sqlMetrics.statements += statementCount(sql); const rows = this.db!.prepare(sql).all(...values as SQLInputValue[]) as Row[]; this.sqlMetrics.rows_returned += rows.length; return rows; });
  }
  async run(sql: string, ...values: unknown[]): Promise<SqlRunResult> {
    return this.access(() => { this.sqlMetrics.statements += statementCount(sql); const result = this.db!.prepare(sql).run(...values as SQLInputValue[]); const changes = Number(result.changes); this.sqlMetrics.rows_affected += changes; return { changes, lastInsertRowid: result.lastInsertRowid }; });
  }
  async exec(sql: string): Promise<void> { await this.access(() => { this.sqlMetrics.statements += statementCount(sql); this.db!.exec(sql); }); }
  async transaction<T>(mode: SqlTransactionMode, operation: () => T | Promise<T>): Promise<T> {
    const parent = sqliteScope.getStore();
    if (parent?.driver === this && parent.active) {
      if (mode === "write" && parent.mode === "read") throw new ContractValidationError("conflict", "authority read transaction cannot become a write transaction");
      if (mode === "read") return operation();
      return parent.children.run(async () => {
        if (!parent.active) throw new ContractValidationError("conflict", "authority transaction scope is closed");
        const savepoint = `authority_nested_${parent.savepoints.next++}`;
        const child: SqliteScope = { ...parent, active: true, children: new ConnectionQueue() };
        this.db!.exec(`SAVEPOINT ${savepoint}`);
        try { const value = await sqliteScope.run(child, operation); await child.children.drain(); this.db!.exec(`RELEASE ${savepoint}`); return value; }
        catch (error) { await child.children.drain(); this.db!.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`); throw error; }
        finally { child.active = false; }
      });
    }
    await this.ready;
    const queued = performance.now();
    return this.queue.run(async () => {
      this.sqlMetrics.queue_wait_ms += performance.now() - queued;
      const scope: SqliteScope = { driver: this, mode, active: true, savepoints: { next: 0 }, children: new ConnectionQueue() };
      this.db!.exec(mode === "write" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
      try { const value = await sqliteScope.run(scope, operation); await scope.children.drain(); this.db!.exec("COMMIT"); return value; }
      catch (error) { await scope.children.drain(); this.db!.exec("ROLLBACK"); throw error; }
      finally { scope.active = false; }
    });
  }
  async now(): Promise<string> { return new Date().toISOString(); }
  async dataVersion(): Promise<string> {
    const version = Number((await this.get<{ data_version: number }>("PRAGMA data_version"))?.data_version ?? -1);
    const changes = Number((await this.get<{ total_changes: number }>("SELECT total_changes() AS total_changes"))?.total_changes ?? -1);
    return `${version}:${changes}`;
  }
  jsonValue(column: string, field: string): string { return `json_extract(${column},'$.${field}')`; }
  dateValue(expression: string): string { return `julianday(${expression})`; }
  metrics(): SqlMetricsSnapshot { return { ...this.sqlMetrics }; }
  async close(): Promise<void> { await this.queue.run(() => { if (!this.closed) { this.db?.close(); this.closed = true; } }); }
}

/** Operator-owned Pool/Client subset: Core never closes the supplied connection. */
export interface PostgresQueryResult<Row = Record<string, unknown>> { rows: Row[]; rowCount?: number | null; }
export interface PostgresQueryable {
  query<Row = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<PostgresQueryResult<Row>>;
  connect?: () => Promise<PostgresQueryable & { release?: () => void }>;
}
interface PostgresScope { driver: PostgresAuthorityDriver; client: PostgresQueryable; mode: SqlTransactionMode; active: boolean; savepoints: { next: number }; children: ConnectionQueue; queries: ConnectionQueue; }
const postgresScope = new AsyncLocalStorage<PostgresScope>();
const postgresClientQueues = new WeakMap<object, ConnectionQueue>();
export function quotePostgresSchema(schema: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(schema)) throw new ContractValidationError("validation_error", "invalid PostgreSQL schema name");
  return `"${schema}"`;
}
/** Only parameter markers are adapted; dialect expressions are explicit in Core. */
function postgresParameters(sql: string): string {
  let count = 0; let quoted = false;
  return sql.replace(/''|'|\?/g, (token) => {
    if (token === "''") return token;
    if (token === "'") { quoted = !quoted; return token; }
    return quoted ? token : `$${++count}`;
  });
}
function numericRows<Row>(result: PostgresQueryResult<Row>): PostgresQueryResult<Row> {
  return { ...result, rows: result.rows.map((value) => {
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeof item === "string" && /^(?:seq|count|distinct_count|next|version|generation|commit_seq|read_seq|committed_seq|projected_seq|indexed_seq|id|ordinal|byte_offset|byte_count|sequence|catalog_watermark|index_watermark|canonical_version)$/.test(key) && /^\d+$/.test(item) ? Number(item) : item])) as Row;
  }) };
}
export class PostgresAuthorityDriver implements AuthoritySqlDriver {
  readonly backend = "postgresql" as const;
  readonly filename = ":postgresql:";
  private identity?: string;
  readonly schema: string;
  private readonly quotedSchema: string;
  private readonly clientQueue?: ConnectionQueue;
  private readonly sqlMetrics: SqlMetrics = { statements: 0, rows_returned: 0, rows_affected: 0, queue_wait_ms: 0, sql_elapsed_ms: 0 };
  private initialization?: Promise<void>;
  private closed = false;
  private initialized = false;
  constructor(readonly queryable: PostgresQueryable, schema = "taric", private readonly migrateSchema = true) {
    this.schema = schema;
    this.quotedSchema = quotePostgresSchema(schema);
    const client = "connection" in queryable || !queryable.connect;
    if (client) { this.clientQueue = postgresClientQueues.get(queryable) ?? new ConnectionQueue(); postgresClientQueues.set(queryable, this.clientQueue); }
  }
  get ready(): Promise<void> { return this.initialization ??= this.initialize(); }
  get authorityId(): string {
    if (!this.identity) throw new ContractValidationError("conflict", "authority identity requires completed initialization");
    return `postgresql:${this.identity}`;
  }
  get migrated(): boolean { return this.initialized; }
  private async acquire(): Promise<PostgresQueryable & { release?: () => void }> {
    if (!this.clientQueue && this.queryable.connect) return this.queryable.connect();
    return this.queryable;
  }
  private async initialize(): Promise<void> {
    await this.inspect(async (client) => {
      if (this.migrateSchema) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`taric-authority:${this.schema}`]);
        const prior = await client.query<{ table_name: string; column_name: string; data_type: string }>("SELECT table_name,column_name,data_type FROM information_schema.columns WHERE table_schema=$1", [this.schema]);
        if (prior.rows.length) {
          const metadata = prior.rows.some((row) => row.table_name === "metadata" && row.column_name === "value" && row.data_type === "text");
          const proposals = prior.rows.some((row) => row.table_name === "proposals" && row.column_name === "expected_version");
          const missing = [
            ...(metadata ? [] : ["metadata.value"]),
            ...(proposals ? [] : ["proposals.expected_version"]),
          ];
          if (missing.length) throw new ContractValidationError("unsupported_schema_version", "PostgreSQL authority storage format is incompatible", compatibilityDiagnosticDetails({ backend: "postgresql", expected: { storage_format: AUTHORITY_SQL_SCHEMA_VERSION, proposal_identity: "v1" }, failed_marker: "authority.layout", missing }));
          const version = (await client.query<{ value: string }>(`SELECT value FROM ${this.quotedSchema}.metadata WHERE key='schema_version'`)).rows[0]?.value;
          const format = (await client.query<{ value: string }>(`SELECT value FROM ${this.quotedSchema}.metadata WHERE key='storage_format'`)).rows[0]?.value;
          if (version !== SCHEMA_VERSION || format !== AUTHORITY_SQL_SCHEMA_VERSION) throw new ContractValidationError("unsupported_schema_version", "PostgreSQL authority schema version is incompatible", compatibilityDiagnosticDetails({ backend: "postgresql", expected: { schema_version: SCHEMA_VERSION, storage_format: AUTHORITY_SQL_SCHEMA_VERSION }, observed: { ...(version ? { schema_version: version } : {}), ...(format ? { storage_format: format } : {}) }, failed_marker: version !== SCHEMA_VERSION ? "metadata.schema_version" : "metadata.storage_format" }));
        }
        await client.query(`CREATE SCHEMA IF NOT EXISTS ${this.quotedSchema}`);
        await client.query(`SET LOCAL search_path TO ${this.quotedSchema},pg_catalog`);
        await client.query(AUTHORITY_SQL_TABLES.replace("commit_seq INTEGER PRIMARY KEY AUTOINCREMENT", "commit_seq BIGINT PRIMARY KEY").replace("id INTEGER PRIMARY KEY AUTOINCREMENT", "id BIGSERIAL PRIMARY KEY").replace("snapshot_seq INTEGER PRIMARY KEY AUTOINCREMENT", "snapshot_seq BIGSERIAL PRIMARY KEY").replace("body_compressed BLOB NULL", "body_compressed BYTEA NULL"));
        await client.query("ALTER TABLE eb_manager_recovery_snapshots ADD COLUMN IF NOT EXISTS fingerprint TEXT");
        await client.query("ALTER TABLE eb_manager_recovery_snapshots ADD COLUMN IF NOT EXISTS change_token TEXT NULL");
        await client.query("ALTER TABLE eb_manager_recovery_snapshots ADD COLUMN IF NOT EXISTS items_pruned INTEGER NOT NULL DEFAULT 0");
        await client.query("ALTER TABLE eb_context_revisions ADD COLUMN IF NOT EXISTS body_compressed BYTEA NULL");
        await client.query("ALTER TABLE eb_context_revisions ADD COLUMN IF NOT EXISTS storage_encoding TEXT NOT NULL DEFAULT 'identity'");
        await client.query("ALTER TABLE eb_context_revisions ADD COLUMN IF NOT EXISTS chain_digest TEXT NULL");
        await client.query("ALTER TABLE eb_jobs ADD COLUMN IF NOT EXISTS hold_reason TEXT NULL");
        await client.query("ALTER TABLE eb_audit_observations ADD COLUMN IF NOT EXISTS model_profile_ref TEXT");
        await client.query("ALTER TABLE artifact_history_index ADD COLUMN IF NOT EXISTS search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', normalized_text)) STORED");
        await client.query("CREATE INDEX IF NOT EXISTS artifact_history_index_fts ON artifact_history_index USING GIN(search_vector)");
        await client.query(AUTHORITY_SQL_INDEXES);
        await client.query(AUTHORITY_PG_TENANT_LAYOUT);
        // 元数据种子按“键不存在才插入”执行（不是 ON CONFLICT DO NOTHING）：BEFORE INSERT 触发器先于冲突判定触发，武装后的守卫会拒绝重跑的种子
        for (const [key, value] of AUTHORITY_SQL_INITIAL_METADATA) await client.query("INSERT INTO metadata(key,value) SELECT $1,$2 WHERE NOT EXISTS (SELECT 1 FROM metadata WHERE key=$1)", [key, value]);
        await client.query("INSERT INTO metadata(key,value) SELECT 'authority_id',$1 WHERE NOT EXISTS (SELECT 1 FROM metadata WHERE key='authority_id')", [uuidv7()]);
        await client.query(AUTHORITY_PG_METADATA_GUARD);
      } else {
        const prior = await client.query<{ table_name: string; column_name: string; data_type: string }>("SELECT table_name,column_name,data_type FROM information_schema.columns WHERE table_schema=$1", [this.schema]);
        const metadata = prior.rows.some((row) => row.table_name === "metadata" && row.column_name === "value" && row.data_type === "text");
        const proposals = prior.rows.some((row) => row.table_name === "proposals" && row.column_name === "expected_version");
        const recoveryFingerprint = prior.rows.some((row) => row.table_name === "eb_manager_recovery_snapshots" && row.column_name === "fingerprint" && row.data_type === "text");
        const recoveryChangeToken = prior.rows.some((row) => row.table_name === "eb_manager_recovery_snapshots" && row.column_name === "change_token" && row.data_type === "text");
        const recoveryItemsPruned = prior.rows.some((row) => row.table_name === "eb_manager_recovery_snapshots" && row.column_name === "items_pruned" && (row.data_type === "integer" || row.data_type === "bigint"));
        const contextBodyCompressed = prior.rows.some((row) => row.table_name === "eb_context_revisions" && row.column_name === "body_compressed" && row.data_type === "bytea");
        const contextStorageEncoding = prior.rows.some((row) => row.table_name === "eb_context_revisions" && row.column_name === "storage_encoding" && row.data_type === "text");
        const contextChainDigest = prior.rows.some((row) => row.table_name === "eb_context_revisions" && row.column_name === "chain_digest" && row.data_type === "text");
        const jobHoldReason = prior.rows.some((row) => row.table_name === "eb_jobs" && row.column_name === "hold_reason" && row.data_type === "text");
        const missing = [
          ...(metadata ? [] : ["metadata.value"]),
          ...(proposals ? [] : ["proposals.expected_version"]),
          ...(recoveryFingerprint ? [] : ["eb_manager_recovery_snapshots.fingerprint"]),
          ...(recoveryChangeToken ? [] : ["eb_manager_recovery_snapshots.change_token"]),
          ...(recoveryItemsPruned ? [] : ["eb_manager_recovery_snapshots.items_pruned"]),
          ...(contextBodyCompressed ? [] : ["eb_context_revisions.body_compressed"]),
          ...(contextStorageEncoding ? [] : ["eb_context_revisions.storage_encoding"]),
          ...(contextChainDigest ? [] : ["eb_context_revisions.chain_digest"]),
          ...(jobHoldReason ? [] : ["eb_jobs.hold_reason"]),
          ...await missingPlannerAuthorizationSelectionLayout(client, this.schema, prior.rows),
          ...missingAuditObservationsLayout(prior.rows),
          ...missingObserverAuditStateLayout(prior.rows),
          ...missingTenantLayout(prior.rows),
        ];
        if (missing.length) throw new ContractValidationError("unsupported_schema_version", "PostgreSQL authority storage format is incompatible", compatibilityDiagnosticDetails({ backend: "postgresql", expected: { storage_format: AUTHORITY_SQL_SCHEMA_VERSION, proposal_identity: "v1" }, failed_marker: "authority.layout", missing }));
        const schema = (await client.query<{ value: string }>(`SELECT value FROM ${this.quotedSchema}.metadata WHERE key='schema_version'`)).rows[0]?.value;
        const format = (await client.query<{ value: string }>(`SELECT value FROM ${this.quotedSchema}.metadata WHERE key='storage_format'`)).rows[0]?.value;
        if (schema !== SCHEMA_VERSION || format !== AUTHORITY_SQL_SCHEMA_VERSION) throw new ContractValidationError("unsupported_schema_version", "PostgreSQL authority schema version is incompatible", compatibilityDiagnosticDetails({ backend: "postgresql", expected: { schema_version: SCHEMA_VERSION, storage_format: AUTHORITY_SQL_SCHEMA_VERSION }, observed: { ...(schema ? { schema_version: schema } : {}), ...(format ? { storage_format: format } : {}) }, failed_marker: schema !== SCHEMA_VERSION ? "metadata.schema_version" : "metadata.storage_format" }));
      }
      this.identity = (await client.query<{ value: string }>(`SELECT value FROM ${this.quotedSchema}.metadata WHERE key='authority_id'`)).rows[0]?.value;
      if (!this.identity || !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(this.identity)) throw new ContractValidationError("unsupported_schema_version", "PostgreSQL authority identity is missing or incompatible", compatibilityDiagnosticDetails({ backend: "postgresql", expected: { authority_id: "uuidv7" }, ...(this.identity ? { observed: { authority_id: this.identity } } : {}), failed_marker: "metadata.authority_id" }));
    }, "write");
    this.initialized = true;
  }
  /** Readiness can inspect an empty/incompatible schema without migrating it. */
  async inspect<T>(operation: (client: PostgresQueryable) => T | Promise<T>, mode: SqlTransactionMode = "read"): Promise<T> {
    const queued = performance.now();
    const run = async () => {
      this.sqlMetrics.queue_wait_ms += performance.now() - queued;
      const client = await this.acquire();
      try {
        await client.query(mode === "write" ? "BEGIN ISOLATION LEVEL READ COMMITTED" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const tenant = currentTenantContext();
        if (tenant !== undefined) await client.query(`SELECT set_config('${PG_TENANT_SESSION_SETTING}',$1,true)`, [tenant]);
        const value = await operation(client);
        await client.query("COMMIT");
        return value;
      } catch (error) { try { await client.query("ROLLBACK"); } catch {} throw error; }
      finally { client.release?.(); }
    };
    return this.clientQueue ? this.clientQueue.run(run) : run();
  }
  async transaction<T>(mode: SqlTransactionMode, operation: () => T | Promise<T>): Promise<T> {
    if (this.closed) throw new ContractValidationError("conflict", "authority store is closed");
    const parent = postgresScope.getStore();
    if (parent?.driver === this && parent.active) {
      if (mode === "write" && parent.mode === "read") throw new ContractValidationError("conflict", "authority read transaction cannot become a write transaction");
      if (mode === "read") return operation();
      return parent.children.run(async () => {
        if (!parent.active) throw new ContractValidationError("conflict", "authority transaction scope is closed");
        const savepoint = `authority_nested_${parent.savepoints.next++}`;
        const child: PostgresScope = { ...parent, active: true, children: new ConnectionQueue() };
        await parent.queries.run(() => parent.client.query(`SAVEPOINT ${savepoint}`));
        try { const value = await postgresScope.run(child, operation); await child.children.drain(); await parent.queries.drain(); await parent.queries.run(() => parent.client.query(`RELEASE ${savepoint}`)); return value; }
        catch (error) { await child.children.drain(); await parent.queries.drain(); await parent.queries.run(() => parent.client.query(`ROLLBACK TO ${savepoint}`)); await parent.queries.run(() => parent.client.query(`RELEASE ${savepoint}`)); throw error; }
        finally { child.active = false; }
      });
    }
    await this.ready;
    return this.inspect(async (client) => {
      await client.query(`SET LOCAL search_path TO ${this.quotedSchema},pg_catalog`);
      if (mode === "write") await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`taric-authority:${this.schema}`]);
      const scope: PostgresScope = { driver: this, client, mode, active: true, savepoints: { next: 0 }, children: new ConnectionQueue(), queries: new ConnectionQueue() };
      try { return await postgresScope.run(scope, operation); } finally { await scope.children.drain(); await scope.queries.drain(); scope.active = false; }
    }, mode);
  }
  private async query<Row>(sql: string, values: unknown[]): Promise<PostgresQueryResult<Row>> {
    const scope = postgresScope.getStore();
    if (scope?.driver === this && scope.active) {
      this.sqlMetrics.statements += statementCount(sql);
      const queued = performance.now();
      const result = numericRows(await scope.queries.run(async () => {
        this.sqlMetrics.queue_wait_ms += performance.now() - queued;
        const started = performance.now();
        try { return await scope.client.query<Row>(postgresParameters(sql), values); }
        finally { this.sqlMetrics.sql_elapsed_ms += performance.now() - started; }
      }));
      this.sqlMetrics.rows_returned += result.rows.length;
      if (/^\s*(INSERT|UPDATE|DELETE|MERGE)\b/i.test(sql)) this.sqlMetrics.rows_affected += result.rowCount ?? 0;
      return result;
    }
    return this.transaction("read", () => this.query<Row>(sql, values));
  }
  async get<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row | undefined> { return (await this.query<Row>(sql, values)).rows[0]; }
  async all<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row[]> { return (await this.query<Row>(sql, values)).rows; }
  async run(sql: string, ...values: unknown[]): Promise<SqlRunResult> {
    const scope = postgresScope.getStore();
    if (!scope || scope.driver !== this || !scope.active) return this.transaction("write", () => this.run(sql, ...values));
    const result = await this.query(sql, values);
    return { changes: result.rowCount ?? 0 };
  }
  async exec(sql: string): Promise<void> { await this.run(sql); }
  async now(): Promise<string> { const row = await this.get<{ now: Date }>("SELECT clock_timestamp() AS now"); return new Date(row!.now).toISOString(); }
  /** PG must revalidate writer drift: SQL clients may mutate rows outside Core. */
  async dataVersion(): Promise<number | string> { return Number.NaN; }
  jsonValue(column: string, field: string, type: "text" | "number" | "boolean" = "text"): string {
    const value = `(${column}::jsonb->>'${field}')`;
    return type === "number" ? `CAST(${value} AS BIGINT)` : type === "boolean" ? `(CASE ${value} WHEN 'true' THEN 1 WHEN 'false' THEN 0 ELSE NULL END)` : value;
  }
  dateValue(expression: string): string { return `CAST(${expression} AS TIMESTAMPTZ)`; }
  metrics(): SqlMetricsSnapshot { return { ...this.sqlMetrics }; }
  async close(): Promise<void> { this.closed = true; }
}
