import { contextChainDigests } from "./history.js";
import type { PlannerForkableSession } from "@taric/schemas";
import type { AdvisoryBriefPayload, EbPrincipal, EbProcessingAuthorizeRequest, EbPlannerSnapshotRequest, EbPlannerSnapshotResult, PlannerScratchpadPayload, PlannerSnapshotHeader, PlannerSnapshotItem, PlannerCoverageProof, PlannerSnapshotBudget, JsonObject } from "@taric/schemas";
import { isTargetAssignmentJobKind } from "./job-kinds.js";
import { validateContract, ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import { evaluateCoverageGate } from "../coverage.js";
import type { CoverageCell } from "../coverage.js";
import type { EbTransaction } from "./transaction.js";
import { transactionStore } from "./transaction.js";
import { requireControl, priorRequest, rememberRequest, requireProcessingSource, validatePlannerPolicy, planApprovalFor, planRatesFor } from "./processing-authorization.js";
import type { JobRow } from "./processing-authorization.js";
import { approvalRoleForJobKind, authorizationRoleForJobKind, jobModelProfileRef, providerLimits } from "./provider-budget.js";
import type { ProviderAccount, ProviderBinding, ProviderLimits } from "./provider-budget.js";
import { queryTestItems, queryPlan } from "./engagement-scope.js";
import { encodeCursor, decodeCursor } from "./manager-snapshot.js";
import { digest, canonicalJson } from "./digest.js";
import { boardSnapshot, type BoardRow } from "./board.js";
import { candidateManifestItem, type CandidateRow } from "./candidates.js";
import type { EzBuddyConfiguration } from "./types.js";
import { syncStateFoldNodes } from "./state-fold.js";
import { nonTerminalLeadProtection, leadChainStats } from "./leads.js";
import { assertTenantBinding } from "./tenant.js";
import { healStaleVerifyingHypotheses, hypothesisClosureOf } from "./hypotheses.js";
import { PLANNER_SCRATCHPAD_MAX_BYTES, readPlannerScratchpadPayload } from "./planner-scratchpad.js";

export { PLANNER_SCRATCHPAD_MAX_BYTES };

export const PLANNER_SNAPSHOT_DOMAINS = ["scope", "plan", "asset", "test_item", "coverage", "assignment", "job", "run", "effect", "action", "provider", "review", "budget", "history", "board", "candidate", "lead", "collab_board", "roster", "action_summary", "history_summary", "provider_summary"] as const;

/** 按 GROUP BY status 结果构建 { total, byStatus } 聚合摘要；状态键按字典序写入，保证对象迭代顺序确定（摘要本身经 canonicalJson 再排序）。 */
function summarizeByStatus(rows: ReadonlyArray<{ status: string; count: number }>): { total: number; byStatus: Record<string, number> } {
  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const row of [...rows].sort((a, b) => (a.status < b.status ? -1 : a.status > b.status ? 1 : 0))) {
    byStatus[row.status] = Number(row.count);
    total += Number(row.count);
  }
  return { total, byStatus };
}
export const ADVISORY_BRIEF_MAX_BYTES = 6144;
const MAX_SNAPSHOT_COLLAB_ITEMS = 16;
const MAX_SNAPSHOT_COLLAB_BYTES = 6 * 1024;
const MAX_SNAPSHOT_COLLAB_SUMMARY_CHARS = 240;
const MAX_SNAPSHOT_ROSTER_ITEMS = 64;
const HIGH_SIGNAL_COLLAB_KINDS = new Set(["review_verdict", "operator_guidance", "finding_candidate_notice", "audit_alert", "stall_triage", "approval_needed"]);
const OPERATION = "eb.planner.snapshot";
const ORDER = "domain-id/1";
type HeaderBody = Omit<PlannerSnapshotHeader, "snapshotDigest" | "semanticDigest">;
type PolicyContext = Awaited<ReturnType<typeof validatePlannerPolicy>>;

export async function plannerAuthorizationContext(tx: EbTransaction, principal: EbPrincipal, ref: string, policyDigest: string) {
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

export async function plannerCoverage(tx: EbTransaction, engagementId: string, context: PolicyContext, readSeq: number) {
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

export async function plannerBudgetItems(tx: EbTransaction, engagementId: string, context: PolicyContext & { authorization: EbProcessingAuthorizeRequest }, authorizationRef: string, jobs: JobRow[]): Promise<PlannerSnapshotItem[]> {
  const expected = new Map<string, { parent: string | null; limits: ProviderLimits; required: boolean }>();
  const initializedRoot = Boolean(await tx.sql.get("SELECT job_id FROM eb_provider_job_bindings WHERE engagement_id=? LIMIT 1", engagementId));
  expected.set(engagementId, { parent: null, limits: { tokens: context.plan.budgets.tokenLimit, bytes: context.plan.budgets.bytesLimit, costMicros: context.plan.budgets.costLimitMicros, currency: context.plan.budgets.currency }, required: initializedRoot });
  for (const [ref, authorization] of [[authorizationRef, context.authorization], [context.authorization.plannerSnapshotPolicy!.solverProcessingAuthorizationRef, context.solver]] as const) expected.set(`authorization:${ref}`, { parent: engagementId, limits: providerLimits(authorization.budget), required: Boolean(await tx.sql.get("SELECT job_id FROM eb_provider_job_bindings WHERE engagement_id=? AND authorization_ref=? LIMIT 1", engagementId, ref)) });
  // 档位键控 Solver 授权账户：一旦有作业绑定到该授权就必须存在，并作为其父链的一部分参与预算快照
  for (const entry of context.authorization.plannerSnapshotPolicy?.modelProfileAuthorizations ?? []) {
    if (expected.has(`authorization:${entry.processingAuthorizationRef}`)) continue;
    const stored = await tx.sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", engagementId, entry.processingAuthorizationRef);
    if (!stored) throw new DomainError("conflict", "Planner 档位授权账户祖先丢失");
    expected.set(`authorization:${entry.processingAuthorizationRef}`, { parent: engagementId, limits: providerLimits((JSON.parse(stored.body) as EbProcessingAuthorizeRequest).budget), required: Boolean(await tx.sql.get("SELECT job_id FROM eb_provider_job_bindings WHERE engagement_id=? AND authorization_ref=? LIMIT 1", engagementId, entry.processingAuthorizationRef)) });
  }
  for (const job of jobs) {
    const binding = await tx.sql.get<ProviderBinding>("SELECT * FROM eb_provider_job_bindings WHERE job_id=? AND engagement_id=?", job.job_id, engagementId);
    const input = JSON.parse(job.input_body) as JsonObject;
    const scheduledPlanner = job.kind === "planner" && (input.version === "eb.planner.job-input/1" || Boolean(await tx.sql.get("SELECT job_id FROM eb_planner_semantics WHERE engagement_id=? AND job_id=?", engagementId, job.job_id)));
    if (scheduledPlanner) {
      validateContract("plannerJobInput", input);
      if (digest(input) !== job.input_digest || !binding || binding.authorization_ref !== input.processingAuthorizationRef || binding.plan_revision !== input.planRevision || binding.deadline_at !== input.deadlineAt) throw new DomainError("conflict", "Planner 固定模型任务的输入或 Provider 绑定丢失损坏");
    }
    if (!binding) {
      if (isTargetAssignmentJobKind(job.kind)) throw new DomainError("conflict", "Planner Solver/Retester 任务缺少固定预算绑定");
      continue;
    }
    const historicalPlan = await queryPlan(tx, engagementId, binding.plan_revision);
    const approvalRole = approvalRoleForJobKind(job.kind);
    const authRole = authorizationRoleForJobKind(job.kind);
    // 声明了 taskManifest.modelProfileRef 的作业按该档位的历史批准与费率核对（§7.2 切档后继 Run）
    const profileId = jobModelProfileRef(job);
    if (canonicalJson(JSON.parse(binding.approval_body)) !== canonicalJson(planApprovalFor(historicalPlan, approvalRole, profileId)) || canonicalJson(JSON.parse(binding.rates_body)) !== canonicalJson(planRatesFor(historicalPlan, approvalRole, profileId))) throw new DomainError("conflict", "Planner 任务历史模型或费率绑定损坏");
    const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", engagementId, binding.authorization_ref);
    if (!row) throw new DomainError("conflict", "Planner 任务预算授权祖先丢失");
    const authorization = JSON.parse(row.body) as EbProcessingAuthorizeRequest;
    const authorized = providerLimits(authorization.budget), allocated = providerLimits(JSON.parse(job.budget_body));
    if (!authorization.roles.includes(authRole as EbProcessingAuthorizeRequest["roles"][number]) || authorization.approvalRef !== planApprovalFor(historicalPlan, approvalRole, profileId).approvalRef || authorized.currency !== historicalPlan.budgets.currency || allocated.currency !== authorized.currency || authorized.tokens > historicalPlan.budgets.tokenLimit || authorized.bytes > historicalPlan.budgets.bytesLimit || authorized.costMicros > historicalPlan.budgets.costLimitMicros || allocated.tokens > authorized.tokens || allocated.bytes > authorized.bytes || allocated.costMicros > authorized.costMicros) throw new DomainError("conflict", "Planner 任务历史授权或预算分配损坏");
    expected.set(`authorization:${binding.authorization_ref}`, { parent: engagementId, limits: authorized, required: true });
    expected.set(`job:${job.job_id}`, { parent: `authorization:${binding.authorization_ref}`, limits: allocated, required: true });
    expected.get(engagementId)!.required = true;
  }
  const result: PlannerSnapshotItem[] = [];
  for (const [accountId, input] of expected) {
    const row = await tx.sql.get<ProviderAccount>("SELECT * FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?", engagementId, accountId);
    if (!row && input.required) throw new DomainError("conflict", "Planner 预算账户或祖先丢失");
    if (row) {
      for (const key of ["token_limit", "byte_limit", "cost_limit_micros", "reserved_tokens", "reserved_bytes", "reserved_cost_micros", "consumed_tokens", "consumed_bytes", "consumed_cost_micros", "revision"] as const) if (!Number.isSafeInteger(row[key]) || row[key] < 0) throw new DomainError("conflict", "Planner 预算账户数值损坏");
      if (row.parent_id !== input.parent || row.currency !== input.limits.currency || row.token_limit !== input.limits.tokens || row.byte_limit !== input.limits.bytes || row.cost_limit_micros !== input.limits.costMicros || ![0, 1].includes(row.overdrawn)) throw new DomainError("conflict", "Planner 预算父链、币种或固定额度损坏");
      if (!row.overdrawn && (row.consumed_tokens > row.token_limit || row.consumed_bytes > row.byte_limit || row.consumed_cost_micros > row.cost_limit_micros)) throw new DomainError("conflict", "Planner 预算实际超支但缺少超支标记");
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
  const observed = await plannerCoverage(tx, principal.engagementId, context, readSeq);
  const gaps = evaluateCoverageGate(observed.cells).gaps;
  for (const cell of observed.cells) add("coverage", cell.id, { cellId: cell.id, assetId: cell.resource_ref, testItemId: String(cell.operation), version: Number(cell.version), status: cell.status, gaps: gaps.filter(gap => gap.cell_ids.includes(cell.id)).map(gap => gap.kind).sort() });
  // 当前工作与全项目未解决物理事实合并；旧范围和旧计划不等于已解决。
  const assignments = await tx.sql.all<{ assignment_id: string; job_id: string; scope_revision: string; phase: string; revision: number; deadline_at: string; task_manifest: string }>("SELECT a.* FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.engagement_id=? AND (j.status<>'completed' OR a.phase NOT IN ('verified_complete','verified_blocked','handed_off','cancelled','completed','closed'))", principal.engagementId);
  const relevant = new Set(assignments.map(a => a.job_id));
  const unresolvedRuns = await tx.sql.all<{ run_id: string; work_item_id: string }>("SELECT w.run_id,w.work_item_id FROM work_runs w WHERE w.engagement_id=? AND (w.status NOT IN ('completed','failed','cancelled','lost') OR EXISTS (SELECT 1 FROM eb_runtime_effects e WHERE e.run_id=w.run_id AND ((e.kind='stop' AND e.status<>'applied') OR (e.kind='launch' AND NOT EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=e.run_id AND s.attempt_id=e.attempt_id AND s.kind='stop' AND s.status='applied')))) OR EXISTS (SELECT 1 FROM action_intents a WHERE a.run_id=w.run_id AND a.status IN ('unknown','authorized')) OR EXISTS (SELECT 1 FROM eb_provider_requests p WHERE p.run_id=w.run_id AND p.status IN ('begun','unknown')))", principal.engagementId);
  const unresolvedWork = new Set(unresolvedRuns.map(run => run.work_item_id));
  const unresolvedIds = new Set(unresolvedRuns.map(run => run.run_id));
  const jobs = (await tx.sql.all<JobRow>("SELECT * FROM eb_jobs WHERE engagement_id=?", principal.engagementId)).filter(job => relevant.has(job.job_id) || job.status !== "completed" || unresolvedWork.has(job.work_item_id));
  const modelAuditJobIds = new Set<string>();
  const modelAuditAuthAccountIds = new Set<string>();
  const nonAuditAuthAccountIds = new Set<string>([
    `authorization:${authorizationRef}`,
    `authorization:${context.authorization.plannerSnapshotPolicy!.solverProcessingAuthorizationRef}`,
  ]);
  for (const job of jobs) {
    if (job.kind === "board") {
      try {
        const parsed = JSON.parse(job.input_body) as { observation?: { phase?: unknown } };
        if (parsed?.observation?.phase === "model_audit") {
          modelAuditJobIds.add(job.job_id);
        }
      } catch { /* ignore */ }
    }
  }
  for (const assignment of assignments) {
    const manifest = JSON.parse(assignment.task_manifest) as { coverageCellRefs?: string[]; species?: string; assetScope?: string[] };
    const coverageCellRefs = Array.isArray(manifest.coverageCellRefs) ? manifest.coverageCellRefs : [];
    add("assignment", assignment.assignment_id, {
      assignmentId: assignment.assignment_id,
      jobId: assignment.job_id,
      scopeRevision: assignment.scope_revision,
      phase: assignment.phase,
      revision: assignment.revision,
      deadlineAt: assignment.deadline_at,
      coverageCellRefs,
      ...(manifest.species === "adaptive" && Array.isArray(manifest.assetScope) ? { species: "adaptive" as const, assetScope: manifest.assetScope } : {}),
    });
  }
  for (const job of jobs) {
    const binding = await tx.sql.get<ProviderBinding>("SELECT * FROM eb_provider_job_bindings WHERE engagement_id=? AND job_id=?", principal.engagementId, job.job_id);
    if (binding) {
      const authAccountId = `authorization:${binding.authorization_ref}`;
      if (modelAuditJobIds.has(job.job_id)) modelAuditAuthAccountIds.add(authAccountId);
      else nonAuditAuthAccountIds.add(authAccountId);
    }
    add("job", job.job_id, { jobId: job.job_id, planRevision: binding?.plan_revision ?? null, processingAuthorizationRef: binding?.authorization_ref ?? null, kind: job.kind, status: job.status, inputDigest: job.input_digest, activeRunRef: job.active_run_ref, nextAttemptAt: job.next_attempt_at, resultRef: job.result_ref, holdReason: job.hold_reason ?? null });
  }
  for (const sharedAuth of nonAuditAuthAccountIds) modelAuditAuthAccountIds.delete(sharedAuth);
  const jobsByWork = new Map(jobs.map(job => [job.work_item_id, job]));
  for (const run of await tx.sql.all<{ run_id: string; work_item_id: string; status: string; generation: number; lease_expires_at: string | null; body: string }>("SELECT run_id,work_item_id,status,generation,lease_expires_at,body FROM work_runs WHERE engagement_id=?", principal.engagementId)) {
      const job = jobsByWork.get(run.work_item_id);
      if (run.run_id !== job?.active_run_ref && !unresolvedIds.has(run.run_id)) continue;
      add("run", run.run_id, { runId: run.run_id, jobId: job?.job_id ?? null, status: run.status, generation: run.generation, leaseExpiresAt: run.lease_expires_at, attemptId: JSON.parse(run.body).attempt_ref ?? null });
      for (const value of await tx.sql.all<Extract<PlannerSnapshotItem, { domain: "effect" }>["value"]>("SELECT effect_id AS effectId,run_id AS runId,attempt_id AS attemptId,kind,status,manager_epoch AS managerEpoch,receipt_ref AS receiptRef,claim_expires_at AS claimExpiresAt FROM eb_runtime_effects WHERE engagement_id=? AND run_id=?", principal.engagementId, run.run_id)) add("effect", value.effectId, value);
      // 未决动作（unknown/authorized）以完整明细（含 generation）输出供规划器识别在途占用；已结案动作不逐条输出。
      for (const value of await tx.sql.all<Extract<PlannerSnapshotItem, { domain: "action" }>["value"]>("SELECT action_id AS actionId,run_id AS runId,generation,status FROM action_intents WHERE run_id=? AND status IN ('unknown','authorized')", run.run_id)) add("action", value.actionId, value);
  }
  // 已结案动作每轮高频堆积且无规划价值：以全项目全集的状态计数摘要代表（与未决明细并存），避免动态噪声挤占静态前缀。
  add("action_summary", "engagement", summarizeByStatus(await tx.sql.all<{ status: string; count: number }>("SELECT a.status,COUNT(*) AS count FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? GROUP BY a.status", principal.engagementId)));
  // 在途 Provider 请求以状态计数摘要替代逐条明细；与 plannerSnapshotDigests 一致，规划器与只读 model_audit 自身的非 unknown 请求不计入，避免每轮自扰动语义摘要。
  const providerRows = await tx.sql.all<{ status: string; job_id: string; kind: string }>("SELECT p.status, p.job_id, j.kind FROM eb_provider_requests p JOIN eb_jobs j ON j.job_id=p.job_id WHERE p.engagement_id=? AND p.status IN ('begun','unknown')", principal.engagementId);
  const providerCounts = new Map<string, number>();
  for (const row of providerRows) {
    if (row.status !== "unknown" && (row.kind === "planner" || modelAuditJobIds.has(row.job_id))) continue;
    providerCounts.set(row.status, (providerCounts.get(row.status) ?? 0) + 1);
  }
  add("provider_summary", "engagement", summarizeByStatus([...providerCounts.entries()].map(([status, count]) => ({ status, count }))));
  for (const row of await tx.sql.all<Extract<PlannerSnapshotItem, { domain: "review" }>["value"] & { snapshotBody: string | null }>("SELECT r.review_case_id AS reviewCaseId,r.assignment_id AS assignmentId,r.report_id AS reportId,r.report_revision AS reportRevision,r.assembly_id AS assemblyId,r.phase,r.snapshot_revision AS snapshotRevision,r.snapshot_hash AS snapshotHash,r.snapshot_body AS snapshotBody FROM eb_review_cases r JOIN eb_assignments a ON a.assignment_id=r.assignment_id WHERE r.engagement_id=? AND r.phase NOT IN ('completed','closed') AND a.phase NOT IN ('verified_complete','verified_blocked','handed_off','cancelled','completed','closed')", principal.engagementId)) {
    const { snapshotBody, ...baseReview } = row;
    let extra: { missingItemIds?: string[]; nonVerifiedItems?: { itemId: string; verdict: string }[] } = {};
    if (baseReview.phase === "awaiting_planner" && snapshotBody) {
      const reviewers = await tx.sql.all<{ status: string; result_body: string | null }>("SELECT status,result_body FROM eb_reviewer_executions WHERE engagement_id=? AND review_case_id=?", principal.engagementId, baseReview.reviewCaseId);
      if (reviewers.length > 0 && reviewers.every(exec => exec.status === "completed" && exec.result_body !== null)) {
        const parsedSnapshot = JSON.parse(snapshotBody) as { missingChecklistItems?: string[]; reviewItems?: Array<{ itemId?: string }> };
        const nonVerified = new Set<string>();
        const covered = new Set<string>();
        const nonVerifiedItems: { itemId: string; verdict: string }[] = [];
        for (const exec of reviewers) {
          const parsedResult = JSON.parse(exec.result_body!) as { items?: Array<{ itemId?: string; verdict?: string }> };
          for (const item of parsedResult.items ?? []) {
            if (typeof item.itemId !== "string") continue;
            covered.add(item.itemId);
            if (item.verdict !== "verified") {
              nonVerified.add(item.itemId);
              nonVerifiedItems.push({ itemId: item.itemId, verdict: String(item.verdict ?? "unknown") });
            }
          }
        }
        for (const itemId of parsedSnapshot.missingChecklistItems ?? []) {
          if (typeof itemId === "string" && itemId) nonVerified.add(itemId);
        }
        const expectedItems = (parsedSnapshot.reviewItems ?? []).map(item => item.itemId).filter((itemId): itemId is string => typeof itemId === "string").sort();
        if (JSON.stringify([...covered].sort()) === JSON.stringify(expectedItems) && nonVerified.size > 0) {
          extra = {
            missingItemIds: [...nonVerified].sort(),
            nonVerifiedItems: nonVerifiedItems.sort((a, b) => a.itemId.localeCompare(b.itemId)),
          };
        }
      }
    }
    // §7.2：待规划的审核暴露前身 Run 最新已提交检查点，供 continue_assignment.checkpointRef 引用（无检查点为 null）
    let latestCheckpointRef: string | null = null;
    if (row.phase === "awaiting_planner" && snapshotBody) {
      const solverRunId = (JSON.parse(snapshotBody) as { solverFence?: { runId?: unknown } }).solverFence?.runId;
      if (typeof solverRunId === "string") {
        const run = await tx.sql.get<{ checkpoint_id: string | null }>("SELECT checkpoint_id FROM work_runs WHERE run_id=? AND engagement_id=?", solverRunId, principal.engagementId);
        latestCheckpointRef = run?.checkpoint_id ?? null;
      }
    }
    add("review", baseReview.reviewCaseId, { ...baseReview, ...extra, latestCheckpointRef });
  }
  items.push(...await plannerBudgetItems(tx, principal.engagementId, context, authorizationRef, jobs));
  const histories = await tx.sql.all<{ session_id: string; sequence: number; head_hash: string | null; job_id: string | null; job_kind: string | null }>("SELECT h.session_id,h.sequence,h.head_hash,j.job_id,j.kind AS job_kind FROM eb_history_heads h JOIN artifact_sessions s ON s.engagement_id=h.engagement_id AND s.session_id=h.session_id LEFT JOIN work_runs w ON w.run_id=s.work_run_id LEFT JOIN eb_jobs j ON j.work_item_id=w.work_item_id WHERE h.engagement_id=?", principal.engagementId);
  const relevantJobIds = new Set(jobs.map(job => job.job_id));
  // 会话历史头每轮推进且仅服务上下文回放：仍逐头校验连续水位完整性，但只输出聚合摘要，不逐条进入冻结快照；
  // 与 plannerSnapshotDigests 一致，规划器自身会话头不计入摘要，避免规划器自写历史扰动语义摘要。
  let totalSegments = 0;
  let maxSequence = 0;
  let historySessions = 0;
  const historyJobs = new Set<string>();
  for (const head of histories) {
    if (head.job_id && !relevantJobIds.has(head.job_id)) continue;
    const segments = await tx.sql.all<{ sequence: number; content_hash: string; previous_hash: string | null }>("SELECT sequence,content_hash,previous_hash FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND sequence<=? ORDER BY sequence", principal.engagementId, head.session_id, head.sequence);
    let previous: string | null = null;
    for (const [index, segment] of segments.entries()) {
      if (segment.sequence !== index + 1 || segment.previous_hash !== previous) throw new DomainError("conflict", "Planner 历史连续水位损坏");
      previous = segment.content_hash;
    }
    if (segments.length !== head.sequence || previous !== head.head_hash) throw new DomainError("conflict", "Planner 历史头不对应连续水位");
    if (head.job_kind === "planner" || (head.job_id && modelAuditJobIds.has(head.job_id))) continue;
    historySessions += 1;
    totalSegments += Number(head.sequence);
    if (Number(head.sequence) > maxSequence) maxSequence = Number(head.sequence);
    if (head.job_id) historyJobs.add(head.job_id);
  }
  // 可分支会话：仅投影已登记 context_summary 脱敏摘要且链摘要连续的会话（有界），不恢复全量 domain="history" 条目。
  const forkableSessions: PlannerForkableSession[] = [];
  for (const ref of await tx.sql.all<{ session_id: string; content_hash: string }>("SELECT session_id,MIN(content_hash) AS content_hash FROM eb_committed_evidence_refs WHERE engagement_id=? AND kind='context_summary' GROUP BY session_id ORDER BY session_id LIMIT 16", principal.engagementId)) {
    const head = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_context_heads WHERE engagement_id=? AND session_id=?", principal.engagementId, ref.session_id);
    if (!head) continue;
    const chain = (await contextChainDigests(tx, principal.engagementId, ref.session_id, head.revision)).get(head.revision);
    const assignment = await tx.sql.get<{ assignment_id: string }>(
      "SELECT a.assignment_id FROM artifact_sessions s JOIN work_runs r ON r.run_id=s.work_run_id JOIN eb_jobs j ON j.work_item_id=r.work_item_id JOIN eb_assignments a ON a.job_id=j.job_id WHERE s.engagement_id=? AND s.session_id=? AND s.mode='run-bound' ORDER BY a.assignment_id LIMIT 1",
      principal.engagementId, ref.session_id,
    );
    if (!chain || !assignment) continue;
    forkableSessions.push({ sessionId: ref.session_id, assignmentId: assignment.assignment_id, contextRevisionRef: `${ref.session_id}:${head.revision}`, contextHeadHash: chain, redactedSummaryRef: ref.content_hash });
  }
  add("history_summary", "engagement", { totalSessions: historySessions, totalSegments, maxSequence, jobCount: historyJobs.size, forkableSessions });
  for (const board of await tx.sql.all<BoardRow>(
    "SELECT * FROM eb_boards WHERE engagement_id=? ORDER BY scope_id",
    principal.engagementId,
  )) add("board", board.scope_id, boardSnapshot(board));
  for (const candidate of await tx.sql.all<CandidateRow>(
    "SELECT * FROM eb_candidates WHERE engagement_id=? ORDER BY intake_sequence",
    principal.engagementId,
  )) add("candidate", candidate.candidate_id, candidateManifestItem(candidate));
  // 非终态待消化线索（L0）：不可当结论，但可派生验证任务或受控处置；终态线索已由发现/审核域表达。
  for (const lead of (await nonTerminalLeadProtection(tx, principal.engagementId)).rows) {
    const stats = await leadChainStats(tx, principal.engagementId, lead.leadId, lead.body.revision);
    add("lead", lead.leadId, {
      leadId: lead.leadId, revision: lead.body.revision, kind: lead.body.kind, status: lead.status as "undigested" | "assigned" | "deferred",
      priority: lead.priority, trustLevel: "L0", assetId: lead.assetId, statement: lead.body.statement,
      limitations: lead.body.limitations, recoveryEntry: lead.body.recoveryEntry, evidenceRefs: lead.body.evidenceRefs,
      originAssignmentId: lead.body.originAssignmentId, originObservationId: lead.body.originObservationId, originCandidateId: lead.body.originCandidateId,
      candidateId: lead.body.candidateId, derivedAssignmentId: lead.body.derivedAssignmentId,
      derivedAssignmentIds: stats.derivedAssignmentIds, derivationAttempts: stats.derivationAttempts, reason: lead.body.reason,
    });
  }
  // Swarm 有界协同留言板投影：优先保留 @planner 与高信号消息，受条目数（16）、字节（6KiB）与摘要长度（240字）三限，严格租户隔离。
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const rawCollabRows = await tx.sql.all<{
    message_id: string; sequence: number; kind: import("@taric/schemas").EbCollabMessageKind;
    author_member: string; mentions: string; work_group_id: string | null; assignment_id: string | null;
    trust_tier: import("@taric/schemas").EbCollabTrustTier; confidence: import("@taric/schemas").EbCollabConfidence;
    summary: string; correlation_id: string; hop_count: number; created_at: string;
  }>(
    "SELECT message_id,sequence,kind,author_member,mentions,work_group_id,assignment_id,trust_tier,confidence,summary,correlation_id,hop_count,created_at FROM eb_collab_messages WHERE engagement_id=? AND tenant_id=? ORDER BY sequence DESC LIMIT 200",
    principal.engagementId,
    tenantId,
  );
  const clipSummary = (text: string): string => text.length > MAX_SNAPSHOT_COLLAB_SUMMARY_CHARS ? `${text.slice(0, MAX_SNAPSHOT_COLLAB_SUMMARY_CHARS - 1)}…` : text;
  const collabEntries = rawCollabRows.map(row => ({
    messageId: row.message_id,
    sequence: Number(row.sequence),
    kind: row.kind,
    authorMember: row.author_member,
    mentions: JSON.parse(row.mentions) as string[],
    workGroupId: row.work_group_id,
    assignmentId: row.assignment_id,
    trustTier: row.trust_tier,
    confidence: row.confidence,
    summary: clipSummary(row.summary),
    correlationId: row.correlation_id,
    hopCount: Number(row.hop_count),
    createdAt: row.created_at,
  }));
  const collabPriority = (entry: typeof collabEntries[number]): number => {
    if (entry.mentions.includes("planner") || entry.kind === "stall_triage" || entry.kind === "operator_guidance") return 2;
    if (HIGH_SIGNAL_COLLAB_KINDS.has(entry.kind)) return 1;
    return 0;
  };
  collabEntries.sort((a, b) => collabPriority(b) - collabPriority(a) || b.sequence - a.sequence || a.messageId.localeCompare(b.messageId));
  const selectedCollab: typeof collabEntries = [];
  let collabBytes = 0;
  for (const entry of collabEntries) {
    if (selectedCollab.length >= MAX_SNAPSHOT_COLLAB_ITEMS) break;
    const cost = Buffer.byteLength(canonicalJson(entry as unknown as import("@taric/schemas").JsonValue), "utf8");
    if (collabBytes + cost > MAX_SNAPSHOT_COLLAB_BYTES) continue;
    selectedCollab.push(entry);
    collabBytes += cost;
  }
  selectedCollab.sort((a, b) => a.sequence - b.sequence || a.messageId.localeCompare(b.messageId));
  for (const entry of selectedCollab) add("collab_board", entry.messageId, entry);
  // Swarm 命名花名册成员投影：全部活跃成员 + 最近 16 个已退休成员，至多 64 条。
  const rawRosterRows = await tx.sql.all<{
    name: string; role_kind: import("@taric/schemas").EbRosterRoleKind; state: import("@taric/schemas").EbRosterMemberState;
    work_group_id: string | null; assignment_id: string | null; current_node_id: string | null;
    model_profile_ref: string | null; revision: number; updated_at: string;
  }>(
    "SELECT name,role_kind,state,work_group_id,assignment_id,current_node_id,model_profile_ref,revision,updated_at FROM eb_roster_members WHERE engagement_id=? AND tenant_id=? ORDER BY updated_at DESC,name ASC",
    principal.engagementId,
    tenantId,
  );
  const activeRoster = rawRosterRows.filter(row => row.state !== "retired");
  const retiredRoster = rawRosterRows.filter(row => row.state === "retired").slice(0, 16);
  const selectedRoster = [...activeRoster, ...retiredRoster].slice(0, MAX_SNAPSHOT_ROSTER_ITEMS).sort((a, b) => a.name.localeCompare(b.name));
  for (const row of selectedRoster) {
    add("roster", row.name, {
      name: row.name,
      roleKind: row.role_kind,
      state: row.state,
      workGroupId: row.work_group_id,
      assignmentId: row.assignment_id,
      currentNodeId: row.current_node_id,
      modelProfileRef: row.model_profile_ref,
      revision: Number(row.revision),
    });
  }
  items.sort((a, b) => PLANNER_SNAPSHOT_DOMAINS.indexOf(a.domain) - PLANNER_SNAPSHOT_DOMAINS.indexOf(b.domain) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { items, proof: observed.proof, modelAuditJobIds, modelAuditAuthAccountIds };
}

/** 校验有界态势建议简报：UTF-8 字节不超过 min(6144, maxBytes)，且 digest 严格等于 digest(content)（sha256(canonicalJson(content))）。 */
export function validateAdvisoryBrief(brief: AdvisoryBriefPayload): void {
  validateContract("plannerAdvisoryBrief", brief);
  const effectiveMax = Math.min(ADVISORY_BRIEF_MAX_BYTES, brief.maxBytes);
  if (Buffer.byteLength(brief.content, "utf8") > effectiveMax) {
    throw new DomainError("validation_error", `advisoryBrief 正文超过 UTF-8 字节上限（${effectiveMax}）`);
  }
  if (digest(brief.content) !== brief.digest) {
    throw new DomainError("validation_error", "advisoryBrief 摘要与正文不符");
  }
}

/** 校验有界规划便签：正文总 UTF-8 字节不超过 min(8192, maxBytes)，且 digest 严格等于 digest({ revision, entries })。 */
export function validatePlannerScratchpad(scratchpad: PlannerScratchpadPayload): void {
  validateContract("plannerScratchpad", scratchpad);
  const effectiveMax = Math.min(PLANNER_SCRATCHPAD_MAX_BYTES, scratchpad.maxBytes);
  const seen = new Set<string>();
  let totalTextBytes = 0;
  for (const entry of scratchpad.entries) {
    if (seen.has(entry.id)) {
      throw new DomainError("validation_error", `scratchpad 条目 id 重复：${entry.id}`);
    }
    seen.add(entry.id);
    totalTextBytes += Buffer.byteLength(entry.text, "utf8");
  }
  if (totalTextBytes > effectiveMax) {
    throw new DomainError("validation_error", `scratchpad 正文超过 UTF-8 字节上限（${effectiveMax}）`);
  }
  const normalizedEntries = scratchpad.entries.map(entry => ({ id: entry.id, text: entry.text }));
  if (digest({ revision: scratchpad.revision, entries: normalizedEntries }) !== scratchpad.digest) {
    throw new DomainError("validation_error", "scratchpad 摘要与内容不符");
  }
}

/** 完整证据含所有观察值；调度摘要排除水位噪声、自身预算消耗、只读 model_audit 作业与 advisoryBrief/scratchpad（防自唤醒）。 */
export function plannerSnapshotDigests(
  header: HeaderBody,
  items: PlannerSnapshotItem[],
  isolation?: { modelAuditJobIds?: ReadonlySet<string>; modelAuditAuthAccountIds?: ReadonlySet<string> },
) {
  const { advisoryBrief: _advisoryBrief, scratchpad: _scratchpad, ...semanticHeader } = header;
  const ignoredJobs = new Set(items.filter(item => item.domain === "job" && item.value.kind === "planner").map(item => item.id));
  // 隔离集合随快照写在 header 里：冻结时由调用方显式传入，回读方只凭 header 与条目即可复算出同一语义摘要
  const isolationSets = isolation ?? (header.digestIsolation
    ? { modelAuditJobIds: new Set(header.digestIsolation.modelAuditJobIds), modelAuditAuthAccountIds: new Set(header.digestIsolation.modelAuditAuthAccountIds) }
    : undefined);
  if (isolationSets?.modelAuditJobIds) {
    for (const id of isolationSets.modelAuditJobIds) ignoredJobs.add(id);
  }
  const ignoredAuthAccounts = isolationSets?.modelAuditAuthAccountIds ?? new Set<string>();
  const runs = items.filter((item): item is Extract<PlannerSnapshotItem, { domain: "run" }> => item.domain === "run");
  const ignoredRuns = new Set(runs.filter(item => item.value.jobId !== null && ignoredJobs.has(item.value.jobId)).map(item => item.id));
  const stoppedAttempts = new Set(items.filter(item => item.domain === "effect" && item.value.kind === "stop" && item.value.status === "applied").map(item => item.domain === "effect" ? item.value.attemptId : ""));
  const cleanTerminalIgnoredRuns = new Set(runs.filter(item => ignoredRuns.has(item.id) && ["failed", "cancelled", "lost"].includes(item.value.status) && item.value.attemptId !== null && stoppedAttempts.has(item.value.attemptId)).map(item => item.id));
  const semanticItems: unknown[] = [];
  for (const item of items) {
    if (item.domain === "job" && ignoredJobs.has(item.id)) continue;
    if (item.domain === "history" && item.value.jobId && ignoredJobs.has(item.value.jobId)) continue;
    if (item.domain === "run" && ignoredRuns.has(item.id)) {
      if (cleanTerminalIgnoredRuns.has(item.id)) continue;
      if (!["unknown", "lost"].includes(item.value.status) && !(item.value.leaseExpiresAt && item.value.leaseExpiresAt <= header.createdAt && !["completed", "failed", "cancelled"].includes(item.value.status))) continue;
    }
    if (item.domain === "effect" && ignoredRuns.has(item.value.runId)) {
      const run = runs.find(run => run.id === item.value.runId)!;
      const unresolvedStop = item.value.kind === "stop" && item.value.status !== "applied";
      const abandonedLaunch = item.value.kind === "launch" && ["completed", "failed", "cancelled", "lost"].includes(run.value.status) && !stoppedAttempts.has(item.value.attemptId);
      const expiredClaim = item.value.status === "applying" && item.value.claimExpiresAt !== null && item.value.claimExpiresAt <= header.createdAt;
      if (!unresolvedStop && !abandonedLaunch && !expiredClaim && item.value.status !== "unknown") continue;
    }
    if (item.domain === "provider" && ignoredJobs.has(item.value.jobId) && item.value.status !== "unknown") continue;
    // 只读 model_audit 空看板尚未产生实质条目时不扰动规划语义摘要
    if (item.domain === "board" && item.id.startsWith("observer-audit:") && item.value.items.length === 0) continue;
    // 花名册状态与例行派发/切换简报属可观测投影，不单独扰动规划语义摘要；高信号协同留言纳入语义摘要以触发及时重规划。
    if (item.domain === "roster") continue;
    if (item.domain === "collab_board" && !HIGH_SIGNAL_COLLAB_KINDS.has(item.value.kind)) continue;
    if (item.domain === "budget") {
      if (ignoredJobs.has(item.id.slice("job:".length)) && item.id.startsWith("job:") && !item.value.overdrawn) continue;
      if (ignoredAuthAccounts.has(item.id) && !item.value.overdrawn) continue;
      semanticItems.push({ domain: item.domain, id: item.id, value: { accountId: item.value.accountId, parentId: item.value.parentId, limits: item.value.limits, overdrawn: item.value.overdrawn } });
    } else semanticItems.push(item);
  }
  return { snapshotDigest: digest({ header, items }), semanticDigest: digest({ engagementId: semanticHeader.engagementId, scopeRevision: semanticHeader.scopeRevision, planRevision: semanticHeader.planRevision, processingAuthorizationRef: semanticHeader.processingAuthorizationRef, policyDigest: semanticHeader.policyDigest, items: semanticItems as import("@taric/schemas").JsonValue }) };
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

/** 启动一个新的 Solver 任务至少需要的预算（与 EZ-Buddy Planner 提示词里给 adaptive 分派的建议下限一致）。 */
export const MIN_SOLVER_TASK_COST = Object.freeze({ tokens: 500_000, bytes: 8_000_000, costMicros: 1_000_000 });

/**
 * 权威预算信号 `budgetExhaustedForNewSolver`：以冻结的预算账户判断是否已无法再启动一个 Solver 任务。
 * 参考成本取“最便宜的可行 Solver 任务”= 历史 Solver 任务分配与 Solver 授权预算中的最小值（避免把“还能跑小任务”误判为耗尽）；
 * 某个 Solver 授权账户链（授权账户 + 项目根账户）在该成本下三维（token/字节/费用）都有余额即可启动；全部不满足即为耗尽。
 * 该信号只引导 Planner 经 eb.planner.commit 合法收口（seal_ready / pause_project），宿主不得据此越权暂停项目。
 */
export function budgetExhaustedForNewSolver(items: readonly PlannerSnapshotItem[], solverAuthorizationRefs: ReadonlySet<string>, engagementId: string): boolean {
  const budgets = items.filter(item => item.domain === "budget").map(item => item.value as unknown as PlannerSnapshotBudget);
  const root = budgets.find(account => account.accountId === engagementId);
  const solverAccounts = budgets.filter(account => account.accountId.startsWith("authorization:") && solverAuthorizationRefs.has(account.accountId.slice("authorization:".length)));
  if (!root || solverAccounts.length === 0) return false;
  const solverAccountIds = new Set(solverAccounts.map(account => account.accountId));
  const solverJobs = budgets.filter(account => account.parentId !== null && solverAccountIds.has(account.parentId));
  const settled = (amounts: { tokens: number; bytes: number; costMicros: number }): boolean => amounts.tokens === 0 && amounts.bytes === 0 && amounts.costMicros === 0;
  // 已结算（无预留）且有实际消耗的 Solver 作业提供“真实任务成本”：作业上限可能被设成几乎整个授权账户，
  // 只按上限取参考成本会把“还能跑任务”误判为耗尽（实跑中每个作业上限≈整个账户，信号在首个作业后恒为 true，Planner 因此死锁）。
  // 没有作业预算账户时（快照未冻结 job: 账户），用授权账户的消耗除以绑定到它的已完成 Solver 作业数估算单任务成本
  const completedSolverJobs = (authorizationRef: string) => items
    .filter(item => item.domain === "job")
    .map(item => item.value as unknown as { kind: string; status: string; processingAuthorizationRef: string | null })
    .filter(job => job.kind === "solver" && job.status === "completed" && job.processingAuthorizationRef === authorizationRef).length;
  const referenceCosts = [
    // 下限：Planner 提示词建议的最小 Solver 任务预算（tokens 50 万、bytes 800 万）。授权上限只是封顶，不是任务成本：
    // 只按上限比较会在任何消耗之后都判定耗尽（实跑中剩余约 90% 时信号仍为 true）。
    MIN_SOLVER_TASK_COST,
    ...solverAccounts.map(account => account.limits),
    ...solverJobs.map(account => account.limits),
    ...solverJobs.filter(account => settled(account.reserved)).map(account => account.consumed),
    ...solverAccounts.flatMap(account => {
      const completed = completedSolverJobs(account.accountId.slice("authorization:".length));
      return completed > 0 ? [{ tokens: account.consumed.tokens / completed, bytes: account.consumed.bytes / completed, costMicros: account.consumed.costMicros / completed }] : [];
    }),
  ];
  // 各维度取正数最小值：已结算作业在某一维度消耗为 0 只表示没有数据，不代表该维度免费
  const minPositive = (values: number[]) => { const candidates = values.filter(value => value > 0); return candidates.length ? Math.min(...candidates) : 0; };
  const reference = {
    tokens: minPositive(referenceCosts.map(cost => cost.tokens)),
    bytes: minPositive(referenceCosts.map(cost => cost.bytes)),
    costMicros: minPositive(referenceCosts.map(cost => cost.costMicros)),
  };
  const fits = (account: PlannerSnapshotBudget) => (["tokens", "bytes", "costMicros"] as const).every(key => account.limits[key] - account.consumed[key] - account.reserved[key] >= reference[key]);
  return !solverAccounts.some(account => fits(account) && fits(root));
}

export async function plannerSnapshot(tx: EbTransaction, principal: EbPrincipal, request: EbPlannerSnapshotRequest, config: EzBuddyConfiguration): Promise<JsonObject> {
  if (principal.role !== "host" || request.engagementId !== principal.engagementId) throw new DomainError("authorization_error", "Planner 控制快照只允许同项目批准主机读取");
  const control = await requireControl(tx.sql, principal.engagementId, principal.id);
  if (request.mode === "read") {
    tx.auditSuppressed = true;
    const row = await tx.sql.get<{ header: string }>("SELECT header FROM eb_planner_snapshots WHERE snapshot_id=? AND engagement_id=? AND principal_id=?", request.snapshotId, principal.engagementId, principal.id);
    if (!row) throw new DomainError("authorization_error", "Planner 快照不属于当前项目主机");
    const header = JSON.parse(row.header) as PlannerSnapshotHeader;
    if (request.snapshotDigest !== header.snapshotDigest) throw new DomainError("stale_version", "Planner 快照摘要不符");
    if ("limit" in request) return await page(tx, principal, header, 0, request.limit, config) as unknown as JsonObject;
    if (!/^[A-Za-z0-9_-]+$/.test(request.cursor) || Buffer.from(request.cursor, "base64url").toString("base64url") !== request.cursor) throw new DomainError("invalid_cursor", "Planner 游标编码无效");
    const cursor = decodeCursor(request.cursor, OPERATION, principal, config);
    const next = await tx.sql.get<{ domain: string }>("SELECT domain FROM eb_planner_snapshot_items WHERE snapshot_id=? AND ordinal=?", header.snapshotId, cursor.offset);
    if (cursor.snapshotId !== header.snapshotId || cursor.snapshotDigest !== header.snapshotDigest || cursor.managerEpoch !== header.managerEpoch || cursor.executionGeneration !== header.executionGeneration || cursor.readSeq !== header.authoritySeq || cursor.order !== ORDER || !Number.isSafeInteger(cursor.offset) || Number(cursor.offset) <= 0 || !Number.isSafeInteger(cursor.limit) || Number(cursor.limit) < 1 || Number(cursor.limit) > 200 || cursor.domain !== next?.domain) throw new DomainError("invalid_cursor", "Planner 游标不属于固定快照、域或分页位置");
    return await page(tx, principal, header, Number(cursor.offset), Number(cursor.limit), config) as unknown as JsonObject;
  }
  if (request.advisoryBrief !== undefined) validateAdvisoryBrief(request.advisoryBrief);
  const prior = await priorRequest(tx, principal, OPERATION, request);
  if (prior) { tx.auditSuppressed = true; return prior; }
  const context = await plannerAuthorizationContext(tx, principal, request.processingAuthorizationRef, request.policyDigest);
  const readSeq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))!.seq);
  const { items, proof, modelAuditJobIds, modelAuditAuthAccountIds } = await freezeItems(tx, principal, context, request.processingAuthorizationRef, readSeq);
  await syncStateFoldNodes(tx, principal.engagementId, items);
  const totals = Object.fromEntries(PLANNER_SNAPSHOT_DOMAINS.map(domain => [domain, items.filter(item => item.domain === domain).length])) as PlannerSnapshotHeader["totals"];
  const solverAuthorizationRefs = new Set([
    context.authorization.plannerSnapshotPolicy!.solverProcessingAuthorizationRef,
    ...(context.authorization.plannerSnapshotPolicy?.modelProfileAuthorizations ?? []).map(entry => entry.processingAuthorizationRef),
  ]);
  const budgetExhausted = budgetExhaustedForNewSolver(items, solverAuthorizationRefs, principal.engagementId);
  // 便签只信任 Authority 表（经规划决定 scratchpadUpdate 写入），不信任客户端入参。
  const scratchpad = await readPlannerScratchpadPayload(tx, principal.engagementId);
  // 假设收敛计数只信任 Authority 表，且每次新冻结快照都先把陈旧的 verifying 收敛掉（宿主可能因候选集未变而不再 sync）。
  await healStaleVerifyingHypotheses(tx.sql, principal.engagementId, await tx.sql.now());
  const body: HeaderBody = { version: "eb.planner.snapshot/1", snapshotId: uuidv7(), engagementId: principal.engagementId, principalId: principal.id, principalRole: "host", managerEpoch: control.manager_epoch, executionGeneration: control.execution_generation, controlRevision: control.revision, productRevision: context.product.revision, scopeRevision: context.scope.scopeRevision, planRevision: context.plan.planRevision, authoritySeq: readSeq, createdAt: await tx.sql.now(), processingAuthorizationRef: request.processingAuthorizationRef, policyDigest: request.policyDigest, totals, totalItems: items.length, coverageProof: proof, unsupported: [], budgetExhaustedForNewSolver: budgetExhausted, hypothesisClosure: await hypothesisClosureOf(tx.sql, principal.engagementId), ...(request.advisoryBrief !== undefined ? { advisoryBrief: { digest: request.advisoryBrief.digest, maxBytes: request.advisoryBrief.maxBytes, content: request.advisoryBrief.content } } : {}), ...(scratchpad !== undefined ? { scratchpad } : {}) };
  const digestIsolation = { modelAuditJobIds: [...modelAuditJobIds], modelAuditAuthAccountIds: [...modelAuditAuthAccountIds] };
  const header = { ...body, digestIsolation, ...plannerSnapshotDigests({ ...body, digestIsolation }, items, { modelAuditJobIds, modelAuditAuthAccountIds }) };
  await tx.sql.run("INSERT INTO eb_planner_snapshots(snapshot_id,engagement_id,principal_id,header) VALUES(?,?,?,?)", header.snapshotId, principal.engagementId, principal.id, canonicalJson(header));
  for (const [ordinal, item] of items.entries()) await tx.sql.run("INSERT INTO eb_planner_snapshot_items(snapshot_id,ordinal,domain,item_id,body) VALUES(?,?,?,?,?)", header.snapshotId, ordinal, item.domain, item.id, canonicalJson(item));
  return rememberRequest(tx, principal, OPERATION, request, await page(tx, principal, header, 0, request.limit, config) as unknown as JsonObject);
}
