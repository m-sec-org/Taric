import { expect, test } from "bun:test";
import { createAdmissionGate } from "../../../src/runtime/admission-gate.js";
import { createTerminalIntake, isAuthorityUnavailable, validateFinalBatch } from "../../../src/runtime/terminal-intake.js";
import { createStopCoordinator } from "../../../src/runtime/stop-coordinator.js";
import { digest, type DeliveryEnvelope } from "../../../src/runtime/spool.js";
import { FakeClock } from "../../helpers/clock.js";

const body = {
  engagementId: "018f2a9e-5c3b-7abc-8def-0123456789ab",
  requestId: "报告请求一",
  expectedRevision: 1,
  assignmentId: "018f2a9e-5c3b-7abc-8def-0123456789ac",
  fence: { workItemId: "018f2a9e-5c3b-7abc-8def-0123456789ad", runId: "018f2a9e-5c3b-7abc-8def-0123456789ae", attemptId: "018f2a9e-5c3b-7abc-8def-0123456789af", generation: 1, owner: "主机一", managerEpoch: 1 },
  reportId: "018f2a9e-5c3b-7abc-8def-0123456789a0",
  submissionKind: "final" as const,
  reportBytesBase64: "5rWL6K+V5paH5qGj5LiN5a2X",
  checklistResults: [{ itemId: "检查一", conclusion: "通过", evidenceRefs: ["证据一"] }],
  evidenceRefs: [{ ref: "证据一", hash: null }],
  historyWatermark: { sessionId: "历史一", branchId: "main" as const, throughSequence: 0 },
};

function envelope(overrides: Partial<DeliveryEnvelope> = {}): DeliveryEnvelope {
  return { id: "交付一", runId: "执行一", payloadHash: digest(body), body, supervisorIncarnation: "监管一", createdAt: "2026-11-07T00:00:00Z", ...overrides };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

test("final 与工具混合时整批拒绝", () => {
  expect(() => validateFinalBatch([
    { name: "bash", arguments: { command: "仅测试" } },
    { name: "submit_assignment_final", arguments: {} },
  ])).toThrow("最终提交必须独占工具批次");
});

test("普通工具批次不触发终态", () => {
  expect(validateFinalBatch([{ name: "record_assignment_progress", arguments: { progress: "一" } }])).toBe("normal");
});

test("工具批次严格拒绝空值、缺参数和未知字段", () => {
  expect(() => validateFinalBatch(null as never)).toThrow("工具批次");
  expect(() => validateFinalBatch([null] as never)).toThrow("工具调用");
  expect(() => validateFinalBatch([{ name: "submit_assignment_final" }] as never)).toThrow("arguments");
  expect(() => validateFinalBatch([{ name: "submit_assignment_final", arguments: null }] as never)).toThrow("arguments");
  expect(() => validateFinalBatch([{ name: "submit_assignment_final", arguments: {} }])).toThrow("arguments");
  expect(() => validateFinalBatch([{ name: "submit_assignment_final", arguments: { report: "一" }, extra: true } as never])).toThrow("未知字段");
  expect(() => validateFinalBatch([{ name: "未知工具", arguments: { value: "一" } }])).toThrow("工具名");
});

test("关门后不再授予新的发送许可", () => {
  const gate = createAdmissionGate();
  const old = gate.grant("执行一");
  gate.close("执行一", "sha256:f62369e3942b1ea3381c69e8bafdab6dd956f11fbc374371e2b870431776bd90");
  expect(() => gate.grant("执行一")).toThrow("执行准入已关闭");
  expect(old.runId).toBe("执行一");
});

test("Authority 断连只返回本地 pending_commit 且先关闭停止门", async () => {
  const calls: string[] = [];
  const gate = createAdmissionGate();
  const permit = gate.grant("执行一");
  const intake = createTerminalIntake({
    gate,
    permit,
    stop: { request: (runId) => { calls.push(`stop:${runId}`); } },
    spool: { put: async (item) => { calls.push("spool"); return { id: item.id, payloadHash: item.payloadHash, state: "pending_commit" }; } },
    deliver: async () => { calls.push("deliver"); throw Object.assign(new Error("authority transport 断连"), { code: "manager_disconnect", source: "authority_transport" }); },
  });
  await expect(intake.accept(envelope())).resolves.toEqual({ status: "PENDING_COMMIT", receiptId: "交付一", runStatus: "stopping" });
  expect(calls[0]).toBe("stop:执行一");
  expect(calls).toContain("spool");
  expect(calls).toContain("deliver");
});

test("业务拒绝保持原错误且 spool 失败记录独立 gap", async () => {
  const errors: unknown[] = [];
  const businessError = Object.assign(new Error("业务 schema 拒绝"), { code: "schema_rejected" });
  const intake = createTerminalIntake({
    gate: createAdmissionGate(),
    stop: { request: () => undefined },
    spool: { put: async () => { throw new Error("磁盘不可写"); } },
    deliver: async () => { throw businessError; },
    onGap: (gap) => { errors.push(gap.error); },
  });
  await expect(intake.accept(envelope())).rejects.toBeInstanceOf(Error);
  expect(errors).toHaveLength(1);
  expect(isAuthorityUnavailable(businessError)).toBe(false);
});

test("业务 timeout 不得冒充 Authority pending，明确 transport timeout 才可 pending", () => {
  expect(isAuthorityUnavailable({ code: "timeout" })).toBe(false);
  expect(isAuthorityUnavailable(new Error("request timeout"))).toBe(false);
  expect(isAuthorityUnavailable(new Error("authority timeout"))).toBe(false);
  expect(isAuthorityUnavailable(new Error("authority request timed out"))).toBe(false);
  expect(isAuthorityUnavailable(new Error("transport timeout"))).toBe(false);
  expect(isAuthorityUnavailable({ code: "request_timeout", source: "authority_transport" })).toBe(true);
  expect(isAuthorityUnavailable({ code: "manager_disconnect", source: "authority_transport" })).toBe(true);
  expect(isAuthorityUnavailable(new Error("transport timeout"))).toBe(false);
  expect(isAuthorityUnavailable(new Error("IPC 请求超时"))).toBe(false);
  expect(isAuthorityUnavailable(new Error("Authority transport request timeout"))).toBe(false);
  expect(isAuthorityUnavailable({ name: "TimeoutError", source: "authority_transport" })).toBe(true);
});

test("跨 run permit 在关门前即被拒绝且不触发停止或交付", async () => {
  const gate = createAdmissionGate();
  const permit = gate.grant("执行二");
  const calls: string[] = [];
  const intake = createTerminalIntake({
    gate,
    permit,
    stop: { request: () => { calls.push("stop"); } },
    spool: { put: async () => { calls.push("spool"); return { id: "交付一", payloadHash: digest(body), state: "pending_commit" }; } },
    deliver: async () => { calls.push("deliver"); return { ok: true }; },
  });
  await expect(intake.accept(envelope())).rejects.toThrow("permit 与 envelope runId 不匹配");
  expect(calls).toEqual([]);
});

test("spool 永久 pending 时 hard 动作仍独立触发", () => {
  const clock = new FakeClock();
  const hard: string[] = [];
  const spool = deferred<{ id: string; payloadHash: string; state: "pending_commit" }>();
  const stop = createStopCoordinator({ clock, onHard: (runId) => { hard.push(runId); } });
  const intake = createTerminalIntake({
    gate: createAdmissionGate({ clock: () => clock.now() }),
    stop,
    spool: { put: () => spool.promise },
    deliver: async () => ({ status: "REPORT_ACCEPTED" }),
  });
  void intake.accept(envelope());
  clock.advance(10_000);
  expect(hard).toEqual(["执行一"]);
  spool.resolve({ id: "交付一", payloadHash: digest(body), state: "pending_commit" });
});

test("丢回执后同 run 异 hash 仍被锁定", async () => {
  const gate = createAdmissionGate();
  const stop = { request: () => undefined };
  const intake = createTerminalIntake({
    gate,
    stop,
    spool: { put: async (item) => ({ id: item.id, payloadHash: item.payloadHash, state: "pending_commit" }) },
    deliver: async () => { throw { code: "request_timeout", source: "authority_transport" }; },
  });
  await intake.accept(envelope());
  const changed = { ...body, reportBytesBase64: "5Y+R5oGv5LqM" };
  await expect(intake.accept(envelope({ body: changed, payloadHash: digest(changed) }))).rejects.toThrow("终态摘要冲突");
});
