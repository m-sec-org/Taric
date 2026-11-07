import { assertPhysicalObservation, type PhysicalObservation, type RuntimeIdentity } from "../types/runtime.js";
import { reconcileDockerObservation, type DockerContainerInfo, type DockerState, type ReconcileResult } from "./physical-reconcile.js";
export type { DockerContainerInfo, DockerState, ReconcileResult } from "./physical-reconcile.js";

export type DockerCreateOptions = {
  Image: string;
  name: string;
  Labels: Record<string, string>;
  WorkingDir: string;
  User: string;
  HostConfig: {
    AutoRemove: false;
    ReadonlyRootfs: true;
    SecurityOpt: ["no-new-privileges:true"];
    CapDrop: ["ALL"];
    PidsLimit: number;
    Memory: number;
    NanoCpus: number;
    Binds: string[];
  };
};

export interface DockerContainer {
  inspect(): Promise<DockerContainerInfo>;
  start(): Promise<void>;
  stop(options?: { t?: number }): Promise<void>;
}

export interface DockerClient {
  createContainer(options: DockerCreateOptions): Promise<DockerContainer>;
  getContainer(id: string): DockerContainer;
  listContainers(filters: Record<string, string>, options?: { all?: boolean }): Promise<DockerContainerInfo[]>;
}

export interface RuntimeIdentityStore {
  bind(key: string, identity: RuntimeIdentity, createdAt: string): Promise<void>;
  read(key: string): Promise<{ identity: RuntimeIdentity; createdAt: string } | null>;
  readByContainer(containerId: string): Promise<{ key: string; identity: RuntimeIdentity; createdAt: string } | null>;
  markStartAttempt(key: string): Promise<void>;
  hasStartAttempt(key: string): Promise<boolean>;
  markStarted(key: string, processStartIdentity: string): Promise<RuntimeIdentity>;
}

export type DockerRuntimeOptions = {
  client: DockerClient;
  store: RuntimeIdentityStore;
  hostId: string;
  bootId: string;
  supervisorIncarnation: string;
  workerId: string;
  imageRepository: string;
  workspaceRoot: string;
  pidsLimit?: number;
  memoryBytes?: number;
  nanoCpus?: number;
  reconcile: (identity: RuntimeIdentity, info: DockerContainerInfo) => Promise<ReconcileResult>;
  now?: () => number;
};

export type CreateRuntimeInput = { runId: string; launchEffectId: string; incarnation: string; imageDigest: string };

function sha256(value: string): boolean { return /^sha256:[0-9a-f]{64}$/.test(value); }
function keyOf(input: { runId: string; launchEffectId: string }): string { return `${input.runId}/${input.launchEffectId}`; }
function labelsOf(input: CreateRuntimeInput): Record<string, string> {
  return { "ez-buddy.engine": "ez-buddy", "ez-buddy.run": input.runId, "ez-buddy.launch-effect": input.launchEffectId, "ez-buddy.incarnation": input.incarnation };
}
function stateRunning(state: DockerState | null | undefined): boolean { return state?.Running === true || state?.Status === "running"; }

export class DockerRuntime {
  constructor(private readonly options: DockerRuntimeOptions) {}

  async findByEffect(effectId: string, expected?: { runId: string; incarnation: string }): Promise<RuntimeIdentity[]> {
    const infos = await this.options.client.listContainers({ "label:ez-buddy.launch-effect": effectId }, { all: true });
    const identities: RuntimeIdentity[] = [];
    for (const info of infos) {
      const labels = info.Config?.Labels;
      if (!labels || labels["ez-buddy.engine"] !== "ez-buddy" || labels["ez-buddy.launch-effect"] !== effectId || expected && (labels["ez-buddy.run"] !== expected.runId || labels["ez-buddy.incarnation"] !== expected.incarnation) || !info.Id || !info.Created) continue;
      identities.push({ state: "bound", hostId: this.options.hostId, bootId: this.options.bootId, supervisorIncarnation: labels["ez-buddy.incarnation"] ?? this.options.supervisorIncarnation, workerId: this.options.workerId, containerId: info.Id, processStartIdentity: stateRunning(info.State) && info.State?.StartedAt ? `${info.Id}:${info.State.StartedAt}` : null });
    }
    return identities;
  }

  async create(input: CreateRuntimeInput): Promise<Extract<RuntimeIdentity, { state: "bound" }>> {
    if (!input.runId || !input.launchEffectId || input.incarnation !== this.options.supervisorIncarnation || !sha256(input.imageDigest) || this.options.workspaceRoot === "/" || this.options.workspaceRoot.includes("docker.sock")) throw new Error("创建参数、workspace 或 incarnation 无效");
    const key = keyOf(input);
    const existing = await this.options.store.read(key);
    if (existing) {
      if (existing.identity.state !== "bound") throw new Error("绑定身份无效");
      return existing.identity;
    }
    const labels = labelsOf(input);
    const createOptions: DockerCreateOptions = {
      Image: `${this.options.imageRepository}@${input.imageDigest}`,
      name: `ez-buddy-${input.runId}-${input.launchEffectId}`,
      Labels: labels,
      WorkingDir: "/workspace",
      User: "65532:65532",
      HostConfig: { AutoRemove: false, ReadonlyRootfs: true, SecurityOpt: ["no-new-privileges:true"], CapDrop: ["ALL"], PidsLimit: this.options.pidsLimit ?? 256, Memory: this.options.memoryBytes ?? 512 * 1024 * 1024, NanoCpus: this.options.nanoCpus ?? 1_000_000_000, Binds: [`${this.options.workspaceRoot}:/workspace:rw`] },
    };
    let container: DockerContainer;
    try { container = await this.options.client.createContainer(createOptions); } catch (error) {
      const candidates = (await this.findByEffect(input.launchEffectId, { runId: input.runId, incarnation: input.incarnation })).filter((candidate) => candidate.state === "bound");
      if (candidates.length === 0) throw new Error("创建回执丢失且找不到唯一容器", { cause: error });
      if (candidates.length !== 1) throw new Error("创建回执丢失且找到多个候选容器", { cause: error });
      container = this.options.client.getContainer(candidates[0].containerId);
    }
    const inspected = await container.inspect();
    if (inspected.Id.length === 0 || !inspected.Created || !Number.isFinite(Date.parse(inspected.Created)) || !Object.entries(labels).every(([key, value]) => inspected.Config?.Labels?.[key] === value)) throw new Error("Docker 创建归属校验失败");
    const identity = { state: "bound", hostId: this.options.hostId, bootId: this.options.bootId, supervisorIncarnation: this.options.supervisorIncarnation, workerId: this.options.workerId, containerId: inspected.Id, processStartIdentity: null } as const;
    await this.options.store.bind(key, identity, inspected.Created);
    return identity;
  }

  async start(identity: Extract<RuntimeIdentity, { state: "bound" }>): Promise<void> {
    const record = await this.readBound(identity);
    if (record.identity.processStartIdentity !== null) return;
    const binding = await this.options.store.readByContainer(identity.containerId);
    if (!binding) throw new Error("绑定身份不存在");
    await this.options.store.markStartAttempt(binding.key);
    const container = this.options.client.getContainer(identity.containerId);
    try { await container.start(); } catch (error) {
      const observation = await this.observe(identity);
      if (observation.outcome !== "running") throw error;
      return;
    }
    const observation = await this.observe(identity);
    if (observation.outcome !== "running" || observation.identity.state !== "bound" || !observation.identity.processStartIdentity) throw new Error("启动后无法确认 processStartIdentity");
  }

  async observe(identity: RuntimeIdentity): Promise<PhysicalObservation> {
    if (identity.state !== "bound") return { identity, outcome: "unknown", treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: null };
    const record = await this.options.store.readByContainer(identity.containerId);
    if (!record || record.identity.state !== "bound" || !sameBoundIdentity(record.identity, identity)) return unknown(identity);
    try {
      const info = await this.options.client.getContainer(identity.containerId).inspect();
      const keyParts = record.key.split("/");
      const expected = { "ez-buddy.engine": "ez-buddy", "ez-buddy.run": keyParts[0] ?? "", "ez-buddy.launch-effect": keyParts[1] ?? "", "ez-buddy.incarnation": identity.supervisorIncarnation };
      if (info.Id !== identity.containerId || info.Created !== record.createdAt || !expected["ez-buddy.run"] || !expected["ez-buddy.launch-effect"]) return unknown(identity);
      const observation = info.State?.Status && ["created", "configured"].includes(info.State.Status) && !info.State.Running && !(await this.options.store.hasStartAttempt(record.key))
        ? unknown(record.identity)
        : await reconcileDockerObservation(record.identity, info, { expectedLabels: expected, reconcile: this.options.reconcile });
      if (observation.outcome === "running" && observation.identity.state === "bound" && record.identity.processStartIdentity === null && observation.identity.processStartIdentity) await this.options.store.markStarted(record.key, observation.identity.processStartIdentity);
      return observation;
    } catch { return unknown(identity); }
  }

  async stop(identity: Extract<RuntimeIdentity, { state: "bound" }>, deadline: number): Promise<PhysicalObservation> {
    const record = await this.readBound(identity);
    if (!Number.isFinite(deadline) || (this.options.now?.() ?? Date.now()) >= deadline) return unknown(record.identity);
    let container: DockerContainer;
    try { container = this.options.client.getContainer(identity.containerId); await container.stop({ t: 10 }); } catch { return unknown(record.identity); }
    while ((this.options.now?.() ?? Date.now()) < deadline) {
      try {
        const observation = await this.observe(identity);
        if (observation.outcome === "exited" || observation.outcome === "never_started") return observation;
        if (!stateRunning((await container.inspect()).State)) {
          const final = await this.observe(identity);
          if (final.outcome === "exited") return final;
        }
      } catch { return unknown(record.identity); }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return unknown(record.identity);
  }

  private async readBound(identity: Extract<RuntimeIdentity, { state: "bound" }>): Promise<{ identity: Extract<RuntimeIdentity, { state: "bound" }>; createdAt: string }> {
    const record = await this.options.store.readByContainer(identity.containerId);
    if (!record || record.identity.state !== "bound" || record.identity.containerId !== identity.containerId || record.identity.hostId !== identity.hostId || record.identity.bootId !== identity.bootId || record.identity.supervisorIncarnation !== identity.supervisorIncarnation || record.identity.workerId !== identity.workerId || record.identity.processStartIdentity !== identity.processStartIdentity) throw new Error("物理身份不匹配");
    if (record.identity.state !== "bound") throw new Error("绑定身份无效");
    return record as { identity: Extract<RuntimeIdentity, { state: "bound" }>; createdAt: string };
  }

}

export function createDockerRuntime(options: DockerRuntimeOptions): DockerRuntime { return new DockerRuntime(options); }

function unknown(identity: RuntimeIdentity): PhysicalObservation { return { identity, outcome: "unknown", treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: null }; }

function sameBoundIdentity(a: Extract<RuntimeIdentity, { state: "bound" }>, b: Extract<RuntimeIdentity, { state: "bound" }>): boolean {
  return a.hostId === b.hostId && a.bootId === b.bootId && a.supervisorIncarnation === b.supervisorIncarnation && a.workerId === b.workerId && a.containerId === b.containerId && a.processStartIdentity === b.processStartIdentity;
}

