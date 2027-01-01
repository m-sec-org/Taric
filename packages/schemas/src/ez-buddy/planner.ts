import type { TransportPolicy, ProviderApproval } from "./engagement.js";
import type { EbJobExecution, EbFence } from "../types.js";

export type PlannerAuthorizationSelection = { processingAuthorizationRef: string; policyDigest: string };
export type PlannerAuthorizationQueryRequest = { engagementId: string };
export type PlannerAuthorizationQueryResult = { selection: PlannerAuthorizationSelection | null };

export type PlannerDecisionTarget = { assetId: string; testItemIds: string[]; parentLeadIds?: string[] };
/** 受控线索处置建议：只允许 defer/dismiss，仍须 Authority 事务校验理由、证据限制与策略约束。 */
export type PlannerLeadDisposition = { leadId: string; action: "defer" | "dismiss"; reason: string };
export type PlannerLeadAssignment = { leadId: string; assignmentId: string; revision: number };
export type PlannerContextForkSource = {
  predecessorAssignmentId: string;
  predecessorRosterName?: string;
  contextRevisionRef: string;
  contextHeadHash: string;
  historyWatermark: number;
  redactedSummaryRef: string;
  redacted: true;
  forkDepth: number;
};
/** §7.15 WorkGroup 分片上限（与 core.schema.json dispatch_adaptive_batch.shards.maxItems 及 plannerCommitResult.shards.maxItems 一致）。 */
export const MAX_WORK_GROUP_SHARDS = 8;

export type PlannerAdaptiveBatchShard = {
  assetScope: string[];
  directiveBrief: string;
  sourceRefs: string[];
  predecessorAssignmentIds: string[];
  priorEvidenceRefs: string[];
  contextIds: string[];
  budget: PlannerBudgetAmounts;
  /** 可选覆盖工作组 directiveBrief 的分片简报（§7.15）。 */
  sliceBrief?: string;
  rosterName?: string;
  workGroupId?: string;
  modelProfileRef?: string;
  forkSource?: PlannerContextForkSource;
  positiveTargetCellRefs?: string[];
  /** 本次分片要验证的 Authority 威胁假设（至多 4 个，必须已由 eb.hypothesis.sync 落在当前项目）。 */
  hypothesisNodeIds?: string[];
};
export type PlannerAdaptiveBatchShardEffect = {
  shardIndex: number;
  assignmentId: string;
  jobId: string;
  workItemId: string;
  assetScope: string[];
  dispatchState: "queued_ready" | "capacity_deferred";
  rosterName?: string;
  workGroupId?: string;
  modelProfileRef?: string;
};
export type PlannerScratchpadEntry = { id: string; text: string };
/** 有界规划便签载荷：纳入快照证据摘要（snapshotDigest）与冻结 header，严格排除出 semanticDigest 防自唤醒。digest = sha256(canonicalJson({ revision, entries }))。 */
export type PlannerScratchpadPayload = { revision: number; entries: PlannerScratchpadEntry[]; maxBytes: number; digest: string };
/** 规划决定携带的便签整表更新：expectedRevision 对 eb_planner_scratchpads 做域级 CAS（不触碰 control.revision）；超限条目由 Authority 确定性淘汰并归档。 */
export type PlannerScratchpadUpdate = { expectedRevision: number; entries: PlannerScratchpadEntry[] };
/** 被 8192B 上限淘汰的便签条目：recoveryEntry 是 12-08 §7.8 恢复入口，不进入快照头与 semanticDigest。 */
export type PlannerArchivedScratchpadEntry = { engagementId: string; revision: number; entry: PlannerScratchpadEntry; recoveryEntry: string; archivedAt: string };
export type PlannerScratchpadQueryRequest = { engagementId: string };
export type PlannerScratchpadQueryResult = { engagementId: string; revision: number; entries: PlannerScratchpadEntry[]; archived: PlannerArchivedScratchpadEntry[]; maxBytes: number };
export type PlannerDecisionContent = { scratchpadUpdate?: PlannerScratchpadUpdate } & (
  | { kind: "dispatch"; targets: PlannerDecisionTarget[]; reason: string }
  | {
      kind: "dispatch_adaptive";
      targets: [];
      reason: string;
      assetScope: string[];
      directiveBrief: string;
      sourceRefs: string[];
      predecessorAssignmentIds: string[];
      priorEvidenceRefs: string[];
      contextIds: string[];
      budget: PlannerBudgetAmounts;
      rosterName?: string;
      workGroupId?: string;
      modelProfileRef?: string;
      forkSource?: PlannerContextForkSource;
      positiveTargetCellRefs?: string[];
      hypothesisNodeIds?: string[];
    }
  | {
      kind: "dispatch_adaptive_batch";
      targets: [];
      reason: string;
      shards: PlannerAdaptiveBatchShard[];
      workGroupId?: string;
      /** §7.15 工作组字段：分片预算之和不得超过 groupBudget；未指定 rosterName 的分片按 `${groupSlug}-${idx + 1}` 命名。 */
      groupSlug: string;
      directiveBrief: string;
      groupBudget: PlannerBudgetAmounts;
      completionMode: "incremental_wake" | "quorum_wake";
    }
  | {
      kind: "stop_assignment";
      targets: [];
      reason: string;
      assignmentId: string;
      settlementRounds?: number;
    }
  | {
      kind: "stop_work_group";
      targets: [];
      reason: string;
      workGroupId: string;
      settlementRounds?: number;
    }
  | { kind: "hold" | "pause_project" | "seal_ready"; targets: []; reason: string }
  /** §7.2 检查点切档：modelProfileRef 指向 plan.modelProfiles 中的档位；checkpointRef 必须是前身 Run 已提交的真实检查点。 */
  | { kind: "continue_assignment"; reviewCaseId: string; missingItemIds: string[]; targets: []; reason: string; modelProfileRef?: string; checkpointRef?: string }
  | { kind: "dispose_leads"; targets: []; reason: string; dispositions: PlannerLeadDisposition[] }
);
export type PlannerModelEvidence = { providerAttemptId: string; sessionId: string; inputContextRevision: number; outputContextRevision: number; assistantSequence: number };
export type PlannerCommitRequest = { version: "eb.planner.commit/1"; engagementId: string; requestId: string; execution: EbJobExecution; decision: PlannerDecision; modelEvidence: PlannerModelEvidence };
export type PlannerAssignmentEffect = { assetId: string; testItemId: string; cellId: string; assignmentId: string; jobId: string; workItemId: string };
type PlannerCommitResultBase = { version: "eb.planner.commit/1"; engagementId: string; jobId: string; decisionId: string; decisionDigest: string; resultRef: string; resultDigest: string; currentControlRevision: number };
export type PlannerCommitResult = PlannerCommitResultBase & (
  | { kind: "dispatch"; effect: { kind: "assignments"; assignments: PlannerAssignmentEffect[]; leadAssignments?: PlannerLeadAssignment[] } }
  | { kind: "dispatch_adaptive"; effect: { kind: "adaptive_assignment"; assignmentId: string; jobId: string; workItemId: string; assetScope: string[]; rosterName?: string; workGroupId?: string; modelProfileRef?: string } }
  | { kind: "dispatch_adaptive_batch"; effect: { kind: "adaptive_batch_assignments"; shards: PlannerAdaptiveBatchShardEffect[]; readyCount: number; deferredCount: number; workGroupId?: string } }
  | { kind: "stop_assignment"; effect: { kind: "assignment_stop_requested"; assignmentId: string; jobId: string; settlementRounds: number; previousPhase: string; nextPhase: string; revision: number } }
  | { kind: "stop_work_group"; effect: { kind: "work_group_stop_requested"; workGroupId: string; settlementRounds: number; cancelledAssignmentIds: string[]; settlingAssignmentIds: string[]; revision: number } }
  | { kind: "hold"; effect: { kind: "none" } }
  | { kind: "pause_project"; effect: { kind: "project_paused"; revision: number; controlRevision: number } }
  | { kind: "seal_ready"; effect: { kind: "seal_intent" } }
  | { kind: "continue_assignment"; effect: { kind: "assignment_continuation"; predecessorAssignmentId: string; successorAssignmentId: string; jobId: string; workItemId: string; reviewCaseId: string; missingItemIds: string[]; modelProfileRef: string | null; checkpointRef: string | null; relayReclaimId: string } }
  | { kind: "dispose_leads"; effect: { kind: "lead_dispositions"; dispositions: { leadId: string; status: "deferred" | "dismissed"; revision: number }[] } }
);
export type PlannerStoredCommitResult = PlannerCommitResult | (PlannerCommitResultBase & (
  | { kind: "dispatch"; effect: { kind: "assignment"; assignmentId: string; jobId: string; workItemId: string } }
  | { kind: "hold"; effect: { kind: "none" } }
));
export type PlannerProgressObservation = { reason: "input_too_large" } | { reason: "mandatory_input_too_large" } | { reason: "reservation_unavailable"; sessionId: string; inputContextRevision: number } | { reason: "output_invalid"; providerAttemptId: string; sessionId: string; assistantSequence: number } | { reason: "interrupted"; stage: "initialize" | "provider" | "history" | "commit" };
export type PlannerProgressRequest = { version: "eb.planner.progress/1"; engagementId: string; requestId: string; jobId: string; fence: EbFence; observation: PlannerProgressObservation };
export type PlannerProgressReceipt = { version: "eb.planner.progress/1"; engagementId: string; jobId: string; progressId: string; observedAt: string; principalId: string; attribution: "host_observed"; observation: PlannerProgressObservation };
export type PlannerQueryRequest = { version: "eb.planner.query/1"; engagementId: string; jobId: string };
export type PlannerQueryResult = { version: "eb.planner.query/1"; engagementId: string; jobId: string } & ({ state: "pending" } | { state: "host_blocked"; progress: PlannerProgressReceipt } | { state: "committed"; decision: PlannerDecision; receipt: PlannerStoredCommitResult });

export type PlannerBudgetAmounts = { tokens: number; bytes: number; costMicros: number };
export type PlannerBudgetLimits = { tokens: number; bytes: number; costMicros: number; currency: string };
export type PlannerSnapshotScope = { scopeRevision: string; assetIds: (string)[]; excludedTargets: (string)[]; allowedActionCategories: (string)[]; forbiddenActions: (string)[]; allowedProtocols: (string)[]; allowedPorts: (number)[]; validFrom: string; validUntil: string; digest: string; transportPolicy: TransportPolicy };
export type PlannerSnapshotPlan = { planRevision: string; scopeRevision: string; testItemIds: (string)[]; priorities: ({ testItemId: string; priority: number })[]; plannerPolicy: { promptDigest: string; modelRef: string }; providerApproval: ProviderApproval; providerApprovals?: import("./engagement.js").ProviderApprovals; providerRatesByRole?: import("./engagement.js").ProviderRatesByRole; modelProfiles?: import("./engagement.js").ModelProfiles; providerApprovalsByProfile?: import("./engagement.js").ProviderApprovalsByProfile; providerRatesByProfile?: import("./engagement.js").ProviderRatesByProfile; providerRates: { inputMicrosPerMillion: number; outputMicrosPerMillion: number; cacheReadMicrosPerMillion: number; cacheWriteMicrosPerMillion: number }; concurrencyLimit: number; budgets: { deadlineAt: string; tokenLimit: number; bytesLimit: number; costLimitMicros: number; currency: string; perAssignmentSoftCap?: import("./engagement.js").PerAssignmentSoftCap }; autoDispatch: boolean; pausePolicy: { onBudgetExhausted: "pause"; onScopeExpiry: "pause" }; leadRetestPolicy?: import("./engagement.js").LeadRetestPolicy };
export type PlannerSnapshotAsset = { assetId: string; kind: "url" | "domain" | "ip" | "host" | "service"; canonicalTarget: string; tags: (string)[]; version: number };
export type PlannerSnapshotTestItem = { testItemId: string; actionCategory: string; applicableAssetIds: (string)[]; acceptanceCriteria: (string)[]; requiredEvidenceKinds: (string)[]; riskTags: (string)[]; version: number };
export type PlannerSnapshotCoverage = { cellId: string; assetId: string; testItemId: string; version: number; status: string; gaps: (string)[] };
export type PlannerSnapshotAssignment = { assignmentId: string; jobId: string; scopeRevision: string; phase: string; revision: number; deadlineAt: string; coverageCellRefs: (string)[]; species?: "coverage" | "adaptive"; assetScope?: string[] };
export type PlannerSnapshotJob = { jobId: string; planRevision: string | null; processingAuthorizationRef: string | null; kind: string; status: string; inputDigest: string; activeRunRef: string | null; nextAttemptAt: string | null; resultRef: string | null; holdReason?: string | null };
export type PlannerSnapshotRun = { runId: string; jobId: string | null; status: string; generation: number; leaseExpiresAt: string | null; attemptId: string | null };
export type PlannerSnapshotEffect = { effectId: string; runId: string; attemptId: string; kind: string; status: string; managerEpoch: number; receiptRef: string | null; claimExpiresAt: string | null };
export type PlannerSnapshotAction = { actionId: string; runId: string; generation: number; status: string };
export type PlannerSnapshotProvider = { providerAttemptId: string; jobId: string; runId: string; status: string; revision: number };
/** 冻结时替代已结案 action 明细的聚合摘要：覆盖全部动作（含已结案）的状态计数；未决动作仍以完整明细条目输出。 */
export type PlannerSnapshotActionSummary = { total: number; byStatus: Record<string, number> };
/** 冻结时替代 history 会话头明细的聚合摘要。 */
export type PlannerForkableSession = { sessionId: string; assignmentId: string; contextRevisionRef: string; contextHeadHash: string; redactedSummaryRef: string };
export type PlannerSnapshotHistorySummary = { totalSessions: number; totalSegments: number; maxSequence: number; jobCount: number; forkableSessions?: PlannerForkableSession[] };
/** 冻结时替代 provider 请求明细的聚合摘要：全部请求按状态计数。 */
export type PlannerSnapshotProviderSummary = { total: number; byStatus: Record<string, number> };
export type PlannerSnapshotReview = {
  reviewCaseId: string;
  /** 前身 Run 最新已提交检查点（awaiting_planner 时供 continue_assignment.checkpointRef 引用）。 */
  latestCheckpointRef?: string | null;
  assignmentId: string;
  reportId: string;
  reportRevision: number;
  assemblyId: string;
  phase: string;
  snapshotRevision: number;
  snapshotHash: string | null;
  missingItemIds?: string[];
  nonVerifiedItems?: { itemId: string; verdict: string }[];
};
export type PlannerSnapshotBudget = { accountId: string; parentId: string | null; state: "initialized" | "not_initialized"; limits: PlannerBudgetLimits; consumed: PlannerBudgetAmounts; reserved: PlannerBudgetAmounts; revision: number; overdrawn: boolean };
export type PlannerSnapshotHistory = { sessionId: string; jobId: string | null; sequence: number; headHash: string | null };
/** 冻结的非终态待消化线索（L0）：不可当结论，但可派生验证任务或受控处置。 */
export type PlannerSnapshotLead = { leadId: string; revision: number; kind: import("./lead.js").EbLeadKind; status: "undigested" | "assigned" | "deferred"; priority: number; trustLevel: "L0"; assetId: string; statement: string; limitations: string[]; recoveryEntry: string; evidenceRefs: import("./candidate.js").EbSourceRef[]; originAssignmentId: string | null; originObservationId: string | null; originCandidateId: string | null; candidateId: string; derivedAssignmentId: string | null; derivedAssignmentIds: string[]; derivationAttempts: number; reason: string | null };
/** 冻结的 Swarm 协同留言板有界条目（优先 @planner 与高信号协同事实，已脱敏）。 */
export type PlannerSnapshotCollabMessage = {
  messageId: string;
  sequence: number;
  kind: import("./collab.js").EbCollabMessageKind;
  authorMember: string;
  mentions: string[];
  workGroupId: string | null;
  assignmentId: string | null;
  trustTier: import("./collab.js").EbCollabTrustTier;
  confidence: import("./collab.js").EbCollabConfidence;
  summary: string;
  correlationId: string;
  hopCount: number;
  createdAt: string;
};
/** 冻结的 Swarm 命名花名册成员状态摘要。 */
export type PlannerSnapshotRosterMember = {
  name: string;
  roleKind: import("./collab.js").EbRosterRoleKind;
  state: import("./collab.js").EbRosterMemberState;
  workGroupId: string | null;
  assignmentId: string | null;
  currentNodeId: string | null;
  modelProfileRef: string | null;
  revision: number;
};
export type PlannerSnapshotItem = { domain: "scope"; id: string; value: PlannerSnapshotScope } | { domain: "plan"; id: string; value: PlannerSnapshotPlan } | { domain: "asset"; id: string; value: PlannerSnapshotAsset } | { domain: "test_item"; id: string; value: PlannerSnapshotTestItem } | { domain: "coverage"; id: string; value: PlannerSnapshotCoverage } | { domain: "assignment"; id: string; value: PlannerSnapshotAssignment } | { domain: "job"; id: string; value: PlannerSnapshotJob } | { domain: "run"; id: string; value: PlannerSnapshotRun } | { domain: "effect"; id: string; value: PlannerSnapshotEffect } | { domain: "action"; id: string; value: PlannerSnapshotAction } | { domain: "provider"; id: string; value: PlannerSnapshotProvider } | { domain: "review"; id: string; value: PlannerSnapshotReview } | { domain: "budget"; id: string; value: PlannerSnapshotBudget } | { domain: "history"; id: string; value: PlannerSnapshotHistory } | { domain: "board"; id: string; value: EbBoardSnapshot } | { domain: "candidate"; id: string; value: EbCandidateManifestItem } | { domain: "lead"; id: string; value: PlannerSnapshotLead } | { domain: "collab_board"; id: string; value: PlannerSnapshotCollabMessage } | { domain: "roster"; id: string; value: PlannerSnapshotRosterMember } | { domain: "action_summary"; id: string; value: PlannerSnapshotActionSummary } | { domain: "history_summary"; id: string; value: PlannerSnapshotHistorySummary } | { domain: "provider_summary"; id: string; value: PlannerSnapshotProviderSummary };
export type PlannerCoverageProof = { manifestRef: string; manifestDigest: string; readSeq: number; snapshotDigest: string; expectedCount: number; domainCount: number; returnedCount: number; expectedComplete: boolean; manifestBindingVerified: boolean; missingComplete: boolean; missingCount: number; unexpectedCount: number; complete: boolean; truncated: boolean };
/** 有界只读态势建议简报：纳入快照证据摘要（snapshotDigest）与冻结提示词，严格排除出 semanticDigest 防自唤醒。digest = sha256(canonicalJson(content))。 */
export type AdvisoryBriefPayload = { digest: string; maxBytes: number; content: string };
export type PlannerSnapshotHeader = { version: "eb.planner.snapshot/1"; snapshotId: string; engagementId: string; principalId: string; principalRole: "host"; managerEpoch: number; executionGeneration: number; controlRevision: number; productRevision: number; scopeRevision: string; planRevision: string; authoritySeq: number; createdAt: string; processingAuthorizationRef: string; policyDigest: string; totals: { scope: number; plan: number; asset: number; test_item: number; coverage: number; assignment: number; job: number; run: number; effect: number; action: number; provider: number; review: number; budget: number; history: number; board: number; candidate: number; lead: number; collab_board?: number; roster?: number; action_summary?: number; history_summary?: number; provider_summary?: number  }; totalItems: number; coverageProof: PlannerCoverageProof; unsupported: []; advisoryBrief?: AdvisoryBriefPayload; scratchpad?: PlannerScratchpadPayload; snapshotDigest: string; semanticDigest: string ; budgetExhaustedForNewSolver?: boolean; hypothesisClosure?: import("./hypothesis.js").EbHypothesisClosure; digestIsolation?: { modelAuditJobIds: string[]; modelAuditAuthAccountIds: string[] } };
export type EbPlannerSnapshotResult = { header: PlannerSnapshotHeader; items: (PlannerSnapshotItem)[]; offset: number; complete: boolean; nextCursor?: string };
export type PlannerDecision = { version: 1; requestId: string; engagementId: string; expectedRevision: number; snapshotDigest: string; scopeRevision: string; planRevision: string; policyDigest: string } & PlannerDecisionContent;
export type EbPlannerSnapshotRequest = { engagementId: string; mode: "create"; requestId: string; processingAuthorizationRef: string; policyDigest: string; limit: number; advisoryBrief?: AdvisoryBriefPayload } | { engagementId: string; mode: "read"; snapshotId: string; snapshotDigest: string; cursor: string } | { engagementId: string; mode: "read"; snapshotId: string; snapshotDigest: string; limit: number };

export type EbPlannerTickRequest = {
  version: "eb.planner.tick/1";
  engagementId: string;
  requestId: string;
  managerEpoch: number;
  recoveryIncarnation: string;
  executionGeneration: number;
  processingAuthorizationRef: string;
  policyDigest: string;
  advisoryBrief?: AdvisoryBriefPayload;
};
export type PlannerTickHoldReason = "not_ready" | "paused" | "auto_dispatch_disabled" | "scope_window" | "authorization_expired" | "budget_unavailable" | "capacity_full" | "unresolved_execution" | "not_due" | "lease_busy" | "retry_exhausted";
export type EbPlannerTickResultBase = {
  version: "eb.planner.tick/1";
  engagementId: string;
  tickId: string;
  evaluatedAt: string;
  nextTickAt: string;
  leaseUntil: string;
  managerEpoch: number;
  recoveryIncarnation: string;
  executionGeneration: number;
};
export type EbPlannerTickResult = EbPlannerTickResultBase & ({
  outcome: "queued";
  semanticDigest: string;
  snapshotId: string;
  snapshotDigest: string;
  jobId: string;
  workItemId: string;
} | {
  outcome: "existing";
  semanticDigest: string;
  snapshotId: string;
  snapshotDigest: string;
  jobId: string;
  workItemId: string;
  jobState: "queued" | "running" | "completed";
} | {
  outcome: "hold";
  reason: PlannerTickHoldReason;
});

export type PlannerJobInput = { version: "eb.planner.job-input/1"; snapshotId: string; snapshotDigest: string; semanticDigest: string; scopeRevision: string; planRevision: string; controlRevision: number; productRevision: number; managerEpoch: number; executionGeneration: number; processingAuthorizationRef: string; policyDigest: string; promptDigest: string; modelRef: string; solverProcessingAuthorizationRef: string; deadlineAt: string; modelProfileAuthorizations?: ModelProfileAuthorization[] };
/** 档位键控的 Solver 处理授权：切档 continue_assignment 与带 modelProfileRef 的分派从对应授权账户扣减预算。 */
export type ModelProfileAuthorization = { profileId: string; processingAuthorizationRef: string };
import type { EbBoardSnapshot } from "./board.js";
import type { EbCandidateManifestItem } from "./candidate.js";
