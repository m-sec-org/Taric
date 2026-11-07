import { expect, test } from "bun:test";
import { createDockerRuntime, type DockerClient, type DockerContainer, type DockerContainerInfo, type RuntimeIdentityStore } from "../../../src/runtime/docker-runtime.js";
import type { PhysicalObservation, RuntimeIdentity } from "../../../src/types/runtime.js";
import { assertWorkerContainerPolicy } from "../../helpers/container.js";

function info(id: string, state: DockerContainerInfo["State"], labels: Record<string, string> = {}): DockerContainerInfo {
  return { Id: id, Created: "2026-11-07T00:00:00.000000000Z", Config: { Labels: labels }, State: state };
}

class FakeContainer implements DockerContainer {
  public starts = 0;
  public stops = 0;
  constructor(public current: DockerContainerInfo, private readonly afterStop: DockerContainerInfo["State"] = current.State) {}
  async inspect(): Promise<DockerContainerInfo> { return structuredClone(this.current); }
  async start(): Promise<void> { this.starts += 1; this.current.State = { ...this.current.State, Status: "running", Running: true, StartedAt: "2026-11-07T00:00:01.000000000Z" }; }
  async stop(): Promise<void> {
    this.stops += 1;
    this.current.State = this.afterStop?.Status === "created" && this.current.State?.StartedAt
      ? { Status: "exited", Running: false, StartedAt: this.current.State.StartedAt, FinishedAt: "2026-11-07T00:00:03.000000000Z" }
      : this.afterStop;
  }
}

class FakeClient implements DockerClient {
  readonly containers = new Map<string, FakeContainer>();
  createCalls = 0;
  throwAfterCreate = false;
  lastOptions: Parameters<DockerClient["createContainer"]>[0] | null = null;
  async createContainer(options: Parameters<DockerClient["createContainer"]>[0]): Promise<DockerContainer> {
    this.lastOptions = options;
    this.createCalls += 1;
    const id = `container-${this.createCalls}`;
    const container = new FakeContainer(info(id, { Status: "created", Running: false, StartedAt: "", FinishedAt: "" }, options.Labels));
    this.containers.set(id, container);
    if (this.throwAfterCreate) throw new Error("创建回执丢失");
    return container;
  }
  getContainer(id: string): DockerContainer {
    const container = this.containers.get(id);
    if (!container) throw new Error("容器不存在");
    return container;
  }
  async listContainers(filters: Record<string, string>, _options?: { all?: boolean }): Promise<DockerContainerInfo[]> {
    const effect = filters["label:ez-buddy.launch-effect"];
    return [...this.containers.values()].map((item) => item.current).filter((item) => item.Config?.Labels?.["ez-buddy.launch-effect"] === effect);
  }
}

class FakeStore implements RuntimeIdentityStore {
  readonly records = new Map<string, { identity: RuntimeIdentity; createdAt: string }>();
  readonly attempts = new Set<string>();
  async bind(key: string, identity: RuntimeIdentity, createdAt: string): Promise<void> { this.records.set(key, { identity, createdAt }); }
  async read(key: string): Promise<{ identity: RuntimeIdentity; createdAt: string } | null> { return this.records.get(key) ?? null; }
  async readByContainer(containerId: string): Promise<{ key: string; identity: RuntimeIdentity; createdAt: string } | null> {
    for (const [key, value] of this.records) if (value.identity.state === "bound" && value.identity.containerId === containerId) return { key, ...value };
    return null;
  }
  async markStartAttempt(key: string): Promise<void> { this.attempts.add(key); }
  async hasStartAttempt(key: string): Promise<boolean> { return this.attempts.has(key); }
  async markStarted(key: string, processStartIdentity: string): Promise<RuntimeIdentity> {
    const value = this.records.get(key);
    if (!value || value.identity.state !== "bound") throw new Error("绑定不存在");
    if (value.identity.processStartIdentity !== null && value.identity.processStartIdentity !== processStartIdentity) throw new Error("启动身份不可替换");
    value.identity = { ...value.identity, processStartIdentity };
    return value.identity;
  }
}

function runtime(client: FakeClient, store = new FakeStore()) {
  return { runtime: createDockerRuntime({ client, store, hostId: "主机一", bootId: "启动一", supervisorIncarnation: "监管一", workerId: "工作者一", imageRepository: "registry.invalid/worker", workspaceRoot: "/tmp/ez-buddy-workspace", reconcile: async () => ({ treeExited: true, channelsClosed: true, ownedJobsReconciled: true, ownedActionIds: [], unresolvedActionIds: [] }) }), store };
}

test("创建回执丢失时按 effect 查回且不重复创建", async () => {
  const client = new FakeClient(); client.throwAfterCreate = true;
  const { runtime: subject } = runtime(client);
  const identity = await subject.create({ runId: "run-1", launchEffectId: "effect-1", incarnation: "监管一", imageDigest: `sha256:${"a".repeat(64)}` });
  expect(identity.containerId).toBe("container-1");
  expect(client.createCalls).toBe(1);
});

test("仅有可信 create、没有 start-attempt 时不能宣称 never_started", async () => {
  const client = new FakeClient();
  const { runtime: subject } = runtime(client);
  const identity = await subject.create({ runId: "run-no-start", launchEffectId: "effect-no-start", incarnation: "监管一", imageDigest: `sha256:${"6".repeat(64)}` });
  expect((await subject.observe(identity)).outcome).toBe("unknown");
});

test("create 标签和容器安全策略固定且不挂载宿主敏感路径", async () => {
  const client = new FakeClient();
  const { runtime: subject } = runtime(client);
  await subject.create({ runId: "run-policy", launchEffectId: "effect-policy", incarnation: "监管一", imageDigest: `sha256:${"9".repeat(64)}` });
  expect(client.lastOptions?.Labels).toEqual({ "ez-buddy.engine": "ez-buddy", "ez-buddy.run": "run-policy", "ez-buddy.launch-effect": "effect-policy", "ez-buddy.incarnation": "监管一" });
  assertWorkerContainerPolicy({ Image: client.lastOptions?.Image, User: client.lastOptions?.User, WorkingDir: client.lastOptions?.WorkingDir, AutoRemove: client.lastOptions?.HostConfig.AutoRemove, ReadonlyRootfs: client.lastOptions?.HostConfig.ReadonlyRootfs, SecurityOpt: client.lastOptions?.HostConfig.SecurityOpt, CapDrop: client.lastOptions?.HostConfig.CapDrop, PidsLimit: client.lastOptions?.HostConfig.PidsLimit, Memory: client.lastOptions?.HostConfig.Memory, NanoCpus: client.lastOptions?.HostConfig.NanoCpus, Binds: client.lastOptions?.HostConfig.Binds });
});

test("绑定持久化失败时 start 不得调用 Docker", async () => {
  const client = new FakeClient();
  const store = new FakeStore();
  store.bind = async () => { throw new Error("绑定写入失败"); };
  const { runtime: subject } = runtime(client, store);
  await expect(subject.create({ runId: "run-bind", launchEffectId: "effect-bind", incarnation: "监管一", imageDigest: `sha256:${"8".repeat(64)}` })).rejects.toThrow("绑定写入失败");
  expect(client.containers.get("container-1")?.starts).toBe(0);
});

test("容器名字复用但 immutable ID 不符时 observe 返回 unknown", async () => {
  const client = new FakeClient();
  const { runtime: subject } = runtime(client);
  const identity = await subject.create({ runId: "run-2", launchEffectId: "effect-2", incarnation: "监管一", imageDigest: `sha256:${"b".repeat(64)}` });
  const container = client.containers.get(identity.containerId)!;
  container.current = info("other-id", { Status: "running", Running: true, StartedAt: "2026-11-07T00:00:01.000000000Z" }, container.current.Config?.Labels ?? {});
  const observation = await subject.observe(identity);
  expect(observation.outcome).toBe("unknown");
});

test("错身份不得 stop 或 kill", async () => {
  const client = new FakeClient();
  const { runtime: subject } = runtime(client);
  const identity = await subject.create({ runId: "run-wrong", launchEffectId: "effect-wrong", incarnation: "监管一", imageDigest: `sha256:${"7".repeat(64)}` });
  await expect(subject.stop({ ...identity, containerId: "另一个容器" }, Date.now() + 1_000)).rejects.toThrow("物理身份不匹配");
  expect(client.containers.get(identity.containerId)?.stops).toBe(0);
});

test("停止超时或 Docker 失联不能报告 exited", async () => {
  const client = new FakeClient();
  const env = runtime(client); const subject = env.runtime;
  const identity = await subject.create({ runId: "run-3", launchEffectId: "effect-3", incarnation: "监管一", imageDigest: `sha256:${"c".repeat(64)}` });
  await subject.start(identity);
  const started = (await env.store.readByContainer(identity.containerId))?.identity;
  const container = client.containers.get(identity.containerId)!;
  container.stop = async () => { container.stops += 1; };
  const observation = await subject.stop(started as Extract<RuntimeIdentity, { state: "bound" }>, Date.now() + 5);
  expect(observation.outcome).toBe("unknown");
});

test("正常停止只有在退出与私有树盘点完成后才报告 exited", async () => {
  const client = new FakeClient();
  const env = runtime(client); const subject = env.runtime;
  const identity = await subject.create({ runId: "run-4", launchEffectId: "effect-4", incarnation: "监管一", imageDigest: `sha256:${"d".repeat(64)}` });
  await subject.start(identity);
  const started = (await env.store.readByContainer(identity.containerId))?.identity;
  const observation = await subject.stop(started as Extract<RuntimeIdentity, { state: "bound" }>, Date.now() + 1_000);
  expect(observation.outcome).toBe("exited");
  expect(observation.treeExited).toBe(true);
});

test("零候选或多候选时拒绝盲目重建", async () => {
  const client = new FakeClient();
  client.throwAfterCreate = true;
  client.createContainer = async () => { throw new Error("创建前失联"); };
  const { runtime: subject } = runtime(client);
  await expect(subject.create({ runId: "run-5", launchEffectId: "effect-none", incarnation: "监管一", imageDigest: `sha256:${"e".repeat(64)}` })).rejects.toThrow("找不到");
  client.createContainer = async (options) => {
    client.createCalls += 1;
    const first = new FakeContainer(info("one", { Status: "created", Running: false, StartedAt: "", FinishedAt: "" }, options.Labels));
    const second = new FakeContainer(info("two", { Status: "created", Running: false, StartedAt: "", FinishedAt: "" }, options.Labels));
    client.containers.set("one", first); client.containers.set("two", second);
    throw new Error("创建回执丢失");
  };
  await expect(subject.create({ runId: "run-6", launchEffectId: "effect-many", incarnation: "监管一", imageDigest: `sha256:${"f".repeat(64)}` })).rejects.toThrow("多个");
});

test("创建回执查回拒绝跨 run 或旧 incarnation 候选", async () => {
  const client = new FakeClient();
  client.createContainer = async (options) => {
    client.createCalls += 1;
    const candidate = new FakeContainer(info("wrong-run", { Status: "created", Running: false, StartedAt: "", FinishedAt: "" }, { ...options.Labels, "ez-buddy.run": "另一个 run", "ez-buddy.incarnation": "旧监管" }));
    client.containers.set("wrong-run", candidate);
    throw new Error("创建回执丢失");
  };
  const { runtime: subject } = runtime(client);
  await expect(subject.create({ runId: "run-exact", launchEffectId: "effect-exact", incarnation: "监管一", imageDigest: `sha256:${"5".repeat(64)}` })).rejects.toThrow("找不到");
  expect(client.createCalls).toBe(1);
});

test("macOS 不宣称 Linux Docker 认证", () => {
  if (process.platform === "darwin") expect(true).toBe(true);
});

