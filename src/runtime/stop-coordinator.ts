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

function assertClosure(value: unknown, runId: string): asserts value is GateClosure {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("停止 closure 必须是对象");
  const candidate = value as Record<string, unknown>;
  if (!("payloadHash" in candidate)) throw new Error("停止 closure 缺少 payloadHash");
  if (!("closedAt" in candidate)) throw new Error("停止 closure 缺少 closedAt");
  if (!("gateRevision" in candidate)) throw new Error("停止 closure 缺少 gateRevision");
  const keys = Reflect.ownKeys(candidate);
  if (keys.length !== 4 || keys.some((key) => typeof key !== "string" || !["runId", "gateRevision", "payloadHash", "closedAt"].includes(key))) throw new Error("停止 closure 字段无效");
  if (candidate.runId !== runId) throw new Error("停止关门记录与 runId 不匹配");
  if (typeof candidate.gateRevision !== "number" || !Number.isSafeInteger(candidate.gateRevision) || candidate.gateRevision < 1) throw new Error("停止 closure gateRevision 无效");
  if (typeof candidate.payloadHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(candidate.payloadHash)) throw new Error("停止 closure payloadHash 无效");
  if (typeof candidate.closedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(candidate.closedAt)) throw new Error("停止 closure closedAt 无效");
  const parsed = new Date(candidate.closedAt);
  if (Number.isNaN(parsed.getTime()) || (parsed.toISOString() !== candidate.closedAt && parsed.toISOString().replace(".000Z", "Z") !== candidate.closedAt)) throw new Error("停止 closure closedAt 无效");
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
      assertClosure(closure, runId);
      const existing = statuses.get(runId);
      if (existing) {
        if (existing.closure.payloadHash !== closure.payloadHash) throw new Error("同一 run 的停止摘要冲突");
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
