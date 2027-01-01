import { expect, test } from "bun:test";
import { budgetExhaustedForNewSolver, digest, uuidv7 } from "@taric/core";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM } from "./helpers/planner-decision.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";

type F = Parameters<Parameters<typeof withEbAuthority>[0]>[0];
type Workbench = Awaited<ReturnType<typeof preparePlannerWorkbench>>;

// 直接创建一次 Planner 冻结快照并返回 header（每个夹具可多次调用）
async function snapshotHeader(f: F, p: Workbench, authorizationRef?: string) {
  const ref = authorizationRef ?? (await p.call("eb.processing.authorize", p.authorizationInput)).processingAuthorizationRef;
  const result = await f.dispatch("eb.planner.snapshot", p.host, {
    engagementId: p.engagementId, mode: "create", requestId: uuidv7(),
    processingAuthorizationRef: ref, policyDigest: p.authorizationInput.policyDigest, limit: 200,
  });
  return result.header as { budgetExhaustedForNewSolver: boolean; snapshotDigest: string };
}

async function setRootConsumedTokens(f: F, p: Workbench, consumedTokens: number) {
  await f.driver.run("UPDATE eb_provider_budget_accounts SET consumed_tokens=? WHERE engagement_id=? AND account_id=?", consumedTokens, p.engagementId, p.engagementId);
}

const budgetItem = (accountId: string, parentId: string | null, limits: { tokens: number; bytes: number; costMicros: number }, consumed = { tokens: 0, bytes: 0, costMicros: 0 }) => ({
  domain: "budget", id: accountId,
  value: { accountId, parentId, state: "initialized", limits: { ...limits, currency: "USD" }, consumed, reserved: { tokens: 0, bytes: 0, costMicros: 0 }, revision: 1, overdrawn: false },
});
const FULL = { tokens: 1000, bytes: 10000, costMicros: 10000 };
const consume = (tokens: number) => ({ tokens, bytes: 0, costMicros: 0 });

test("budgetExhaustedForNewSolver：作业上限被设成几乎整个授权账户时，参考成本取已结算 Solver 作业的实际消耗，不误判为耗尽", () => {
  // 2027-01-01 实跑形态：Solver 授权 16M token / 100MB / 80M 费用，每个作业的上限≈整个账户，实际消耗约 40 万 token
  const engagementId = "eng-1";
  const solverRefs = new Set(["solver-a"]);
  const big = { tokens: 16_000_000, bytes: 100_000_000, costMicros: 80_000_000 };
  const root = budgetItem(engagementId, null, big, { tokens: 1_600_000, bytes: 6_200_000, costMicros: 2_100_000 });
  const account = budgetItem("authorization:solver-a", engagementId, big, { tokens: 1_535_000, bytes: 4_770_000, costMicros: 1_630_000 });
  const settledJob = (id: string) => ({
    ...budgetItem(`job:${id}`, "authorization:solver-a", { tokens: 15_992_752, bytes: 99_974_800, costMicros: 79_991_952 }, { tokens: 400_000, bytes: 4_640_000, costMicros: 1_470_000 }),
  value: { ...budgetItem(`job:${id}`, "authorization:solver-a", { tokens: 15_992_752, bytes: 99_974_800, costMicros: 79_991_952 }, { tokens: 400_000, bytes: 4_640_000, costMicros: 1_470_000 }).value, reserved: { tokens: 0, bytes: 0, costMicros: 0 } },
  });
  // 旧逻辑：参考成本 = min(授权上限, 作业上限) ≈ 整个账户 → 任何消耗后都为 true
  expect(budgetExhaustedForNewSolver([root, account, settledJob("1")], solverRefs, engagementId)).toBe(false);
  // 已结算作业的实际消耗成为参考成本后：剩余不足以支付一次这样的任务时才为 true
  const nearlyEmpty = budgetItem("authorization:solver-a", engagementId, big, { tokens: 15_650_000, bytes: 95_600_000, costMicros: 78_600_000 });
  expect(budgetExhaustedForNewSolver([root, nearlyEmpty, settledJob("1")], solverRefs, engagementId)).toBe(true);
  // 仍在运行（有预留）的作业不算已结算，不提供参考成本；没有已结算作业时按最小任务预算下限判断，余额充足即为未耗尽
  const running = { ...budgetItem("job:2", "authorization:solver-a", { tokens: 15_992_752, bytes: 99_974_800, costMicros: 79_991_952 }, { tokens: 100_000, bytes: 1_000_000, costMicros: 300_000 }), value: { ...budgetItem("job:2", "authorization:solver-a", { tokens: 15_992_752, bytes: 99_974_800, costMicros: 79_991_952 }).value, consumed: { tokens: 100_000, bytes: 1_000_000, costMicros: 300_000 }, reserved: { tokens: 500_000, bytes: 5_000_000, costMicros: 1_500_000 } } };
  expect(budgetExhaustedForNewSolver([root, account, running], solverRefs, engagementId)).toBe(false);
  expect(budgetExhaustedForNewSolver([root, nearlyEmpty, running], solverRefs, engagementId)).toBe(true);
});

test("budgetExhaustedForNewSolver：没有作业预算账户时，参考成本取授权账户被已完成 Solver 作业消耗的平均单任务成本", () => {
  // 2027-01-01 实跑形态：快照里没有 job: 预算账户，Solver 授权账户被 3 个已完成作业共消耗 127 万 token
  const engagementId = "eng-1";
  const solverRefs = new Set(["solver-a"]);
  const big = { tokens: 16_000_000, bytes: 100_000_000, costMicros: 80_000_000 };
  const root = budgetItem(engagementId, null, big, { tokens: 1_511_571, bytes: 5_282_015, costMicros: 1_627_806 });
  const account = budgetItem("authorization:solver-a", engagementId, big, { tokens: 1_276_325, bytes: 4_464_787, costMicros: 1_363_578 });
  const jobItem = (id: string, status: string) => ({ domain: "job", id, value: { jobId: id, kind: "solver", status, processingAuthorizationRef: "solver-a" } });
  const completed = [jobItem("j1", "completed"), jobItem("j2", "completed"), jobItem("j3", "completed")];
  // 旧逻辑：没有作业账户就与整个授权上限比较 → 只要消耗过就恒为 true
  expect(budgetExhaustedForNewSolver([root, account, ...completed], solverRefs, engagementId)).toBe(false);
  // 平均单任务成本约 42.5 万 token：剩余不够一次时才为 true
  const nearlyEmpty = budgetItem("authorization:solver-a", engagementId, big, { tokens: 15_700_000, bytes: 95_700_000, costMicros: 78_700_000 });
  expect(budgetExhaustedForNewSolver([root, nearlyEmpty, ...completed], solverRefs, engagementId)).toBe(true);
  // 完全没有历史：授权账户全新时可以启动，被其它角色消耗到不足整个上限时沿用上限口径
  const fresh = budgetItem("authorization:solver-a", engagementId, big);
  expect(budgetExhaustedForNewSolver([budgetItem(engagementId, null, big), fresh], solverRefs, engagementId)).toBe(false);
});

test("budgetExhaustedForNewSolver：参考成本取历史 Solver 分配与授权预算的最小值，某个 Solver 授权链仍有余额即可启动", () => {
  const engagementId = "eng-1";
  const solverRefs = new Set(["solver-a", "solver-b"]);
  const root = (consumedTokens: number) => budgetItem(engagementId, null, { tokens: 10000, bytes: 100000, costMicros: 500000 }, consume(consumedTokens));
  const account = (ref: string, consumedTokens = 0) => budgetItem(`authorization:${ref}`, engagementId, FULL, consume(consumedTokens));
  // 没有历史 Solver 任务：参考成本 = 最便宜的 Solver 授权预算
  expect(budgetExhaustedForNewSolver([root(0), account("solver-a")], solverRefs, engagementId)).toBe(false);
  expect(budgetExhaustedForNewSolver([root(9500), account("solver-a")], solverRefs, engagementId)).toBe(true);
  // 历史分配 600 更便宜：根剩余 700 仍可启动，500 不可
  const job = budgetItem("job:1", "authorization:solver-a", { tokens: 600, bytes: 6000, costMicros: 6000 });
  expect(budgetExhaustedForNewSolver([root(9300), account("solver-a"), job], solverRefs, engagementId)).toBe(false);
  expect(budgetExhaustedForNewSolver([root(9500), account("solver-a"), job], solverRefs, engagementId)).toBe(true);
  // 任一 Solver 授权账户自身余额不足时，看其它授权账户；全部不足才算耗尽
  expect(budgetExhaustedForNewSolver([root(0), account("solver-a", 700), job], solverRefs, engagementId)).toBe(true);
  expect(budgetExhaustedForNewSolver([root(0), account("solver-a", 700), account("solver-b"), job], solverRefs, engagementId)).toBe(false);
  // 没有 Solver 授权账户或没有根账户时不下结论
  expect(budgetExhaustedForNewSolver([root(9500)], solverRefs, engagementId)).toBe(false);
  expect(budgetExhaustedForNewSolver([account("solver-a")], solverRefs, engagementId)).toBe(false);
});

test("Planner 冻结快照 header 携带权威 budgetExhaustedForNewSolver（按真实预算账户计算）", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const plannerAuthorizationRef = String((await p.call("eb.processing.authorize", p.authorizationInput)).processingAuthorizationRef);
    const header = () => snapshotHeader(f, p, plannerAuthorizationRef);
    // 尚未有任何模型任务：账户未初始化，预算视为充足
    expect((await header()).budgetExhaustedForNewSolver).toBe(false);
    // 真实 Solver 任务（分配 600 token）建立根账户 / 授权账户 / 任务账户链；此时参考成本 = 600
    await createPlannerAssignment(f, p, 0, { tokens: 600, bytes: 6000, costMicros: 6000, currency: "USD" });
    await setRootConsumedTokens(f, p, 9300);
    expect((await header()).budgetExhaustedForNewSolver).toBe(false);
    await setRootConsumedTokens(f, p, 9500);
    expect((await header()).budgetExhaustedForNewSolver).toBe(true);
  });
}, 60_000);
