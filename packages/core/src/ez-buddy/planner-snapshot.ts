import type { EbPrincipal, EbProcessingAuthorizeRequest, EbPlannerSnapshotRequest, EbPlannerSnapshotResult, PlannerSnapshotHeader, PlannerSnapshotItem, PlannerCoverageProof, PlannerSnapshotBudget, JsonObject } from "@taric/schemas";
import { validateContract, ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import { evaluateCoverageGate } from "../coverage.js";
import type { CoverageCell } from "../coverage.js";
import type { EbTransaction } from "./transaction.js";
import { transactionStore } from "./transaction.js";
import { requireControl, priorRequest, rememberRequest, requireProcessingSource, validatePlannerPolicy } from "./processing-authorization.js";
import type { JobRow } from "./processing-authorization.js";
import { providerLimits } from "./provider-budget.js";
import type { ProviderAccount, ProviderBinding, ProviderLimits } from "./provider-budget.js";
import { queryTestItems } from "./engagement-scope.js";
import { encodeCursor, decodeCursor } from "./manager-snapshot.js";
import { digest, canonicalJson } from "./digest.js";
import type { EzBuddyConfiguration } from "./types.js";

export const PLANNER_SNAPSHOT_DOMAINS = ["scope", "plan", "asset", "test_item", "coverage", "assignment", "job", "run", "effect", "action", "provider", "review", "budget", "history"] as const;
const OPERATION = "eb.planner.snapshot";
const ORDER = "domain-id/1";
type HeaderBody = Omit<PlannerSnapshotHeader, "snapshotDigest" | "semanticDigest">;
type PolicyContext = Awaited<ReturnType<typeof validatePlannerPolicy>>;

async function authorizationContext(tx: EbTransaction, principal: EbPrincipal, ref: string, policyDigest: string) {
  const row = await tx.sql.get<{ body: string; source_hashes: string }>("SELECT body,source_hashes FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", principal.engagementId, ref);
  if (!row) throw new DomainError("authorization_error", "Planner 授权不属于当前项目");
  const authorization = JSON.parse(row.body) as EbProcessingAuthorizeRequest;
  if (authorization.policyDigest !== policyDigest) throw new DomainError("authorization_error", "Planner 策略摘要不符");
  const context = await validatePlannerPolicy(tx, principal.engagementId, authorization);
  for (const [authorizationRef, input] of [[ref, authorization], [authorization.plannerSnapshotPolicy!.solverProcessingAuthorizationRef, context.solver]] as const) {
    const stored = authorizationRef === ref ? row : await tx.sql.get<{ source_hashes: string }>("SELECT source_hashes FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", principal.engagementId, authorizationRef);
    const hashes = JSON.parse(stored!.source_hashes) as Record<string, string>;
    for (const source of input.sourceRefs) if ((await requireProcessingSource(tx.sql, principal.engagementId, source)).content_hash !== hashes[source]) throw new DomainError("authorization_error", "Planner 关联来源内容已改变");
  }
  return { ...context, authorization };
}

async function coverage(tx: EbTransaction, engagementId: string, context: PolicyContext, readSeq: number) {
  const store = transactionStore(tx);
  const projection = await tx.sql.get<{ manifest_ref: string }>("SELECT manifest_ref FROM eb_coverage_projections WHERE engagement_id=? AND scope_revision=? AND plan_revision=?", engagementId, context.scope.scopeRevision, context.plan.planRevision);
  const manifest = projection ? await store.get(projection.manifest_ref) : undefined;
  if (!manifest) throw new DomainError("conflict", "Planner 缺少当前计划的真实覆盖清单");
  const cells: CoverageCell[] = [], cursors = new Set<string>(), ids = new Set<string>();
  let cursor: string | undefined, proof: PlannerCoverageProof | undefined;
  do {
    const page = await store.coverageSnapshotPage({ engagement_id: engagementId, manifest_ref: manifest.id, manifest_digest: String(manifest.manifest_digest), scope_revision_ref: context.scope.scopeRevision, policy_digest: context.scope.digest, include_candidates: true, visibility_mode: "complete", page_size: 100, as_of: readSeq, ...(cursor ? { cursor } : {}) });
    const next: PlannerCoverageProof = { manifestRef: manifest.id, manifestDigest: String(manifest.manifest_digest), readSeq: page.read_seq, snapshotDigest: page.snapshot_digest, expectedCount: page.expected_cell_count, domainCount: page.domain_cell_count, returnedCount: 0, expectedComplete: page.expected_cell_count_complete, manifestBindingVerified: page.manifest_binding_verified, missingComplete: page.missing_items_complete, missingCount: page.missing_items.length, unexpectedCount: page.unexpected_dimension_count, complete: page.complete_domain, truncated: page.truncated };
    if (page.read_seq !== readSeq || !next.expectedComplete || !next.manifestBindingVerified || page.manifest_binding_state !== "approved" || page.expected_items_source !== "canonical_manifest" || !next.missingComplete || next.missingCount || next.unexpectedCount || next.truncated || !next.complete || next.expectedCount !== next.domainCount || Boolean(page.next_cursor) !== page.has_more || page.has_more && !page.cells.length || proof && canonicalJson(proof) !== canonicalJson(next)) throw new DomainError("conflict", "Planner 覆盖域未能证明完整或分页水位已漂移");
    proof = next;
    for (const cell of page.cells as CoverageCell[]) {
      if (ids.has(cell.id)) throw new DomainError("conflict", "Planner 覆盖分页包含重复单元");
      ids.add(cell.id); cells.push(cell);
    }
    cursor = page.next_cursor;
    if (cursor && cursors.has(cursor)) throw new DomainError("conflict", "Planner 覆盖游标重复");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (cells.length !== proof!.domainCount) throw new DomainError("conflict", "Planner 覆盖分页缺尾页");
  proof!.returnedCount = cells.length;
  return { cells, proof: proof! };
}

async function budgetItems(tx: EbTransaction, engagementId: string, context: PolicyContext & { authorization: EbProcessingAuthorizeRequest }, authorizationRef: string, jobs: JobRow[]): Promise<PlannerSnapshotItem[]> {
  const expected = new Map<string, { parent: string | null; limits: ProviderLimits; required: boolean }>();
  expected.set(engagementId, { parent: null, limits: { tokens: context.plan.budgets.tokenLimit, bytes: context.plan.budgets.bytesLimit, costMicros: context.plan.budgets.costLimitMicros, currency: context.plan.budgets.currency }, required: false });
  for (const [ref, authorization] of [[authorizationRef, context.authorization], [context.authorization.plannerSnapshotPolicy!.solverProcessingAuthorizationRef, context.solver]] as const) expected.set(`authorization:${ref}`, { parent: engagementId, limits: providerLimits(authorization.budget), required: false });
  for (const job of jobs) {
    const binding = await tx.sql.get<ProviderBinding>("SELECT * FROM eb_provider_job_bindings WHERE job_id=? AND engagement_id=?", job.job_id, engagementId);
    if (!binding || binding.plan_revision !== context.plan.planRevision) throw new DomainError("conflict", "Planner 相关任务缺少当前计划预算绑定");
    const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", engagementId, binding.authorization_ref);
    if (!row) throw new DomainError("conflict", "Planner 任务预算授权祖先丢失");
    expected.set(`authorization:${binding.authorization_ref}`, { parent: engagementId, limits: providerLimits(JSON.parse(row.body).budget), required: true });
    expected.set(`job:${job.job_id}`, { parent: `authorization:${binding.authorization_ref}`, limits: providerLimits(JSON.parse(job.budget_body)), required: true });
    expected.get(engagementId)!.required = true;
  }
  const result: PlannerSnapshotItem[] = [];
  for (const [accountId, input] of expected) {
    const row = await tx.sql.get<ProviderAccount>("SELECT * FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?", engagementId, accountId);
    if (!row && input.required) throw new DomainError("conflict", "Planner 预算账户或祖先丢失");
    if (row) {
      for (const key of ["token_limit", "byte_limit", "cost_limit_micros", "reserved_tokens", "reserved_bytes", "reserved_cost_micros", "consumed_tokens", "consumed_bytes", "consumed_cost_micros", "revision"] as const) if (!Number.isSafeInteger(row[key]) || row[key] < 0) throw new DomainError("conflict", "Planner 预算账户数值损坏");
      if (row.parent_id !== input.parent || row.currency !== input.limits.currency || row.token_limit !== input.limits.tokens || row.byte_limit !== input.limits.bytes || row.cost_limit_micros !== input.limits.costMicros || ![0, 1].includes(row.overdrawn)) throw new DomainError("conflict", "Planner 预算父链、币种或固定额度损坏");
      if (input.parent && !(await tx.sql.get("SELECT account_id FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?", engagementId, input.parent))) throw new DomainError("conflict", "Planner 预算祖先丢失");
    }
    const value: PlannerSnapshotBudget = { accountId, parentId: input.parent, state: row ? "initialized" : "not_initialized", limits: input.limits, consumed: { tokens: row?.consumed_tokens ?? 0, bytes: row?.consumed_bytes ?? 0, costMicros: row?.consumed_cost_micros ?? 0 }, reserved: { tokens: row?.reserved_tokens ?? 0, bytes: row?.reserved_bytes ?? 0, costMicros: row?.reserved_cost_micros ?? 0 }, revision: row?.revision ?? 0, overdrawn: row?.overdrawn === 1 };
    result.push({ domain: "budget", id: accountId, value });
  }
  return result;
}

async function freezeItems(tx: EbTransaction, principal: EbPrincipal, context: PolicyContext & { authorization: EbProcessingAuthorizeRequest }, authorizationRef: string, readSeq: number) {
  const items: PlannerSnapshotItem[] = [];
  const add = <D extends PlannerSnapshotItem["domain"]>(domain: D, id: string, value: Extract<PlannerSnapshotItem, { domain: D }>["value"]) => items.push({ domain, id, value } as PlannerSnapshotItem);
  const { credentialUseRule: _credential, sourceRefs: _sources, ...scope } = context.scope;
  add("scope", scope.scopeRevision, { ...scope, validUntil: scope.validUntil! });
  const { assetVersions: _assetVersions, testItemVersions: _testItemVersions, ...plan } = context.plan;
  add("plan", plan.planRevision, plan);
  for (const assetId of context.scope.assetIds) {
    const record = (await transactionStore(tx).get(assetId))!;
    const asset = record.eb_asset as JsonObject;
    add("asset", assetId, { assetId, kind: asset.kind as "url", canonicalTarget: String(asset.canonicalTarget), tags: record.tags as string[], version: Number(record.version) });
  }
  for (const item of await queryTestItems(tx, principal.engagementId, plan.planRevision)) add("test_item", item.testItemId, { ...item, version: context.plan.testItemVersions[item.testItemId]! });
  const observed = await coverage(tx, principal.engagementId, context, readSeq);
  const gaps = evaluateCoverageGate(observed.cells).gaps;
  for (const cell of observed.cells) add("coverage", cell.id, { cellId: cell.id, assetId: cell.resource_ref, testItemId: String(cell.operation), version: Number(cell.version), status: cell.status, gaps: gaps.filter(gap => gap.cell_ids.includes(cell.id)).map(gap => gap.kind).sort() });
  const assignments = await tx.sql.all<{ assignment_id: string; job_id: string; scope_revision: string; phase: string; revision: number; deadline_at: string; task_manifest: string }>("SELECT a.* FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.engagement_id=? AND a.scope_revision=? AND (j.status<>'completed' OR a.phase NOT IN ('completed','closed','cancelled'))", principal.engagementId, scope.scopeRevision);
  const relevant = new Set(assignments.map(a => a.job_id));
  const jobs = (await tx.sql.all<JobRow>("SELECT j.* FROM eb_jobs j LEFT JOIN eb_provider_job_bindings b ON b.job_id=j.job_id AND b.engagement_id=j.engagement_id WHERE j.engagement_id=? AND j.kind<>'planner' AND (j.job_id IN (SELECT job_id FROM eb_assignments WHERE engagement_id=? AND scope_revision=?) OR b.plan_revision=?)", principal.engagementId, principal.engagementId, scope.scopeRevision, plan.planRevision)).filter(job => relevant.has(job.job_id) || job.status !== "completed");
  for (const assignment of assignments) add("assignment", assignment.assignment_id, { assignmentId: assignment.assignment_id, jobId: assignment.job_id, scopeRevision: assignment.scope_revision, phase: assignment.phase, revision: assignment.revision, deadlineAt: assignment.deadline_at, coverageCellRefs: JSON.parse(assignment.task_manifest).coverageCellRefs });
  for (const job of jobs) {
    add("job", job.job_id, { jobId: job.job_id, kind: job.kind, status: job.status, inputDigest: job.input_digest, activeRunRef: job.active_run_ref, nextAttemptAt: job.next_attempt_at, resultRef: job.result_ref });
    for (const run of await tx.sql.all<{ run_id: string; status: string; generation: number; lease_expires_at: string | null; body: string }>("SELECT run_id,status,generation,lease_expires_at,body FROM work_runs WHERE engagement_id=? AND work_item_id=?", principal.engagementId, job.work_item_id)) {
      add("run", run.run_id, { runId: run.run_id, jobId: job.job_id, status: run.status, generation: run.generation, leaseExpiresAt: run.lease_expires_at, attemptId: JSON.parse(run.body).attempt_ref ?? null });
      for (const value of await tx.sql.all<Extract<PlannerSnapshotItem, { domain: "effect" }>["value"]>("SELECT effect_id AS effectId,run_id AS runId,attempt_id AS attemptId,kind,status,manager_epoch AS managerEpoch,receipt_ref AS receiptRef FROM eb_runtime_effects WHERE engagement_id=? AND run_id=?", principal.engagementId, run.run_id)) add("effect", value.effectId, value);
      for (const value of await tx.sql.all<Extract<PlannerSnapshotItem, { domain: "action" }>["value"]>("SELECT action_id AS actionId,run_id AS runId,generation,status FROM action_intents WHERE run_id=?", run.run_id)) add("action", value.actionId, value);
    }
  }
  for (const value of await tx.sql.all<Extract<PlannerSnapshotItem, { domain: "provider" }>["value"]>("SELECT p.provider_attempt_id AS providerAttemptId,p.job_id AS jobId,p.run_id AS runId,p.status,p.revision FROM eb_provider_requests p JOIN eb_jobs j ON j.job_id=p.job_id WHERE p.engagement_id=? AND (p.status='unknown' OR (j.kind<>'planner' AND p.status='begun'))", principal.engagementId)) add("provider", value.providerAttemptId, value);
  for (const value of await tx.sql.all<Extract<PlannerSnapshotItem, { domain: "review" }>["value"]>("SELECT r.review_case_id AS reviewCaseId,r.assignment_id AS assignmentId,r.report_id AS reportId,r.report_revision AS reportRevision,r.assembly_id AS assemblyId,r.phase,r.snapshot_revision AS snapshotRevision,r.snapshot_hash AS snapshotHash FROM eb_review_cases r JOIN eb_assignments a ON a.assignment_id=r.assignment_id WHERE r.engagement_id=? AND a.scope_revision=? AND r.phase NOT IN ('completed','closed')", principal.engagementId, scope.scopeRevision)) add("review", value.reviewCaseId, value);
  items.push(...await budgetItems(tx, principal.engagementId, context, authorizationRef, jobs));
  const histories = await tx.sql.all<{ session_id: string; sequence: number; head_hash: string | null }>("SELECT h.session_id,h.sequence,h.head_hash FROM eb_history_heads h JOIN artifact_sessions s ON s.engagement_id=h.engagement_id AND s.session_id=h.session_id LEFT JOIN work_runs w ON w.run_id=s.work_run_id LEFT JOIN eb_jobs j ON j.work_item_id=w.work_item_id WHERE h.engagement_id=? AND (j.kind IS NULL OR j.kind<>'planner')", principal.engagementId);
  for (const head of histories) {
    const segments = await tx.sql.all<{ sequence: number; content_hash: string; previous_hash: string | null }>("SELECT sequence,content_hash,previous_hash FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND sequence<=? ORDER BY sequence", principal.engagementId, head.session_id, head.sequence);
    let previous: string | null = null;
    for (const [index, segment] of segments.entries()) {
      if (segment.sequence !== index + 1 || segment.previous_hash !== previous) throw new DomainError("conflict", "Planner 历史连续水位损坏");
      previous = segment.content_hash;
    }
    if (segments.length !== head.sequence || previous !== head.head_hash) throw new DomainError("conflict", "Planner 历史头不对应连续水位");
    add("history", head.session_id, { sessionId: head.session_id, sequence: head.sequence, headHash: head.head_hash });
  }
  items.sort((a, b) => PLANNER_SNAPSHOT_DOMAINS.indexOf(a.domain) - PLANNER_SNAPSHOT_DOMAINS.indexOf(b.domain) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { items, proof: observed.proof };
}

/** 完整证据含所有观察值；调度摘要排除水位噪声和自身预算消耗。 */
export function plannerSnapshotDigests(header: HeaderBody, items: PlannerSnapshotItem[]) {
  const semanticItems = items.map(item => item.domain === "budget" ? { domain: item.domain, id: item.id, value: { accountId: item.value.accountId, parentId: item.value.parentId, limits: item.value.limits, overdrawn: item.value.overdrawn } } : item);
  return { snapshotDigest: digest({ header, items }), semanticDigest: digest({ engagementId: header.engagementId, managerEpoch: header.managerEpoch, executionGeneration: header.executionGeneration, controlRevision: header.controlRevision, productRevision: header.productRevision, scopeRevision: header.scopeRevision, planRevision: header.planRevision, processingAuthorizationRef: header.processingAuthorizationRef, policyDigest: header.policyDigest, items: semanticItems }) };
}

async function page(tx: EbTransaction, principal: EbPrincipal, header: PlannerSnapshotHeader, offset: number, limit: number, config: EzBuddyConfiguration): Promise<EbPlannerSnapshotResult> {
  const rows = await tx.sql.all<{ body: string }>("SELECT body FROM eb_planner_snapshot_items WHERE snapshot_id=? AND ordinal>=? ORDER BY ordinal LIMIT ?", header.snapshotId, offset, limit);
  const items = rows.map(row => JSON.parse(row.body) as PlannerSnapshotItem);
  const after = offset + items.length, complete = after === header.totalItems;
  if (after > header.totalItems || !complete && !items.length) throw new DomainError("conflict", "Planner 冻结快照存储不完整");
  const next = complete ? undefined : await tx.sql.get<{ domain: string }>("SELECT domain FROM eb_planner_snapshot_items WHERE snapshot_id=? AND ordinal=?", header.snapshotId, after);
  if (!complete && !next) throw new DomainError("conflict", "Planner 冻结快照缺少后续项");
  const result: EbPlannerSnapshotResult = { header, items, offset, complete, ...(!complete ? { nextCursor: encodeCursor({ operation: OPERATION, engagementId: principal.engagementId, principalId: principal.id, principalRole: principal.role, snapshotId: header.snapshotId, snapshotDigest: header.snapshotDigest, managerEpoch: header.managerEpoch, executionGeneration: header.executionGeneration, readSeq: header.authoritySeq, domain: next!.domain, order: ORDER, offset: after, limit }, config) } : {}) };
  validateContract("ebPlannerSnapshotResult", result);
  return result;
}

export async function plannerSnapshot(tx: EbTransaction, principal: EbPrincipal, request: EbPlannerSnapshotRequest, config: EzBuddyConfiguration): Promise<JsonObject> {
  if (principal.role !== "host" || request.engagementId !== principal.engagementId) throw new DomainError("authorization_error", "Planner 控制快照只允许同项目批准主机读取");
  const control = await requireControl(tx.sql, principal.engagementId, principal.id);
  if (request.mode === "read") {
    tx.auditSuppressed = true;
    const row = await tx.sql.get<{ header: string }>("SELECT header FROM eb_planner_snapshots WHERE snapshot_id=? AND engagement_id=? AND principal_id=?", request.snapshotId, principal.engagementId, principal.id);
    if (!row) throw new DomainError("authorization_error", "Planner 快照不属于当前项目主机");
    const header = JSON.parse(row.header) as PlannerSnapshotHeader;
    await authorizationContext(tx, principal, header.processingAuthorizationRef, header.policyDigest);
    if (header.managerEpoch !== control.manager_epoch || header.executionGeneration !== control.execution_generation || request.snapshotDigest !== header.snapshotDigest) throw new DomainError("stale_version", "Planner 快照执行代次或摘要失效");
    if (!/^[A-Za-z0-9_-]+$/.test(request.cursor) || Buffer.from(request.cursor, "base64url").toString("base64url") !== request.cursor) throw new DomainError("invalid_cursor", "Planner 游标编码无效");
    const cursor = decodeCursor(request.cursor, OPERATION, principal, config);
    const next = await tx.sql.get<{ domain: string }>("SELECT domain FROM eb_planner_snapshot_items WHERE snapshot_id=? AND ordinal=?", header.snapshotId, cursor.offset);
    if (cursor.snapshotId !== header.snapshotId || cursor.snapshotDigest !== header.snapshotDigest || cursor.managerEpoch !== header.managerEpoch || cursor.executionGeneration !== header.executionGeneration || cursor.readSeq !== header.authoritySeq || cursor.order !== ORDER || !Number.isSafeInteger(cursor.offset) || Number(cursor.offset) <= 0 || !Number.isSafeInteger(cursor.limit) || Number(cursor.limit) < 1 || Number(cursor.limit) > 200 || cursor.domain !== next?.domain) throw new DomainError("invalid_cursor", "Planner 游标不属于固定快照、域或分页位置");
    return await page(tx, principal, header, Number(cursor.offset), Number(cursor.limit), config) as unknown as JsonObject;
  }
  const prior = await priorRequest(tx, principal, OPERATION, request);
  if (prior) { await authorizationContext(tx, principal, request.processingAuthorizationRef, request.policyDigest); tx.auditSuppressed = true; return prior; }
  const context = await authorizationContext(tx, principal, request.processingAuthorizationRef, request.policyDigest);
  const readSeq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))!.seq);
  const { items, proof } = await freezeItems(tx, principal, context, request.processingAuthorizationRef, readSeq);
  const totals = Object.fromEntries(PLANNER_SNAPSHOT_DOMAINS.map(domain => [domain, items.filter(item => item.domain === domain).length])) as PlannerSnapshotHeader["totals"];
  const body: HeaderBody = { version: "eb.planner.snapshot/1", snapshotId: uuidv7(), engagementId: principal.engagementId, principalId: principal.id, principalRole: "host", managerEpoch: control.manager_epoch, executionGeneration: control.execution_generation, controlRevision: control.revision, productRevision: context.product.revision, scopeRevision: context.scope.scopeRevision, planRevision: context.plan.planRevision, authoritySeq: readSeq, createdAt: await tx.sql.now(), processingAuthorizationRef: request.processingAuthorizationRef, policyDigest: request.policyDigest, totals, totalItems: items.length, coverageProof: proof, unsupported: ["observer", "board", "candidate"] };
  const header = { ...body, ...plannerSnapshotDigests(body, items) };
  await tx.sql.run("INSERT INTO eb_planner_snapshots(snapshot_id,engagement_id,principal_id,header) VALUES(?,?,?,?)", header.snapshotId, principal.engagementId, principal.id, canonicalJson(header));
  for (const [ordinal, item] of items.entries()) await tx.sql.run("INSERT INTO eb_planner_snapshot_items(snapshot_id,ordinal,domain,item_id,body) VALUES(?,?,?,?,?)", header.snapshotId, ordinal, item.domain, item.id, canonicalJson(item));
  return rememberRequest(tx, principal, OPERATION, request, await page(tx, principal, header, 0, request.limit, config) as unknown as JsonObject);
}
