import { isTargetAssignmentJobKind } from "./job-kinds.js";
import type { EbPrincipal, EbJobExecution, EbScopePermitInput, EbScopeValidation, EbProcessingAuthorizeRequest, JsonObject } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import { scopeTargetContains } from "../scope-revision.js";
import type { EbTransaction } from "./transaction.js";
import { queryScopeProjection, queryAssets } from "./engagement-scope.js";
import { productEngagement, assertCurrentProductPlan } from "./engagement.js";
import { transactionStore } from "./transaction.js";
import { validateExecution } from "./jobs.js";
import type { JobRow } from "./processing-authorization.js";
import type { ProviderBinding } from "./provider-budget.js";
import { catalogSource } from "./reports.js";
import { credentialMetadata } from "./credentials.js";

const CREDENTIAL_KEYS = new Set(["token", "access_token", "secret", "client_secret", "key", "api_key", "apikey", "password", "signature", "auth", "authorization", "credential", "session", "jwt"]);

export async function validateScope(tx: EbTransaction, principal: EbPrincipal, input: EbScopePermitInput): Promise<EbScopeValidation> {
  if (principal.role !== "host" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "范围准入只能由当前可信宿主检查");
  const store = transactionStore(tx), engagement = await productEngagement(store, tx.sql, principal.engagementId);
  const control = await tx.sql.get<{ launch_gate: string; owner_host: string }>("SELECT launch_gate,owner_host FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  if (!engagement.active || engagement.status !== "running" || control?.launch_gate !== "open") throw new DomainError("stale_version", "项目暂停、失活或执行门已经关闭");
  if (control.owner_host !== principal.id) throw new DomainError("authorization_error", "当前项目属于其他监管宿主");
  if (engagement.currentScopeRevision !== input.scopeRevision) throw new DomainError("stale_version", "范围修订已经失效");
  const projection = await queryScopeProjection(tx, principal.engagementId, input.scopeRevision);
  const now = Date.parse(await tx.sql.now());
  if (now < Date.parse(projection.validFrom) || now >= Date.parse(projection.validUntil)) throw new DomainError("stale_version", "范围有效时间窗已经失效");
  await tx.assertFence(principal, input.fence);
  const job = await tx.sql.get<JobRow>("SELECT * FROM eb_jobs WHERE engagement_id=? AND work_item_id=?", principal.engagementId, input.fence.workItemId);
  if (!job || !isTargetAssignmentJobKind(job.kind)) throw new DomainError("authorization_error", "只有已正式分派的 Solver/Retester 任务可以访问目标");
  if (job.status !== "running" || job.active_run_ref !== input.fence.runId) throw new DomainError("stale_version", "工具执行没有当前运行的 Job");
  await validateExecution(tx, principal, { jobId: job.job_id, workItemId: job.work_item_id, kind: job.kind as EbJobExecution["kind"], fence: input.fence, input: JSON.parse(job.input_body) });
  const product = await store.get(principal.engagementId);
  await assertCurrentProductPlan(tx.sql, principal.engagementId, product!.eb_workbench as unknown as import("@taric/schemas").EngagementMetadata);
  const assignment = await tx.sql.get<{ task_manifest: string; scope_revision: string; phase: string; deadline_at: string }>("SELECT task_manifest,scope_revision,phase,deadline_at FROM eb_assignments WHERE engagement_id=? AND job_id=?", principal.engagementId, job.job_id);
  if (!assignment || assignment.scope_revision !== input.scopeRevision || assignment.phase !== "executing" || Date.parse(assignment.deadline_at) <= now) throw new DomainError("stale_version", "工具分派阶段、范围或期限已经失效");
  const manifest = JSON.parse(assignment.task_manifest) as { coverageCellRefs?: string[]; species?: string; assetScope?: string[]; sourceRefs: string[]; credentialRefs: string[] };
  const assets = await queryAssets(tx, principal.engagementId), asset = assets.find(item => item.assetId === input.assetId);
  if (!asset || !projection.allowedAssetIds.includes(input.assetId)) throw new DomainError("scope_violation", "工具资产不属于当前范围");
  let assigned = false;
  if (manifest.species === "adaptive") {
    assigned = Array.isArray(manifest.assetScope) && manifest.assetScope.includes(input.assetId);
  } else {
    for (const ref of Array.isArray(manifest.coverageCellRefs) ? manifest.coverageCellRefs : []) {
      const cell = await store.get(ref);
      if (cell?.engagement_id === principal.engagementId && cell.resource_ref === input.assetId && cell.test_category === input.actionKind) assigned = true;
    }
  }
  if (!assigned) throw new DomainError("scope_violation", "资产没有分派给当前 Solver");
  let url: URL;
  const isCommand = input.method === "COMMAND";
  try { url = new URL(input.target); } catch { throw new DomainError("scope_violation", isCommand ? "命令目标必须是规范 URL" : "目标必须是规范 HTTP URL"); }
  const protocol = url.protocol.slice(0, -1), host = url.hostname.replace(/^\[|\]$/g, "");
  const actualPort = Number(url.port || (protocol === "http" ? 80 : protocol === "https" ? 443 : 0));
  const canonicalHost = ["url", "service"].includes(asset.kind) ? new URL(asset.canonicalTarget).hostname.replace(/^\[|\]$/g, "") : asset.canonicalTarget;
  const supportedProtocol = isCommand ? ["http", "https", "tcp", "udp"].includes(protocol) : ["http", "https"].includes(protocol);
  const methodAllowed = isCommand || projection.transportPolicy.methods.includes(input.method);
  if (url.username || url.password || url.hash || !supportedProtocol || host !== canonicalHost || !projection.allowedProtocols.includes(protocol as "http" | "https" | "tcp" | "udp") || actualPort !== input.port || !projection.allowedPorts.includes(actualPort) || !projection.allowedActions.includes(input.actionKind) || projection.forbiddenActions.includes(input.actionKind) || !methodAllowed || !projection.allowedHosts.some(target => scopeTargetContains(target, host)) || projection.excludedTargets.some(target => scopeTargetContains(target, host))) throw new DomainError("scope_violation", "目标、端口、协议、方法或动作不在当前资产批准范围");
  for (const key of url.searchParams.keys()) if (CREDENTIAL_KEYS.has(key.toLowerCase())) throw new DomainError("authorization_error", "目标 URL 不能携带凭据参数");
  if (input.credentialRef !== null && (projection.credentialUseRule.mode !== "named_refs_only" || !projection.credentialUseRule.allowedRefs.includes(input.credentialRef))) throw new DomainError("authorization_error", "凭据引用没有被当前范围明确批准");
  if (input.credentialRef !== null && !manifest.credentialRefs.includes(input.credentialRef)) throw new DomainError("authorization_error", "凭据没有冻结到当前分派");
  const credential = input.credentialRef === null ? null : await credentialMetadata(tx.sql, principal.engagementId, principal.id, input.credentialRef);
  const binding = await tx.sql.get<ProviderBinding>("SELECT * FROM eb_provider_job_bindings WHERE engagement_id=? AND job_id=?", principal.engagementId, job.job_id);
  if (!binding || binding.authorization_ref !== input.processingAuthorizationRef) throw new DomainError("authorization_error", "处理授权不属于当前冻结 Job");
  if (binding.plan_revision !== engagement.currentPlanRevision) throw new DomainError("stale_version", "任务批准计划已经变更");
  const authorizationRow = await tx.sql.get<{ body: string; source_hashes: string }>("SELECT body,source_hashes FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", principal.engagementId, input.processingAuthorizationRef);
  const authorization = authorizationRow ? JSON.parse(authorizationRow.body) as EbProcessingAuthorizeRequest : undefined;
  if (!authorization || !authorization.roles.includes("solver") || authorization.approvalRef !== JSON.parse(binding.approval_body).approvalRef || Date.parse(authorization.expiresAt) <= now) throw new DomainError("authorization_error", "Solver 处理授权不存在、用途不符或已经过期");
  const hashes = JSON.parse(authorizationRow!.source_hashes) as Record<string, string>, sourceHashes: Record<string, string> = {};
  for (const ref of authorization.sourceRefs) {
    const source = await catalogSource(tx, principal, ref);
    const session = source ? await tx.sql.get<{ owner_host: string | null; mode: string; work_run_id: string | null }>("SELECT owner_host,mode,work_run_id FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, source.sessionId) : undefined;
    if (!source || !session || source.row.content_hash !== hashes[ref] || session.owner_host !== null && session.owner_host !== principal.id) throw new DomainError("authorization_error", "批准来源的项目、宿主 ACL 或摘要已经失效");
    sourceHashes[ref] = hashes[ref]!;
  }
  for (const ref of input.sourceRefs) if (!authorization.sourceRefs.includes(ref) || !manifest.sourceRefs.includes(ref) || !projection.sourceRefs.includes(ref)) throw new DomainError("authorization_error", "来源没有同时绑定 Scope、分派和处理授权");
  const expiresAt = new Date(Math.min(now + 30000, Date.parse(projection.validUntil), Date.parse(authorization.expiresAt), Date.parse(binding.deadline_at), Date.parse(assignment.deadline_at))).toISOString();
  if (Date.parse(expiresAt) <= now) throw new DomainError("stale_version", "工具准入期限已经失效");
  return { policyDigest: projection.policyDigest, scopeRevision: projection.scopeRevision, requestDigest: input.requestDigest, fence: input.fence, expiresAt, jobId: job.job_id, asset, projection, sourceHashes, credential };
}
