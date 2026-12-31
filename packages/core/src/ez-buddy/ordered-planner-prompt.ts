import type { EbPlannerCompactModelInput, JsonValue, PlannerSnapshotHeader, PlannerSnapshotItem } from "@taric/schemas";
import { canonicalJson } from "./digest.js";

/**
 * 完整保序视图版本：`/1` 曾在改为 { staticContext, dynamicState } 结构时未升版本；`/4` 起版本号与结构诚实对应，
 * 且只在完整视图中把 `advisoryBrief.content`（合法 JSON 对象）投影为结构化对象；紧凑视图 `/3` 保持字符串原样。
 */
export const ORDERED_PLANNER_PROMPT_VERSION = "eb.planner.model-input/4" as const;

const REMAINING_DOMAIN_ORDER = ["assignment", "job", "run", "effect", "action", "provider", "review", "history", "candidate", "collab_board", "roster", "action_summary", "history_summary", "provider_summary"] as const;

export type OrderedPlannerPromptSnapshot = {
  header: PlannerSnapshotHeader;
  items: readonly PlannerSnapshotItem[];
};

type OrderedAdvisoryBrief = Omit<NonNullable<PlannerSnapshotHeader["advisoryBrief"]>, "content"> & { content: string | Record<string, JsonValue> };

type OrderedPlannerPromptObject = {
  version: typeof ORDERED_PLANNER_PROMPT_VERSION;
  staticContext: { plan: PlannerSnapshotItem[]; scope: PlannerSnapshotItem[]; assets: PlannerSnapshotItem[]; testItems: PlannerSnapshotItem[] };
  dynamicState: {
    coverage: PlannerSnapshotItem[];
    leads: PlannerSnapshotItem[];
    boards: PlannerSnapshotItem[];
    budgets: PlannerSnapshotItem[];
    advisoryBrief?: OrderedAdvisoryBrief;
    scratchpad?: PlannerSnapshotHeader["scratchpad"];
    remainingDynamicItems: PlannerSnapshotItem[];
    headerMeta: Record<string, JsonValue>;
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

/** `/4` 完整视图：advisoryBrief.content 是合法 JSON 对象时投影为结构化对象，否则（裸文本/数组/标量）保留原字符串。 */
function projectAdvisoryBrief(brief: NonNullable<PlannerSnapshotHeader["advisoryBrief"]>): OrderedAdvisoryBrief {
  const { content, ...rest } = brief;
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ...rest, content: parsed as Record<string, JsonValue> };
  } catch { /* 非 JSON 内容按原字符串投影 */ }
  return { ...rest, content };
}

/**
 * 构建保序 Planner 模型输入对象：静态上下文（plan/scope/assets/testItems）严格前置，
 * 动态状态（coverage/leads/boards/budgets/advisoryBrief/scratchpad/其余动态域与聚合摘要）后置，逐轮易变的 headerMeta 严格排在最后。
 * 序列化器只投影冻结快照已有条目，不再做任何裁剪或摘要（瘦身已在 Taric planner-snapshot 冻结时完成）。
 */
function buildOrderedPlannerPromptObject(snapshot: OrderedPlannerPromptSnapshot): OrderedPlannerPromptObject {
  const staticContext: OrderedPlannerPromptObject["staticContext"] = { plan: [], scope: [], assets: [], testItems: [] };
  const dynamicState: OrderedPlannerPromptObject["dynamicState"] = { coverage: [], leads: [], boards: [], budgets: [], remainingDynamicItems: [], headerMeta: {} };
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
      default: dynamicState.remainingDynamicItems.push(item); break;
    }
  }
  dynamicState.remainingDynamicItems.sort((a, b) => remainingDomainRank(a.domain) - remainingDomainRank(b.domain) || compareText(a.domain, b.domain) || compareText(a.id, b.id));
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
  return {
    version: ORDERED_PLANNER_PROMPT_VERSION,
    staticContext,
    dynamicState: {
      ...dynamicState,
      ...(advisoryBrief !== undefined ? { advisoryBrief: projectAdvisoryBrief(advisoryBrief) } : {}),
      ...(scratchpad !== undefined ? { scratchpad } : {}),
    },
  };
}

/**
 * 确定性保序序列化 Planner 模型输入（单一权威源，eb.planner.model-input/4）：顶层键序固定为
 * version -> staticContext(plan, scope, assets, testItems)
 * -> dynamicState(coverage, leads, boards, budgets, advisoryBrief?, scratchpad?, remainingDynamicItems, headerMeta)。
 * 逐轮易变的 headerMeta（authoritySeq/createdAt/totals/修订号/摘要）严格后置，使跨轮公共前缀能越过稳定的覆盖/线索/看板段。
 * 段内叶对象使用 canonicalJson 保证跨进程逐字节一致，但绝不依赖其对顶层键的字母序重排。
 */
export function serializeOrderedPlannerPrompt(snapshot: OrderedPlannerPromptSnapshot): string {
  const ordered = buildOrderedPlannerPromptObject(snapshot);
  const { dynamicState } = ordered;
  return serializeObject([
    ["version", JSON.stringify(ordered.version)],
    ["staticContext", serializeObject([
      ["plan", canonical(ordered.staticContext.plan)],
      ["scope", canonical(ordered.staticContext.scope)],
      ["assets", canonical(ordered.staticContext.assets)],
      ["testItems", canonical(ordered.staticContext.testItems)],
    ])],
    ["dynamicState", serializeObject([
      ["coverage", canonical(dynamicState.coverage)],
      ["leads", canonical(dynamicState.leads)],
      ["boards", canonical(dynamicState.boards)],
      ["budgets", canonical(dynamicState.budgets)],
      ...(dynamicState.advisoryBrief !== undefined ? [["advisoryBrief", canonical(dynamicState.advisoryBrief)] as const] : []),
      ...(dynamicState.scratchpad !== undefined ? [["scratchpad", canonical(dynamicState.scratchpad)] as const] : []),
      ["remainingDynamicItems", canonical(dynamicState.remainingDynamicItems)],
      ["headerMeta", canonical(dynamicState.headerMeta)],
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
