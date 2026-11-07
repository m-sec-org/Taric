import type { GateClosure as RuntimeGateClosure } from "../types/runtime.js";

export type DispatchPermit = {
  runId: string;
  gateRevision: number;
  admittedAt: number;
};

export type AdmissionClosure = RuntimeGateClosure & { payloadHash: string };
export type GateClosure = AdmissionClosure;

export type AdmissionGate = {
  grant(runId: string): DispatchPermit;
  close(runId: string, payloadHash: string): AdmissionClosure;
  isClosed(runId: string): boolean;
  closure(runId: string): AdmissionClosure | undefined;
};

export type AdmissionGateOptions = {
  /** 单调毫秒时钟；测试可注入确定性时钟。 */
  clock?: () => number;
  /** 关闭记录使用的时间，仅用于诊断，不参与期限计算。 */
  wallClock?: () => string;
};

function monotonicMilliseconds(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

export function createAdmissionGate(options: AdmissionGateOptions = {}): AdmissionGate {
  const clock = options.clock ?? monotonicMilliseconds;
  const wallClock = options.wallClock ?? (() => new Date().toISOString());
  const states = new Map<string, { gateRevision: number; closure?: AdmissionClosure }>();

  function requireRun(runId: string): void {
    if (typeof runId !== "string" || runId.length === 0) throw new Error("执行 runId 必须是非空字符串");
  }

  return {
    grant(runId) {
      requireRun(runId);
      const state = states.get(runId);
      if (state?.closure) throw new Error("执行准入已关闭");
      const gateRevision = state?.gateRevision ?? 0;
      if (!state) states.set(runId, { gateRevision });
      return Object.freeze({ runId, gateRevision, admittedAt: clock() });
    },

    close(runId, payloadHash) {
      requireRun(runId);
      if (typeof payloadHash !== "string" || payloadHash.length === 0) throw new Error("终态 payloadHash 必须是非空字符串");
      const state = states.get(runId) ?? { gateRevision: 0 };
      if (state.closure) {
        if (state.closure.payloadHash !== payloadHash) throw new Error("同一 run 的终态摘要冲突");
        return state.closure;
      }
      const closure: AdmissionClosure = Object.freeze({
        runId,
        gateRevision: state.gateRevision + 1,
        payloadHash,
        closedAt: wallClock(),
      });
      states.set(runId, { gateRevision: closure.gateRevision, closure });
      return closure;
    },

    isClosed(runId) {
      return states.get(runId)?.closure !== undefined;
    },

    closure(runId) {
      return states.get(runId)?.closure;
    },
  };
}
