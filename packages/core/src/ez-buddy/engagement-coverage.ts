import type { CoverageCellBinding, EbPrincipal, ProjectCoverageInput } from "@taric/schemas";
import { createCoverageCell, evaluateCoverageGate } from "../coverage.js";
import type { CoverageDimension, CoverageCell } from "../coverage.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { productEngagement, productWrite, assertCurrentProductPlan } from "./engagement.js";
import { queryPlan, queryScope, queryTestItems } from "./engagement-scope.js";
import { transactionStore } from "./transaction.js";
import type { EbTransaction } from "./transaction.js";

export function coverageStatus(status: string): CoverageCellBinding["status"] {
 const states: Record<string, CoverageCellBinding["status"]> = { not_tested: "pending", queued: "pending", in_progress: "in_progress", tested_no_observation: "tested", positive: "tested", inconclusive: "blocked", blocked: "blocked", blocked_by_control: "blocked", not_applicable: "not_applicable" };
 if (!states[status]) throw new DomainError("conflict", "未知原生覆盖状态");
 return states[status];
}
export async function queryCoverage(tx: EbTransaction, engagementId: string, scopeRevision: string, planRevision: string) {
 const store = transactionStore(tx);
 const row = await tx.sql.get<{ manifest_ref: string }>("SELECT manifest_ref FROM eb_coverage_projections WHERE engagement_id=? AND plan_revision=? AND scope_revision=?", engagementId, planRevision, scopeRevision);
 if (!row) throw new DomainError("validation_error", "计划尚未建立真实覆盖清单");
 const manifest = (await store.get(row.manifest_ref))!;
 const bindings: CoverageCellBinding[] = [];
 const nativeCells: CoverageCell[] = [];
 let cursor: string | undefined, snapshotDigest: string | undefined, readSeq: number | undefined;
 do {
  const page = await store.coverageSnapshotPage({ engagement_id: engagementId, manifest_ref: manifest.id, manifest_digest: String(manifest.manifest_digest), scope_revision_ref: scopeRevision, policy_digest: String(manifest.policy_digest), include_candidates: true, visibility_mode: "complete", page_size: 100, ...(cursor ? { cursor } : {}) });
  if (snapshotDigest && (page.snapshot_digest !== snapshotDigest || page.read_seq !== readSeq)) throw new DomainError("conflict", "覆盖分页水位或摘要不一致");
  snapshotDigest = page.snapshot_digest; readSeq = page.read_seq;
  nativeCells.push(...page.cells as CoverageCell[]);
  for (const cell of page.cells) bindings.push({ cellId: String(cell.id), assetId: String(cell.resource_ref), testItemId: String(cell.operation), coverageManifestRef: manifest.id, scopeRevision, status: coverageStatus(String(cell.status)), nativeStatus: String(cell.status), gaps: evaluateCoverageGate([cell as CoverageCell]).gaps.map(g => g.kind) });
  cursor = page.next_cursor;
 } while (cursor);
 const gaps = evaluateCoverageGate(nativeCells).gaps;
 for (const binding of bindings) binding.gaps = gaps.filter(gap => gap.cell_ids.includes(binding.cellId)).map(gap => gap.kind);
 return { manifestRef: manifest.id, bindings, snapshotDigest: snapshotDigest!, readSeq: readSeq! };
}
export async function projectCoverage(tx: EbTransaction, actor: EbPrincipal, input: ProjectCoverageInput) {
 return productWrite(tx, actor, "eb.coverage.project", input, async (_record, metadata) => {
  if (input.scopeRevision !== metadata.currentScopeRevision || input.planRevision !== metadata.currentPlanRevision) throw new DomainError("stale_version", "覆盖必须绑定当前范围和计划");
  await assertCurrentProductPlan(tx.sql, actor.engagementId, metadata);
  const existing = await tx.sql.get("SELECT manifest_ref FROM eb_coverage_projections WHERE engagement_id=? AND plan_revision=?", actor.engagementId, input.planRevision);
  if (existing) return queryCoverage(tx, actor.engagementId, input.scopeRevision, input.planRevision);
  const plan = await queryPlan(tx, actor.engagementId), scope = await queryScope(tx, actor.engagementId), items = await queryTestItems(tx, actor.engagementId);
  const dimensions: CoverageDimension[] = [];
  for (const id of plan.testItemIds) {
    const item = items.find(i => i.testItemId === id)!;
    for (const assetId of item.applicableAssetIds) dimensions.push({ resource_ref: assetId, test_category: item.actionCategory, operation: item.testItemId, conditions: [`plan:${plan.planRevision}`] });
  }
  if (!dimensions.length || dimensions.length > 500) throw new DomainError("validation_error", "覆盖投影必须包含 1 至 500 个单元");
  const store = transactionStore(tx);
  const manifest = await store.commitCoverageManifest({ engagement_id: actor.engagementId, scope_revision_ref: scope.scopeRevision, policy_digest: scope.digest, expected_cells: dimensions, principal: actor.id });
  for (const dimension of dimensions) await createCoverageCell(store, { engagement_id: actor.engagementId, ...dimension, scope_revision_ref: scope.scopeRevision, policy_digest: scope.digest, status: "not_tested", limitations: [] });
  await tx.sql.run("INSERT INTO eb_coverage_projections(plan_revision,engagement_id,scope_revision,manifest_ref) VALUES(?,?,?,?)", input.planRevision, actor.engagementId, scope.scopeRevision, manifest.id);
  if (metadata.status !== "paused") metadata.status = "ready";
  return queryCoverage(tx, actor.engagementId, scope.scopeRevision, input.planRevision);
 });
}
