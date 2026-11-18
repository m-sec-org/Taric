import test from "node:test";
import assert from "node:assert/strict";
import { plannerContentFromAssistant } from "../dist/index.js";
import { ContractValidationError, validateContract } from "../dist/validation.js";

const assetA = "00000000-0000-7000-8000-000000000001";
const assetB = "00000000-0000-7000-8000-000000000002";
const itemA = "00000000-0000-7000-8000-000000000011";
const itemB = "00000000-0000-7000-8000-000000000012";
const itemPool = Array.from({ length: 100 }, (_, index) => `00000000-0000-7000-8000-${String(index + 100).padStart(12, "0")}`);
const assetId = (index) => `00000000-0000-7000-8000-${String(index + 1).padStart(12, "0")}`;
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

test("规划解析器拒绝0个展开cell", () => {
  assert.throws(() => plannerContentFromAssistant(message(dispatch([]))));
});

test("规划解析器拒绝101个展开cell，即使每个target结构有效", () => {
  const oneHundredAndOne = [
    { assetId: assetId(0), testItemIds: itemPool },
    { assetId: assetId(1), testItemIds: [itemPool[0]] },
  ];
  assert.equal(oneHundredAndOne.length, 2);
  assert.equal(oneHundredAndOne.reduce((count, target) => count + target.testItemIds.length, 0), 101);
  const value = dispatch(oneHundredAndOne);
  assert.equal(validateContract("plannerDecisionContent", value), undefined);
  assert.throws(() => plannerContentFromAssistant(message(value)), { code: "conflict", message: /展开单元数量/ });
});

test("规划解析器拒绝100个target各含100个不同testItem的10000个展开cell", () => {
  const tenThousand = Array.from({ length: 100 }, (_, index) => ({
    assetId: assetId(index),
    testItemIds: itemPool,
  }));
  assert.equal(tenThousand.length, 100);
  assert.ok(tenThousand.every((target) => target.testItemIds.length === 100));
  assert.equal(tenThousand.reduce((count, target) => count + target.testItemIds.length, 0), 10000);
  const value = dispatch(tenThousand);
  assert.equal(validateContract("plannerDecisionContent", value), undefined);
  assert.throws(() => plannerContentFromAssistant(message(value)), { code: "conflict", message: /展开单元数量/ });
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
