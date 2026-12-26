import { expect, test } from "bun:test";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { applyPerAssignmentSoftCap } from "../../core/dist/ez-buddy/planner-decision.js";
import { prepareDecision } from "./helpers/planner-decision.js";

test("未配置 perAssignmentSoftCap 时保持原单次派发预算行为不变", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "dispatch");
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.kind).toBe("dispatch");
    const solverJob = await f.driver.get<{ budget_body: string }>(
      "SELECT budget_body FROM eb_jobs WHERE engagement_id=? AND kind='solver'",
      p.engagementId,
    );
    expect(JSON.parse(solverJob!.budget_body)).toEqual({
      tokens: 1000,
      bytes: 10000,
      costMicros: 10000,
      currency: "USD",
    });
  });
});

test("plan.budgets.perAssignmentSoftCap 默认按 clamp 策略收敛单次派发预算", async () => {
  await withEbAuthority(async f => {
    const dispatch = f.dispatch;
    f.dispatch = (op, principal, req) => dispatch(
      op,
      principal,
      op === "eb.plan.commit"
        ? {
            ...req,
            revision: {
              ...req.revision,
              budgets: {
                ...req.revision.budgets,
                perAssignmentSoftCap: { tokens: 400, bytes: 4000, costMicros: 3000 },
              },
            },
          }
        : req,
    );
    const { p, request } = await prepareDecision(f, "dispatch");
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.kind).toBe("dispatch");
    const solverJob = await f.driver.get<{ budget_body: string }>(
      "SELECT budget_body FROM eb_jobs WHERE engagement_id=? AND kind='solver'",
      p.engagementId,
    );
    expect(JSON.parse(solverJob!.budget_body)).toEqual({
      tokens: 400,
      bytes: 4000,
      costMicros: 3000,
      currency: "USD",
    });
  });
});

test("plan.budgets.perAssignmentSoftCap 配置 mode=reject 时拒绝超软上限派发且不留副作用", async () => {
  await withEbAuthority(async f => {
    const dispatch = f.dispatch;
    f.dispatch = (op, principal, req) => dispatch(
      op,
      principal,
      op === "eb.plan.commit"
        ? {
            ...req,
            revision: {
              ...req.revision,
              budgets: {
                ...req.revision.budgets,
                perAssignmentSoftCap: { tokens: 400, mode: "reject" },
              },
            },
          }
        : req,
    );
    const { p, request } = await prepareDecision(f, "dispatch");
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
  });
});

test("applyPerAssignmentSoftCap 支持参数化 clamp 与 reject 两种软上限策略", () => {
  const base = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
  expect(applyPerAssignmentSoftCap(base, undefined)).toEqual(base);
  expect(applyPerAssignmentSoftCap(base, { tokens: 350, bytes: 3500, costMicros: 2500 })).toEqual({
    tokens: 350,
    bytes: 3500,
    costMicros: 2500,
    currency: "USD",
  });
  expect(() => applyPerAssignmentSoftCap(base, { tokens: 350, mode: "reject" })).toThrow();
});
