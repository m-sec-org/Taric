import { expect, test } from "bun:test";
import { Supervisor } from "../../../src/runtime/supervisor.js";

test("停止失败后允许重试，成功后并发调用共享一次操作", async () => {
  let attempts = 0;
  let resolveFirst: (() => void) | undefined;
  const firstGate = new Promise<void>((resolve) => { resolveFirst = resolve; });
  const supervisor = new Supervisor({ stop: async () => {
    attempts += 1;
    if (attempts === 1) { await firstGate; throw new Error("停止失败"); }
  } });
  const first = supervisor.stop("运行");
  const second = supervisor.stop("运行");
  resolveFirst!();
  const results = await Promise.allSettled([first, second]);
  expect(results[0].status).toBe("rejected");
  expect(results[1].status).toBe("rejected");
  await supervisor.stop("运行");
  await supervisor.stop("运行");
  expect(attempts).toBe(2);
});

test("Supervisor 关门拒绝非 sha256 摘要", () => {
  const supervisor = new Supervisor();
  expect(() => supervisor.closeGate("运行摘要校验", "bogus")).toThrow("payloadHash");
  expect(() => supervisor.closeGate("运行摘要校验二", "sha256:" + "A".repeat(64))).toThrow("payloadHash");
});
