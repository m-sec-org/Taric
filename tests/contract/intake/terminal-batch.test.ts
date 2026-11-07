import { expect, test } from "bun:test";
import { createAdmissionGate } from "../../../src/runtime/admission-gate.js";
import { createTerminalIntake, isAuthorityUnavailable, validateFinalBatch } from "../../../src/runtime/terminal-intake.js";
import { digest, type DeliveryEnvelope } from "../../../src/runtime/spool.js";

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

function envelope(): DeliveryEnvelope {
  return { id: "交付一", runId: "执行一", payloadHash: digest(body), body, supervisorIncarnation: "监管一", createdAt: "2026-11-07T00:00:00Z" };
}

test("final 与工具混合时整批拒绝", () => {
  expect(() => validateFinalBatch([
    { name: "bash", arguments: { command: "仅测试" } },
    { name: "submit_assignment_final", arguments: {} },
  ])).toThrow("最终提交必须独占工具批次");
});

test("普通工具批次不触发终态", () => {
  expect(validateFinalBatch([{ name: "record_assignment_progress", arguments: {} }])).toBe("normal");
});

test("关门后不再授予新的发送许可", () => {
  const gate = createAdmissionGate();
  const old = gate.grant("执行一");
  gate.close("执行一", "sha256:f62369e3942b1ea3381c69e8bafdab6dd956f11fbc374371e2b870431776bd9");
  expect(() => gate.grant("执行一")).toThrow("执行准入已关闭");
  expect(old.runId).toBe("执行一");
});

test("Authority 断连只返回本地 pending_commit 且先关闭停止门", async () => {
  const calls: string[] = [];
  const gate = createAdmissionGate();
  const intake = createTerminalIntake({
    gate,
    stop: { request: (runId) => { calls.push(`stop:${runId}`); } },
    spool: { put: async (item) => { calls.push("spool"); return { id: item.id, payloadHash: item.payloadHash, state: "pending_commit" }; } },
    deliver: async () => { calls.push("deliver"); throw Object.assign(new Error("authority 断连"), { code: "ECONNRESET" }); },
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
