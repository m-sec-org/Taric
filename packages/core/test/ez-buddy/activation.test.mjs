import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../../dist/index.js";

test("生命周期摘要保留所有输入字段并使用固定 UTF-16 排序", () => {
  assert.equal(typeof core.digest, "function");
  assert.equal(core.digest({ b: 2, a: 1 }), "sha256:43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777");
  assert.equal(core.digest({ "2": 2, "10": 1 }), "sha256:4489ac68dd5e0c9eb21f0e6c3294139a7d51b793c0e2e515bdf6c12948537df1");
  const input = { version: 1, created_at: "昨日", trust_level: "L2", display_id: "一", "中": [{ "é": false, "a": null }], "😀": "值", "2": 2, "10": 1 };
  assert.equal(core.digest(input), "sha256:f238706200f533a2e5d18ea5c8c743d53559b288f00f23943a0de99d4973902e");
  for (const field of ["version", "created_at", "trust_level", "display_id"]) assert.notEqual(core.digest(input), core.digest({ ...input, [field]: "已改变" }));
});
test("生命周期摘要拒绝非有限JSON而不调用访问器", () => {
  assert.equal(typeof core.digest, "function");
  const cycle = {}; cycle.self = cycle;
  const accessor = Object.defineProperty({}, "秘密", { enumerable: true, get() { throw new Error("不应调用"); } });
  for (const value of [NaN, Infinity, undefined, new Date(), [undefined], Array(1), cycle, accessor, { [Symbol("键")]: 1 }, Object.defineProperty({}, "隐藏", { value: 1 })]) assert.throws(() => core.digest(value), { code: "invalid_input" });
});

test("生命周期业务拒绝可跨API错误合同原样传输", async () => {
  const { validateContract } = await import("../../dist/validation.js");
  for (const code of ["invalid_input", "unapproved_build", "invalid_receipt"]) assert.doesNotThrow(() => validateContract("apiError", { ok: false, error: { code, message: "受控业务拒绝" } }));
});

test("生命周期摘要按数组索引读取且不调用继承的map", () => {
  class InputArray extends Array { map() { throw new Error("不应调用输入提供的方法"); } }
  const input = new InputArray(1, 2);
  assert.equal(core.digest(input), "sha256:49a64717d5d4cb19952e6eac2946415cf6879adacf9908e7d872332d32c6e684");
});
