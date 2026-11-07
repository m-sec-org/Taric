import { expect, test } from "bun:test";
import { createAdmissionGate } from "../../../src/runtime/admission-gate.js";
import { createStopCoordinator } from "../../../src/runtime/stop-coordinator.js";
import { FakeClock } from "../../helpers/clock.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

test("挂起收件时 grace 和 hard 仍按单调时钟触发", () => {
  const clock = new FakeClock();
  const events: string[] = [];
  const gate = createAdmissionGate({ clock: () => clock.now() });
  const closure = gate.close("执行一", "sha256:f62369e3942b1ea3381c69e8bafdab6dd956f11fbc374371e2b870431776bd90");
  const stop = createStopCoordinator({
    clock,
    onGrace: () => { events.push("grace"); },
    onHard: () => { events.push("hard"); },
  });
  stop.request("执行一", closure);
  clock.advance(2_999);
  expect(events).toEqual([]);
  clock.advance(1);
  expect(events).toEqual(["grace"]);
  clock.advance(6_999);
  expect(events).toEqual(["grace"]);
  clock.advance(1);
  expect(events).toEqual(["grace", "hard"]);
});

test("同一 final 重复请求不重置停止期限", () => {
  const clock = new FakeClock();
  const gate = createAdmissionGate({ clock: () => clock.now() });
  const closure = gate.close("执行一", "sha256:f62369e3942b1ea3381c69e8bafdab6dd956f11fbc374371e2b870431776bd90");
  const stop = createStopCoordinator({ clock });
  stop.request("执行一", closure);
  clock.advance(2_000);
  stop.request("执行一", closure);
  expect(stop.getStatus("执行一")?.requestedAt).toBe(0);
  clock.advance(1_000);
  expect(stop.getStatus("执行一")?.phase).toBe("grace");
});

test("grace 回调挂起时 hard 动作仍独立触发", () => {
  const clock = new FakeClock();
  const grace = deferred<void>();
  const events: string[] = [];
  const gate = createAdmissionGate({ clock: () => clock.now() });
  const closure = gate.close("执行二", "sha256:f62369e3942b1ea3381c69e8bafdab6dd956f11fbc374371e2b870431776bd90");
  createStopCoordinator({ clock, onGrace: () => { events.push("grace"); return grace.promise; }, onHard: () => { events.push("hard"); } }).request("执行二", closure);
  clock.advance(3_000);
  clock.advance(7_000);
  expect(events).toEqual(["grace", "hard"]);
  grace.resolve();
});

test("停止请求运行时严格拒绝缺失或非法 closure 字段", () => {
  const stop = createStopCoordinator({ clock: new FakeClock() });
  expect(() => stop.request("执行三", { runId: "执行三", gateRevision: 1, closedAt: "2026-11-07T00:00:00Z" } as never)).toThrow("payloadHash");
  expect(() => stop.request("执行三", { runId: "执行三", gateRevision: 0, payloadHash: "sha256:" + "a".repeat(64), closedAt: "2026-11-07T00:00:00Z" })).toThrow("gateRevision");
  expect(() => stop.request("执行三", { runId: "执行三", gateRevision: 1, payloadHash: "sha256:" + "a".repeat(64), closedAt: "不是时间" })).toThrow("closedAt");
});

test("重复停止请求不接受缺 hash 或异 hash closure", () => {
  const stop = createStopCoordinator({ clock: new FakeClock() });
  const first = { runId: "执行四", gateRevision: 1, payloadHash: "sha256:" + "a".repeat(64), closedAt: "2026-11-07T00:00:00Z" };
  stop.request("执行四", first);
  expect(() => stop.request("执行四", { ...first, payloadHash: "sha256:" + "b".repeat(64) })).toThrow("摘要冲突");
  expect(() => stop.request("执行四", { runId: "执行四", gateRevision: 1, closedAt: first.closedAt } as never)).toThrow("payloadHash");
});
