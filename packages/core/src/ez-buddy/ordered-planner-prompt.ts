import type {
  EbPlannerCompactModelInput,
  JsonValue,
  PlannerSnapshotAction,
  PlannerSnapshotHeader,
  PlannerSnapshotHistory,
  PlannerSnapshotItem,
  PlannerSnapshotProvider,
} from "@taric/schemas";
import { canonicalJson } from "./digest.js";

export const ORDERED_PLANNER_PROMPT_VERSION = "eb.planner.model-input/1" as const;

const MAX_SUMMARY_UNRESOLVED_IDS = 16;
const REMAINING_DOMAIN_ORDER = ["assignment", "job", "run", "effect", "review", "candidate", "collab_board", "roster"] as const;

export type OrderedPlannerPromptSnapshot = {
  header: PlannerSnapshotHeader;
  items: readonly PlannerSnapshotItem[];
};

type ActionSummary = {
  total: number;
  byStatus: Record<string, number>;
  unresolvedCount: number;
  unresolved: Array<{ actionId: string; runId: string; status: string }>;
  unresolvedTruncated?: true;
};

type HistorySummary = { totalSessions: number; totalSegments: number; maxSequence: number; jobCount: number };

type ProviderSummary = {
  total: number;
  byStatus: Record<string, number>;
  unknownCount: number;
  unknownAttemptIds: string[];
  unknownTruncated?: true;
};

type OrderedPlannerPromptObject = {
  version: typeof ORDERED_PLANNER_PROMPT_VERSION;
  staticContext: { plan: PlannerSnapshotItem[]; scope: PlannerSnapshotItem[]; assets: PlannerSnapshotItem[]; testItems: PlannerSnapshotItem[] };
  dynamicState: {
    headerMeta: Record<string, JsonValue>;
    coverage: PlannerSnapshotItem[];
    leads: PlannerSnapshotItem[];
    boards: PlannerSnapshotItem[];
    budgets: PlannerSnapshotItem[];
    advisoryBrief?: PlannerSnapshotHeader["advisoryBrief"];
    scratchpad?: PlannerSnapshotHeader["scratchpad"];
    remainingDynamicItems: { items: PlannerSnapshotItem[]; actionSummary?: ActionSummary; historySummary?: HistorySummary; providerSummary?: ProviderSummary };
  };
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonical(value: unknown): string {
  return canonicalJson(value as JsonValue);
}

function serializeObject(entries: ReadonlyArray<readonly [string, string]>): string {
  return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${value}`).join(",")}}`;
}

function sortById(items: readonly PlannerSnapshotItem[]): PlannerSnapshotItem[] {
  return [...items].sort((a, b) => compareText(a.id, b.id));
}

function remainingDomainRank(domain: string): number {
  const index = REMAINING_DOMAIN_ORDER.indexOf(domain as (typeof REMAINING_DOMAIN_ORDER)[number]);
  return index >= 0 ? index : REMAINING_DOMAIN_ORDER.length;
}

/** 高频 action 明细无规划价值：仅保留按状态聚合计数与未决（unknown/authorized）标识，超限时截断并声明。 */
function summarizeActions(values: readonly PlannerSnapshotAction[]): ActionSummary | undefined {
  if (values.length === 0) return undefined;
  const byStatus: Record<string, number> = {};
  const unresolved: Array<{ actionId: string; runId: string; status: string }> = [];
  for (const action of values) {
    byStatus[action.status] = (byStatus[action.status] ?? 0) + 1;
    if (action.status === "unknown" || action.status === "authorized") unresolved.push({ actionId: action.actionId, runId: action.runId, status: action.status });
  }
  unresolved.sort((a, b) => compareText(a.actionId, b.actionId));
  return {
    total: values.length,
    byStatus,
    unresolvedCount: unresolved.length,
    unresolved: unresolved.slice(0, MAX_SUMMARY_UNRESOLVED_IDS),
    ...(unresolved.length > MAX_SUMMARY_UNRESOLVED_IDS ? { unresolvedTruncated: true as const } : {}),
  };
}

/** history 会话头每轮推进且仅服务上下文回放：收敛为会话数、分段总数与最大水位。 */
function summarizeHistories(values: readonly PlannerSnapshotHistory[]): HistorySummary | undefined {
  if (values.length === 0) return undefined;
  let totalSegments = 0;
  let maxSequence = 0;
  const jobs = new Set<string>();
  for (const history of values) {
    totalSegments += history.sequence;
    if (history.sequence > maxSequence) maxSequence = history.sequence;
    if (history.jobId !== null) jobs.add(history.jobId);
  }
  return { totalSessions: values.length, totalSegments, maxSequence, jobCount: jobs.size };
}

/** 在途 provider 请求仅 status=unknown 需要规划器感知：保留状态计数与未知尝试标识，超限时截断并声明。 */
function summarizeProviders(values: readonly PlannerSnapshotProvider[]): ProviderSummary | undefined {
  if (values.length === 0) return undefined;
  const byStatus: Record<string, number> = {};
  const unknownIds: string[] = [];
  for (const provider of values) {
    byStatus[provider.status] = (byStatus[provider.status] ?? 0) + 1;
    if (provider.status === "unknown") unknownIds.push(provider.providerAttemptId);
  }
  unknownIds.sort(compareText);
  return {
    total: values.length,
    byStatus,
    unknownCount: unknownIds.length,
    unknownAttemptIds: unknownIds.slice(0, MAX_SUMMARY_UNRESOLVED_IDS),
    ...(unknownIds.length > MAX_SUMMARY_UNRESOLVED_IDS ? { unknownTruncated: true as const } : {}),
  };
}

/**
 * 构建保序 Planner 模型输入对象：静态上下文（plan/scope/assets/testItems）严格前置，
 * 动态状态（headerMeta/coverage/leads/boards/budgets/advisoryBrief/scratchpad/其余动态域）严格后置；
 * 高频无决策价值的 action/history/provider 明细收敛为聚合摘要，其余字段原样保留。
 */
function buildOrderedPlannerPromptObject(snapshot: OrderedPlannerPromptSnapshot): OrderedPlannerPromptObject {
  const staticContext: OrderedPlannerPromptObject["staticContext"] = { plan: [], scope: [], assets: [], testItems: [] };
  const dynamicState: OrderedPlannerPromptObject["dynamicState"] = { headerMeta: {}, coverage: [], leads: [], boards: [], budgets: [], remainingDynamicItems: { items: [] } };
  const actions: PlannerSnapshotAction[] = [];
  const histories: PlannerSnapshotHistory[] = [];
  const providers: PlannerSnapshotProvider[] = [];
  for (const item of snapshot.items) {
    switch (item.domain) {
      case "plan": staticContext.plan.push(item); break;
      case "scope": staticContext.scope.push(item); break;
      case "asset": staticContext.assets.push(item); break;
      case "test_item": staticContext.testItems.push(item); break;
      case "coverage": dynamicState.coverage.push(item); break;
      case "lead": dynamicState.leads.push(item); break;
      case "board": dynamicState.boards.push(item); break;
      case "budget": dynamicState.budgets.push(item); break;
      case "action": actions.push(item.value); break;
      case "history": histories.push(item.value); break;
      case "provider": providers.push(item.value); break;
      default: dynamicState.remainingDynamicItems.items.push(item); break;
    }
  }
  dynamicState.remainingDynamicItems.items.sort((a, b) => remainingDomainRank(a.domain) - remainingDomainRank(b.domain) || compareText(a.domain, b.domain) || compareText(a.id, b.id));
  const { advisoryBrief, scratchpad, ...headerMeta } = snapshot.header;
  staticContext.plan = sortById(staticContext.plan);
  staticContext.scope = sortById(staticContext.scope);
  staticContext.assets = sortById(staticContext.assets);
  staticContext.testItems = sortById(staticContext.testItems);
  dynamicState.headerMeta = headerMeta as unknown as Record<string, JsonValue>;
  dynamicState.coverage = sortById(dynamicState.coverage);
  dynamicState.leads = sortById(dynamicState.leads);
  dynamicState.boards = sortById(dynamicState.boards);
  dynamicState.budgets = sortById(dynamicState.budgets);
  const actionSummary = summarizeActions(actions);
  const historySummary = summarizeHistories(histories);
  const providerSummary = summarizeProviders(providers);
  return {
    version: ORDERED_PLANNER_PROMPT_VERSION,
    staticContext,
    dynamicState: {
      ...dynamicState,
      ...(advisoryBrief !== undefined ? { advisoryBrief } : {}),
      ...(scratchpad !== undefined ? { scratchpad } : {}),
      remainingDynamicItems: {
        items: dynamicState.remainingDynamicItems.items,
        ...(actionSummary !== undefined ? { actionSummary } : {}),
        ...(historySummary !== undefined ? { historySummary } : {}),
        ...(providerSummary !== undefined ? { providerSummary } : {}),
      },
    },
  };
}

/**
 * 确定性保序序列化 Planner 模型输入（单一权威源）：顶层键序固定为
 * version -> staticContext(plan, scope, assets, testItems) -> dynamicState(headerMeta, coverage, leads, boards, budgets, advisoryBrief?, scratchpad?, remainingDynamicItems)。
 * 段内叶对象使用 canonicalJson 保证跨进程逐字节一致，但绝不依赖其对顶层键的字母序重排。
 */
export function serializeOrderedPlannerPrompt(snapshot: OrderedPlannerPromptSnapshot): string {
  const ordered = buildOrderedPlannerPromptObject(snapshot);
  const { dynamicState } = ordered;
  const remaining = dynamicState.remainingDynamicItems;
  return serializeObject([
    ["version", JSON.stringify(ordered.version)],
    ["staticContext", serializeObject([
      ["plan", canonical(ordered.staticContext.plan)],
      ["scope", canonical(ordered.staticContext.scope)],
      ["assets", canonical(ordered.staticContext.assets)],
      ["testItems", canonical(ordered.staticContext.testItems)],
    ])],
    ["dynamicState", serializeObject([
      ["headerMeta", canonical(dynamicState.headerMeta)],
      ["coverage", canonical(dynamicState.coverage)],
      ["leads", canonical(dynamicState.leads)],
      ["boards", canonical(dynamicState.boards)],
      ["budgets", canonical(dynamicState.budgets)],
      ...(dynamicState.advisoryBrief !== undefined ? [["advisoryBrief", canonical(dynamicState.advisoryBrief)] as const] : []),
      ...(dynamicState.scratchpad !== undefined ? [["scratchpad", canonical(dynamicState.scratchpad)] as const] : []),
      ["remainingDynamicItems", serializeObject([
        ["items", canonical(remaining.items)],
        ...(remaining.actionSummary !== undefined ? [["actionSummary", canonical(remaining.actionSummary)] as const] : []),
        ...(remaining.historySummary !== undefined ? [["historySummary", canonical(remaining.historySummary)] as const] : []),
        ...(remaining.providerSummary !== undefined ? [["providerSummary", canonical(remaining.providerSummary)] as const] : []),
      ])],
    ])],
  ]);
}

/**
 * 保序序列化紧凑 Planner 模型输入（eb.planner.model-input/3）：保留合同全部字段与校验语义，
 * 仅固定顶层键序为 version -> snapshot(items 先于 header；items 内静态域已前置) -> foldSummaries -> undigestedLeads -> resumeDelta -> omissions，
 * 使稳定段前置、易变尾段后置以提升 Prefix Cache 命中。
 */
export function serializeOrderedCompactPlannerPrompt(compact: EbPlannerCompactModelInput): string {
  return serializeObject([
    ["version", JSON.stringify(compact.version)],
    ["snapshot", serializeObject([
      ["items", canonical(compact.snapshot.items)],
      ["header", canonical(compact.snapshot.header)],
    ])],
    ["foldSummaries", canonical(compact.foldSummaries)],
    ["undigestedLeads", canonical(compact.undigestedLeads)],
    ["resumeDelta", canonical(compact.resumeDelta)],
    ["omissions", canonical(compact.omissions)],
  ]);
}
