import { expect, test } from "bun:test";
import { createAdmissionGate } from "../../../src/runtime/admission-gate.js";

const HASH_A = "sha256:f62369e3942b1ea3381c69e8bafdab6dd956f11fbc374371e2b870431776bd9";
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
