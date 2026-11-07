import type { GateClosure as RuntimeGateClosure } from "../types/runtime.js";

export type DispatchPermit = {
  runId: string;
  gateRevision: number;
  admittedAt: number;
};

export type AdmissionClosure = RuntimeGateClosure;
export type GateClosure = AdmissionClosure;

export type DispatchOutcome = {
  runId: string;
  permit: DispatchPermit;
  status: "receipt" | "unknown";
  receipt?: unknown;
  error?: unknown;
};

export type AdmissionGate = {
  grant(runId: string): DispatchPermit;
  close(runId: string, payloadHash: string): AdmissionClosure;
  isClosed(runId: string): boolean;
  closure(runId: string): AdmissionClosure | undefined;
  dispatch(permit: DispatchPermit, action: () => unknown | Promise<unknown>): Promise<DispatchOutcome>;
  consume(permit: DispatchPermit, action: () => unknown | Promise<unknown>): Promise<DispatchOutcome>;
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
  const permits = new Map<string, Set<DispatchPermit>>();
  const outcomes = new WeakMap<object, DispatchOutcome>();
  const inFlight = new WeakMap<object, Promise<DispatchOutcome>>();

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
      const permit = Object.freeze({ runId, gateRevision, admittedAt: clock() });
      const issued = permits.get(runId) ?? new Set<DispatchPermit>();
      issued.add(permit);
      permits.set(runId, issued);
      return permit;
    },

    close(runId, payloadHash) {
      requireRun(runId);
      if (typeof payloadHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(payloadHash)) throw new Error("终态 payloadHash 必须是 sha256 摘要");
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

    async dispatch(permit, action) {
      if (!permit || typeof permit !== "object" || !permits.get(permit.runId)?.has(permit)) throw new Error("发送许可无效");
      const previous = outcomes.get(permit);
      if (previous) return previous;
      const state = states.get(permit.runId);
      if (!state || permit.gateRevision !== (state.closure ? state.closure.gateRevision - 1 : state.gateRevision)) throw new Error("发送许可版本无效");
      const running = inFlight.get(permit);
      if (running) return running;
      const operation = (async () => {
        try {
          const receipt = await action();
          return { runId: permit.runId, permit, status: "receipt" as const, receipt };
        } catch (error) {
          return { runId: permit.runId, permit, status: "unknown" as const, error };
        }
      })();
      inFlight.set(permit, operation);
      try {
        const outcome = await operation;
        outcomes.set(permit, outcome);
        return outcome;
      } finally {
        inFlight.delete(permit);
      }
    },

    consume(permit, action) { return this.dispatch(permit, action); },
  };
}
