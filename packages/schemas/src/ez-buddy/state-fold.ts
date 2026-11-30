import type { EbFence, JsonObject, JsonValue } from "../types.js";
import type { PlannerSnapshotHeader, PlannerSnapshotItem } from "./planner.js";

/** 模式 C 固定折叠策略；所有阈值由 Authority 端常量注入，宿主不可改写。 */
export type EbStateFoldPolicy = {
  version: "ez-state-fold-policy/1";
  coldAfterPlanningRounds: number;
  minColdNodes: number;
  foldCooldownMs: number;
  maxSummaryBlocks: number;
  maxSummaryTextBytes: number;
  compactInputLimitBytes: number;
};

export type EbStateFoldNodeKind = "asset" | "assignment";

export type EbStateFoldPlanGroup = {
  groupKey: string;
  nodeKind: EbStateFoldNodeKind;
  assetId: string | null;
  sourceNodeIds: string[];
  sourceDigest: string;
};

/** 待生成分组的原始源节点正文，仅供受控摘要模型读取，不进入 Planner 紧凑视图。 */
export type EbStateFoldNodeSource = { nodeId: string; nodeKind: EbStateFoldNodeKind; assetId: string | null; body: JsonObject };

export type EbStateFoldPlanRequest = { version: "eb.state.fold.plan/1"; engagementId: string; requestId: string };

export type EbStateFoldPlanResult = {
  version: "eb.state.fold.plan/1";
  engagementId: string;
  planningRound: number;
  policy: EbStateFoldPolicy;
  status: "cooldown_active" | "idle" | "pending";
  mode: "incremental" | "full";
  cooldownRemainingMs: number;
  lastFoldedAt: string | null;
  coldNodeCount: number;
  deferredColdNodeCount: number;
  activeProtectedNodeIds: string[];
  undigestedLeadIds: string[];
  pendingGroups: EbStateFoldPlanGroup[];
  pendingSources: EbStateFoldNodeSource[];
  reusableSummaryIds: string[];
};

export type EbStateFoldCommitGroup = EbStateFoldPlanGroup & {
  summaryId: string;
  summaryText: string;
  recoveryEntries: string[];
  limitations: string[];
  providerAttemptId: string;
};

export type EbStateFoldCommitRequest = {
  version: "eb.state.fold.commit/1";
  engagementId: string;
  requestId: string;
  planningRound: number;
  mode: "incremental" | "full";
  policyVersion: string;
  jobId: string;
  fence: EbFence;
  groups: EbStateFoldCommitGroup[];
};

export type EbStateFoldCommitResult = {
  version: "eb.state.fold.commit/1";
  engagementId: string;
  planningRound: number;
  mode: "incremental" | "full";
  committedSummaryIds: string[];
  reusedSummaryIds: string[];
  supersededSummaryIds: string[];
  retiredSummaryIds: string[];
  foldedNodeIds: string[];
  committedAt: string;
};

export type EbStateFoldSummaryState = "active" | "superseded_partial" | "retired";

export type EbStateFoldSummaryView = {
  summaryId: string;
  mode: "incremental" | "full";
  policyVersion: string;
  groupKey: string;
  nodeKind: EbStateFoldNodeKind;
  assetId: string | null;
  sourceNodeIds: string[];
  sourceDigest: string;
  state: EbStateFoldSummaryState;
  digest: string;
  summaryText: string;
  recoveryEntries: string[];
  limitations: string[];
  createdAtRound: number;
  createdAt: string;
  expand: { operation: "eb.state.fold.expand"; engagementId: string; summaryId: string };
};

export type EbStateFoldExpandRequest = { version: "eb.state.fold.expand/1"; engagementId: string; summaryId: string };

export type EbStateFoldExpandResult = {
  version: "eb.state.fold.expand/1";
  engagementId: string;
  summary: EbStateFoldSummaryView;
  nodes: Array<{ nodeId: string; nodeKind: EbStateFoldNodeKind; assetId: string | null; body: JsonObject }>;
};

export type EbStateFoldResurrectRequest = {
  version: "eb.state.fold.resurrect/1";
  engagementId: string;
  requestId: string;
  nodeIds: string[];
  reason: string;
};

export type EbStateFoldResurrectResult = {
  version: "eb.state.fold.resurrect/1";
  engagementId: string;
  planningRound: number;
  resurrectedNodeIds: string[];
  supersededSummaryIds: string[];
};

export type EbStateFoldQueryRequest = { version: "eb.state.fold.query/1"; engagementId: string };

export type EbStateFoldQueryResult = {
  version: "eb.state.fold.query/1";
  engagementId: string;
  planningRound: number;
  undigestedLeadIds: string[];
  foldedNodeIds: string[];
  resurrectedNodeIds: string[];
  summaries: EbStateFoldSummaryView[];
};

export type EbStateFoldSealRequest = {
  version: "eb.state.fold.seal/1";
  engagementId: string;
  requestId: string;
  snapshotId: string;
};

export type EbStateFoldSealResult = {
  version: "eb.state.fold.seal/1";
  engagementId: string;
  snapshotId: string;
  snapshotDigest: string;
  status: "sealed" | "full_view_fallback" | "mandatory_input_too_large";
  promptDigest: string;
  byteLength: number;
  mandatoryByteLength: number;
  omittedCount: number;
  prompt: string | null;
  committedAt: string;
};

/** Planner 紧凑输入（Manager 预封板合同）：必留区 + 折叠摘要区 + 省略声明区。 */
export type EbPlannerCompactModelInput = {
  version: "eb.planner.model-input/3";
  snapshot: { header: PlannerSnapshotHeader; items: PlannerSnapshotItem[] };
  /** 全部非终态线索 ID 必留；正文仅 Top-K，完整分页经 query 入口回查。 */
  undigestedLeads: {
    total: number;
    leadIds: string[];
    topK: Array<{ leadId: string; status: string; priority: number; assetId: string; statement: string; recoveryEntry: string; limitations: string[] }>;
    query: { operation: "eb.lead.query"; engagementId: string; limit: number };
  };
  resumeDelta: JsonObject;
  foldSummaries: Array<{
    summaryId: string;
    groupKey: string;
    state: EbStateFoldSummaryState;
    digest: string;
    summaryText: string;
    recoveryEntries: string[];
    limitations: string[];
    expand: { operation: "eb.state.fold.expand"; engagementId: string; summaryId: string };
  }>;
  omissions: {
    omittedCount: number;
    omittedRanges: Array<{ domain: string; count: number; firstId: string | null; lastId: string | null; digest: string }>;
    expandableSummaryIds: string[];
    declared: true;
  };
};

export type EbStateFoldJsonValue = JsonValue;
