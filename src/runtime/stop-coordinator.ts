import type { GateClosure } from "../types/runtime.js";

export type StopPhase = "requested" | "grace" | "hard" | "completed" | "unknown";

export type StopStatus = {
  runId: string;
  closure: GateClosure;
  requestedAt: number;
  graceDeadline: number;
  hardDeadline: number;
  phase: StopPhase;
  completedAt?: number;
};

export type StopClock = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout?(handle: unknown): void;
};

export type StopCoordinatorOptions = {
  clock?: StopClock | (() => number);
  graceMs?: number;
  hardMs?: number;
  onGrace?: (runId: string, closure: GateClosure) => void | Promise<void>;
  onHard?: (runId: string, closure: GateClosure) => void | Promise<void>;
  onError?: (error: unknown, runId: string, phase: "grace" | "hard") => void;
};

export type StopCoordinator = {
  request(runId: string, closure: GateClosure): void;
  getStatus(runId: string): StopStatus | undefined;
  status(runId: string): StopStatus | undefined;
  markComplete(runId: string): void;
  complete(runId: string): void;
  markUnknown(runId: string): void;
  query(runId: string): StopStatus | undefined;
};

const DEFAULT_GRACE_MS = 3_000;
const DEFAULT_HARD_MS = 10_000;

function monotonicMilliseconds(): number { return Number(process.hrtime.bigint()) / 1_000_000; }

function defaultClock(): StopClock {
  return {
    now: monotonicMilliseconds,
    setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

function resolveClock(value: StopCoordinatorOptions["clock"]): StopClock {
  if (!value) return defaultClock();
  if (typeof value === "function") return { now: value, setTimeout: (callback, delayMs) => setTimeout(callback, delayMs), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
  return value;
}

function payloadHashOf(closure: GateClosure): string | undefined {
  const candidate = closure as GateClosure & { payloadHash?: unknown };
  return typeof candidate.payloadHash === "string" ? candidate.payloadHash : undefined;
}

export function createStopCoordinator(options: StopCoordinatorOptions = {}): StopCoordinator {
  const clock = resolveClock(options.clock);
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const hardMs = options.hardMs ?? DEFAULT_HARD_MS;
  if (!Number.isFinite(graceMs) || graceMs < 0 || !Number.isFinite(hardMs) || hardMs <= graceMs) throw new Error("停止期限必须满足 hard 大于 grace");
  const statuses = new Map<string, StopStatus>();
  const timers = new Map<string, { grace: unknown; hard: unknown }>();

  function invoke(action: ((runId: string, closure: GateClosure) => void | Promise<void>) | undefined, runId: string, closure: GateClosure, phase: "grace" | "hard"): void {
    if (!action) return;
    try {
      // 回收动作只能被触发，不能让其挂起阻塞 hard 期限。
      void Promise.resolve(action(runId, closure)).catch((error) => options.onError?.(error, runId, phase));
    } catch (error) {
      options.onError?.(error, runId, phase);
    }
  }

  function cancelTimers(runId: string): void {
    const handles = timers.get(runId);
    if (!handles) return;
    clock.clearTimeout?.(handles.grace);
    clock.clearTimeout?.(handles.hard);
    timers.delete(runId);
  }

  const coordinator: StopCoordinator = {
    request(runId, closure) {
      if (typeof runId !== "string" || runId.length === 0) throw new Error("停止 runId 必须是非空字符串");
      if (!closure || closure.runId !== runId) throw new Error("停止关门记录与 runId 不匹配");
      const existing = statuses.get(runId);
      if (existing) {
        const oldHash = payloadHashOf(existing.closure);
        const newHash = payloadHashOf(closure);
        if (oldHash !== undefined && newHash !== undefined && oldHash !== newHash) throw new Error("同一 run 的停止摘要冲突");
        if (existing.closure.gateRevision !== closure.gateRevision) throw new Error("同一 run 的停止关门版本冲突");
        return;
      }
      const requestedAt = clock.now();
      const status: StopStatus = {
        runId,
        closure,
        requestedAt,
        graceDeadline: requestedAt + graceMs,
        hardDeadline: requestedAt + hardMs,
        phase: "requested",
      };
      statuses.set(runId, status);
      const grace = clock.setTimeout(() => {
        const current = statuses.get(runId);
        if (!current || current.phase === "completed" || current.phase === "unknown") return;
        current.phase = "grace";
        invoke(options.onGrace, runId, closure, "grace");
      }, graceMs);
      const hard = clock.setTimeout(() => {
        const current = statuses.get(runId);
        if (!current || current.phase === "completed") return;
        current.phase = "hard";
        invoke(options.onHard, runId, closure, "hard");
      }, hardMs);
      timers.set(runId, { grace, hard });
    },

    getStatus(runId) {
      const value = statuses.get(runId);
      if (!value) return undefined;
      return { ...value, closure: { ...value.closure } };
    },

    status(runId) { return coordinator.getStatus(runId); },

    query(runId) { return coordinator.getStatus(runId); },

    markComplete(runId) {
      const current = statuses.get(runId);
      if (!current) throw new Error("停止尚未请求");
      if (current.phase === "completed") return;
      current.phase = "completed";
      current.completedAt = clock.now();
      cancelTimers(runId);
    },

    complete(runId) { coordinator.markComplete(runId); },

    markUnknown(runId) {
      const current = statuses.get(runId);
      if (!current) throw new Error("停止尚未请求");
      if (current.phase === "completed") return;
      current.phase = "unknown";
      cancelTimers(runId);
    },
  };
  return coordinator;
}

export { DEFAULT_GRACE_MS, DEFAULT_HARD_MS };
