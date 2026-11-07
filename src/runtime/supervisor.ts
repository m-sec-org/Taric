import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openFixedLock, readBootId, advanceIncarnation } from "./incarnation.js";
import { assertPhysicalObservation, type GateClosure, type PhysicalObservation, type RuntimeIdentity, type SupervisorClient } from "../types/runtime.js";

export type SupervisorOptions = {
  identity?: RuntimeIdentity;
  observe?: (runId: string) => Promise<PhysicalObservation>;
  stop?: (runId: string) => Promise<void>;
  clock?: () => string;
};

export class Supervisor implements SupervisorClient {
  private readonly gates = new Map<string, { payloadHash: string; closure: GateClosure }>();
  private readonly stopped = new Set<string>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly options: SupervisorOptions;

  constructor(options: SupervisorOptions = {}) { this.options = options; }

  closeGate(runId: string, payloadHash: string): GateClosure {
    if (!runId || typeof payloadHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(payloadHash)) throw new Error("关门请求 payloadHash 必须是 sha256 摘要");
    const existing = this.gates.get(runId);
    if (existing) {
      if (existing.payloadHash !== payloadHash) throw new Error("同一 run 的关门摘要冲突");
      return existing.closure;
    }
    const closure = { runId, gateRevision: 1, payloadHash, closedAt: (this.options.clock ?? (() => new Date().toISOString()))() };
    this.gates.set(runId, { payloadHash, closure });
    return closure;
  }

  async observe(runId: string): Promise<PhysicalObservation> {
    if (!runId) throw new Error("观察请求缺少 runId");
    const observation = this.options.observe
      ? await this.options.observe(runId)
      : { identity: this.options.identity ?? { state: "unbound" }, outcome: "unknown", treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: null } satisfies PhysicalObservation;
    assertPhysicalObservation(observation);
    return observation;
  }

  async stop(runId: string): Promise<void> {
    if (!runId) throw new Error("停止请求缺少 runId");
    if (this.stopped.has(runId)) return;
    const existing = this.stopping.get(runId);
    if (existing) return existing;
    const operation = (async () => {
      if (this.options.stop) await this.options.stop(runId);
      this.stopped.add(runId);
    })();
    this.stopping.set(runId, operation);
    try {
      await operation;
    } catch (error) {
      this.stopping.delete(runId);
      throw error;
    }
    this.stopping.delete(runId);
  }
}

export type LockedSupervisorOptions = {
  dataRoot: string;
  lockPath: string;
  incarnationPath?: string;
  bootIdPath?: string;
};

async function runOwnedSupervisor(options: LockedSupervisorOptions): Promise<void> {
  const bootId = await readBootId(options.bootIdPath);
  const incarnation = await advanceIncarnation(options.incarnationPath ?? `${options.dataRoot}/supervisor.incarnation`);
  process.stdout.write(`${JSON.stringify({ ready: true, bootId, supervisorIncarnation: incarnation })}\n`);
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    process.once("SIGTERM", done);
    process.once("SIGINT", done);
  });
}

export type LockedSupervisorProcess = { pid: number; ready: Promise<boolean>; stop(): Promise<void> };

export async function spawnLockedSupervisor(options: LockedSupervisorOptions): Promise<LockedSupervisorProcess> {
  if (process.platform !== "linux") throw new Error("固定 flock 监管入口仅支持 Linux");
  const lockHandle = await openFixedLock(options.lockPath);
  let child;
  try {
    child = spawn("flock", ["--exclusive", "--nonblock", "3", process.execPath, fileURLToPath(import.meta.url), "--owned-supervisor", JSON.stringify(options)], { stdio: ["ignore", "pipe", "pipe", lockHandle.fd] });
  } finally {
    await lockHandle.close();
  }
  const ready = new Promise<boolean>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("监管进程就绪超时")), 5_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const line = output.split("\n")[0];
      if (!line) return;
      clearTimeout(timer);
      try { resolve(Boolean((JSON.parse(line) as { ready?: boolean }).ready)); } catch { reject(new Error("监管就绪消息无效")); }
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => { if (code !== 0) { clearTimeout(timer); reject(new Error(`监管锁竞争失败，退出码 ${code}`)); } });
  });
  return {
    pid: child.pid ?? -1,
    ready,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    },
  };
}

if (process.argv[2] === "--owned-supervisor") {
  const options = JSON.parse(process.argv[3] ?? "{}") as LockedSupervisorOptions;
  await runOwnedSupervisor(options);
}
