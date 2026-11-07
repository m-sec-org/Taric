import { expect, test } from "bun:test";
import { createAdmissionGate } from "../../../src/runtime/admission-gate.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

const HASH_A = "sha256:f62369e3942b1ea3381c69e8bafdab6dd956f11fbc374371e2b870431776bd90";
const HASH_B = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("已授予许可在关门后仍保留绑定信息", () => {
  const gate = createAdmissionGate({ clock: () => 7 });
  const permit = gate.grant("执行一");
  const closure = gate.close("执行一", HASH_A);
  expect(permit).toMatchObject({ runId: "执行一", gateRevision: 0, admittedAt: 7 });
  expect(closure).toMatchObject({ runId: "执行一", gateRevision: 1, payloadHash: HASH_A });
});

test("同 run 异 hash 不能改写已锁定的 final", () => {
  const gate = createAdmissionGate();
  gate.close("执行一", HASH_A);
  expect(() => gate.close("执行一", HASH_B)).toThrow("同一 run 的终态摘要冲突");
});

test("关门后的既有 permit 仍可进入发送屏障并保留 receipt", async () => {
  const gate = createAdmissionGate();
  const permit = gate.grant("执行二");
  gate.close("执行二", HASH_A);
  let sent = 0;
  const result = await gate.dispatch!(permit, async () => { sent += 1; return { receiptId: "回执一" }; });
  const duplicate = await gate.dispatch!(permit, async () => { sent += 1; return { receiptId: "不应重复" }; });
  expect(sent).toBe(1);
  expect(result).toMatchObject({ status: "receipt", receipt: { receiptId: "回执一" } });
  expect(duplicate).toEqual(result);
});

test("发送字节失败登记 unknown，伪造新 permit 仍被拒绝", async () => {
  const gate = createAdmissionGate();
  const permit = gate.grant("执行三");
  gate.close("执行三", HASH_A);
  const result = await gate.dispatch!(permit, async () => { throw new Error("连接在发送后断开"); });
  expect(result.status).toBe("unknown");
  expect(() => gate.grant("执行三")).toThrow("执行准入已关闭");
  await expect(gate.dispatch!({ runId: "执行三", gateRevision: 0, admittedAt: permit.admittedAt }, async () => undefined)).rejects.toThrow("发送许可无效");
});

test("被忽略的 abort 只登记 unknown，不清空关闭门", async () => {
  const gate = createAdmissionGate();
  const permit = gate.grant("执行四");
  gate.close("执行四", HASH_A);
  const result = await gate.dispatch!(permit, async () => { throw Object.assign(new Error("已忽略"), { name: "AbortError" }); });
  expect(result.status).toBe("unknown");
  expect(gate.isClosed("执行四")).toBe(true);
});

test("同一 permit 并发 dispatch 只执行一次并共享 outcome", async () => {
  const gate = createAdmissionGate();
  const permit = gate.grant("执行五");
  const pending = deferred<{ receiptId: string }>();
  let actions = 0;
  const first = gate.dispatch!(permit, async () => { actions += 1; return pending.promise; });
  const second = gate.dispatch!(permit, async () => { actions += 1; return { receiptId: "不应发送" }; });
  pending.resolve({ receiptId: "回执并发" });
  const outcomes = await Promise.all([first, second]);
  expect(actions).toBe(1);
  expect(outcomes[0]).toEqual(outcomes[1]);
  expect(outcomes[0]).toMatchObject({ status: "receipt", receipt: { receiptId: "回执并发" } });
});
