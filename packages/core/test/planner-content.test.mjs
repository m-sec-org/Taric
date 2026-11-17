import test from "node:test";
import assert from "node:assert/strict";
import { plannerContentFromAssistant } from "../dist/index.js";
import { ContractValidationError, validateContract } from "../dist/validation.js";

const assetA = "00000000-0000-7000-8000-000000000001";
const assetB = "00000000-0000-7000-8000-000000000002";
const itemA = "00000000-0000-7000-8000-000000000011";
const itemB = "00000000-0000-7000-8000-000000000012";
const cellId = (asset, item) => `${asset}:${item}`;
const dispatch = (targets, reason = "等待当前证据") => ({ kind: "dispatch", targets, reason });
const message = (value, extra = {}) => ({
  role: "assistant",
  stopReason: "stop",
  content: [{ type: "text", text: JSON.stringify(value) }],
  ...extra,
});
const oneCell = dispatch([{ assetId: assetA, testItemIds: [itemA] }]);

test("规划解析器接受单cell兼容输出和非中文的非空说明", () => {
  const value = dispatch([{ assetId: assetA, testItemIds: [itemA] }], "hold for evidence");
  assert.deepEqual(plannerContentFromAssistant(message(value)), value);
});

test("规划解析器接受最多100个不同展开cell的多target输出", () => {
  const targets = Array.from({ length: 50 }, (_, index) => ({
    assetId: `00000000-0000-7000-8000-${String(index + 1).padStart(12, "0")}`,
    testItemIds: [itemA, itemB],
  }));
  assert.equal(plannerContentFromAssistant(message(dispatch(targets))).targets.length, 50);
});

test("规划内容schema只接受四类决定且控制意图必须没有目标", () => {
  for (const kind of ["hold", "pause_project", "seal_ready"]) {
    const value = { kind, targets: [], reason: "等待当前证据" };
    assert.deepEqual(plannerContentFromAssistant(message(value)), value);
  }
  for (const kind of ["continue", "stop"]) {
    assert.throws(() => plannerContentFromAssistant(message({ kind, targets: [], reason: "等待当前证据" })));
  }
  assert.throws(() => plannerContentFromAssistant(message({ kind: "hold", targets: [{ assetId: assetA, testItemIds: [itemA] }], reason: "等待当前证据" })));
});

test("规划内容schema拒绝额外键、envelope和assignmentId", () => {
  for (const value of [
    { ...oneCell, extra: true },
    { ...oneCell, version: 1 },
    { ...oneCell, targets: [{ assetId: assetA, testItemIds: [itemA], assignmentId: assetB }] },
  ]) assert.throws(() => plannerContentFromAssistant(message(value)));
});

test("规划解析器拒绝重复asset、同target重复testItem和重复展开cell", () => {
  for (const targets of [
    [{ assetId: assetA, testItemIds: [itemA] }, { assetId: assetA, testItemIds: [itemB] }],
    [{ assetId: assetA, testItemIds: [itemA, itemA] }],
    [{ assetId: assetA, testItemIds: [itemA] }, { assetId: assetA, testItemIds: [itemA] }],
  ]) assert.throws(() => plannerContentFromAssistant(message(dispatch(targets))));
  assert.notEqual(cellId(assetA, itemA), cellId(assetB, itemA));
});

test("规划解析器允许不同资产复用同一testItem", () => {
  const value = dispatch([{ assetId: assetA, testItemIds: [itemA] }, { assetId: assetB, testItemIds: [itemA] }]);
  assert.deepEqual(plannerContentFromAssistant(message(value)), value);
});

test("规划解析器拒绝0、101和10000个展开cell", () => {
  assert.throws(() => plannerContentFromAssistant(message(dispatch([]))));
  for (const count of [101, 10000]) {
    const targets = Array.from({ length: count }, (_, index) => ({
      assetId: `00000000-0000-7000-8000-${String(index + 1).padStart(12, "0")}`,
      testItemIds: [itemA],
    }));
    assert.throws(() => plannerContentFromAssistant(message(dispatch(targets))));
  }
});

test("规划说明必须trim后非空且不得超过4096个UTF-16字符", () => {
  for (const reason of ["", " \n\t ", "a".repeat(4097)]) {
    assert.throws(() => plannerContentFromAssistant(message({ ...oneCell, reason })));
  }
  assert.equal(plannerContentFromAssistant(message({ ...oneCell, reason: "a".repeat(4096) })).reason.length, 4096);
  assert.equal(plannerContentFromAssistant(message({ ...oneCell, reason: "😀".repeat(2048) })).reason.length, 4096);
  assert.throws(() => plannerContentFromAssistant(message({ ...oneCell, reason: "😀".repeat(2049) })));
});

test("规划解析器只接受单一文本及成功终态，可忽略thinking", () => {
  const value = message(oneCell, { content: [{ type: "thinking", thinking: "内部内容" }, { type: "text", text: JSON.stringify(oneCell) }] });
  assert.deepEqual(plannerContentFromAssistant(value), oneCell);
  for (const invalid of [
    message(oneCell, { content: [{ type: "text", text: JSON.stringify(oneCell) }, { type: "text", text: "{}" }] }),
    message(oneCell, { content: [{ type: "text", text: JSON.stringify(oneCell) }, { type: "toolCall", id: "x" }] }),
    message(oneCell, { stopReason: "error" }),
    message(oneCell, { stopReason: "aborted" }),
    message(oneCell, { stopReason: "length" }),
  ]) assert.throws(() => plannerContentFromAssistant(invalid));
});

test("严格规划content schema与parser使用同一内容合同", () => {
  assert.equal(validateContract("plannerDecisionContent", oneCell), undefined);
  assert.throws(() => validateContract("plannerDecisionContent", { ...oneCell, assignmentId: assetA }), ContractValidationError);
  assert.throws(() => validateContract("plannerDecisionContent", { ...oneCell, reason: " \n\t " }), ContractValidationError);
  assert.throws(() => validateContract("plannerDecisionContent", { ...oneCell, reason: "a".repeat(4097) }), ContractValidationError);
});

test("完整规划决定schema也只允许四类新输出，且不接受旧执行字段", () => {
  const decision = {
    version: 1,
    requestId: "planner:commit:job",
    engagementId: assetA,
    expectedRevision: 0,
    snapshotDigest: `sha256:${"a".repeat(64)}`,
    scopeRevision: assetA,
    planRevision: assetB,
    ...oneCell,
    policyDigest: `sha256:${"b".repeat(64)}`,
  };
  assert.equal(validateContract("plannerDecision", decision), undefined);
  for (const kind of ["continue", "stop"]) {
    assert.throws(() => validateContract("plannerDecision", { ...decision, kind }), ContractValidationError);
  }
  assert.throws(() => validateContract("plannerDecision", { ...decision, targets: [{ ...decision.targets[0], assignmentId: assetB }] }), ContractValidationError);
});
