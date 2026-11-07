import { expect, test } from "bun:test";
import { createDockerRuntime, type DockerClient, type DockerContainerInfo, type RuntimeIdentityStore } from "../../../src/runtime/docker-runtime.js";
import type { RuntimeIdentity } from "../../../src/types/runtime.js";

test("start 回执丢失可通过 inspect 补齐一次 processStartIdentity", async () => {
  const records = new Map<string, { identity: RuntimeIdentity; createdAt: string }>();
  const attempts = new Set<string>();
  const store: RuntimeIdentityStore = {
    async bind(key, identity, createdAt) { records.set(key, { identity, createdAt }); },
    async read(key) { return records.get(key) ?? null; },
    async readByContainer(containerId) { for (const [key, value] of records) if (value.identity.state === "bound" && value.identity.containerId === containerId) return { key, ...value }; return null; },
    async markStartAttempt(key) { attempts.add(key); },
    async hasStartAttempt(key) { return attempts.has(key); },
    async markStarted(key, processStartIdentity) {
      const value = records.get(key); if (!value || value.identity.state !== "bound") throw new Error("绑定不存在");
      value.identity = { ...value.identity, processStartIdentity }; return value.identity;
    },
  };
  let current: DockerContainerInfo = { Id: "container-start", Created: "2026-11-07T00:00:00.000000000Z", Config: { Labels: { "ez-buddy.engine": "ez-buddy", "ez-buddy.run": "run-start", "ez-buddy.launch-effect": "effect-start", "ez-buddy.incarnation": "监管一" } }, State: { Status: "created", Running: false, StartedAt: "", FinishedAt: "" } };
  let starts = 0;
  const container = { async inspect() { return structuredClone(current); }, async start() { starts += 1; current = { ...current, State: { Status: "running", Running: true, StartedAt: "2026-11-07T00:00:02.000000000Z", FinishedAt: "" } }; }, async stop() {} };
  const client: DockerClient = { async createContainer() { return container; }, getContainer() { return container; }, async listContainers() { return [current]; } };
  const subject = createDockerRuntime({ client, store, hostId: "主机一", bootId: "启动一", supervisorIncarnation: "监管一", workerId: "工作者一", imageRepository: "registry.invalid/worker", workspaceRoot: "/tmp/workspace", reconcile: async () => ({ treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [] }) });
  const identity = await subject.create({ runId: "run-start", launchEffectId: "effect-start", incarnation: "监管一", imageDigest: `sha256:${"1".repeat(64)}` });
  await subject.start(identity);
  expect(starts).toBe(1);
  const saved = await store.read("run-start/effect-start");
  expect(saved?.identity.state === "bound" && saved.identity.processStartIdentity).toBe("container-start:2026-11-07T00:00:02.000000000Z");
});

test("start 回执丢失且容器仍为 created 时 observe 保留 unknown", async () => {
  const records = new Map<string, { identity: RuntimeIdentity; createdAt: string }>();
  const attempts = new Set<string>();
  const store: RuntimeIdentityStore = {
    async bind(key, identity, createdAt) { records.set(key, { identity, createdAt }); },
    async read(key) { return records.get(key) ?? null; },
    async readByContainer(containerId) { for (const [key, value] of records) if (value.identity.state === "bound" && value.identity.containerId === containerId) return { key, ...value }; return null; },
    async markStartAttempt(key) { attempts.add(key); },
    async hasStartAttempt(key) { return attempts.has(key); },
    async markStarted(key, processStartIdentity) {
      const value = records.get(key); if (!value || value.identity.state !== "bound") throw new Error("绑定不存在");
      value.identity = { ...value.identity, processStartIdentity }; return value.identity;
    },
  };
  const current: DockerContainerInfo = { Id: "container-lost", Created: "2026-11-07T00:00:00.000000000Z", Config: { Labels: { "ez-buddy.engine": "ez-buddy", "ez-buddy.run": "run-lost", "ez-buddy.launch-effect": "effect-lost", "ez-buddy.incarnation": "监管一" } }, State: { Status: "created", Running: false, StartedAt: "", FinishedAt: "" } };
  const container = { async inspect() { return structuredClone(current); }, async start() { throw new Error("启动回执丢失"); }, async stop() {} };
  const client: DockerClient = { async createContainer() { return container; }, getContainer() { return container; }, async listContainers() { return [current]; } };
  const subject = createDockerRuntime({ client, store, hostId: "主机一", bootId: "启动一", supervisorIncarnation: "监管一", workerId: "工作者一", imageRepository: "registry.invalid/worker", workspaceRoot: "/tmp/workspace", reconcile: async () => ({ treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [] }) });
  const identity = await subject.create({ runId: "run-lost", launchEffectId: "effect-lost", incarnation: "监管一", imageDigest: `sha256:${"2".repeat(64)}` });
  await expect(subject.start(identity)).rejects.toThrow("启动回执丢失");
  expect(attempts.has("run-lost/effect-lost")).toBe(true);
  expect((await subject.observe(identity)).outcome).toBe("unknown");
});
