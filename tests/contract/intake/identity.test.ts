import { expect, test } from "bun:test";
import { assertPhysicalObservation, sameRuntimeIdentity, type PhysicalObservation, type RuntimeIdentity } from "../../../src/types/runtime.js";

const bound: RuntimeIdentity = {
  state: "bound",
  hostId: "主机",
  bootId: "启动一",
  supervisorIncarnation: "监管一",
  workerId: "执行一",
  containerId: "容器原始ID",
  processStartIdentity: "启动时刻一",
};

test("容器名称相同不能替代精确物理身份", () => {
  expect(sameRuntimeIdentity(bound, { ...bound, containerId: "容器新ID" })).toBe(false);
  expect(sameRuntimeIdentity(bound, { ...bound, bootId: "启动二" })).toBe(false);
  expect(sameRuntimeIdentity(bound, { ...bound })).toBe(true);
});

test("两个未绑定身份不能证明同一个进程", () => {
  expect(sameRuntimeIdentity({ state: "unbound" }, { state: "unbound" })).toBe(false);
});

test("启动前绑定身份允许缺少进程启动身份", () => {
  const observation: PhysicalObservation = {
    identity: { ...bound, processStartIdentity: null },
    outcome: "never_started",
    treeExited: true,
    channelsClosed: true,
    ownedJobsReconciled: true,
    ownedActionIds: [],
    unresolvedActionIds: [],
    inventoryDigest: null,
  };
  expect(() => assertPhysicalObservation(observation)).not.toThrow();
});

test("运行中观察必须带真实进程启动身份且执行树未退出", () => {
  const observation: PhysicalObservation = {
    identity: bound,
    outcome: "running",
    treeExited: true,
    channelsClosed: false,
    ownedJobsReconciled: false,
    ownedActionIds: [],
    unresolvedActionIds: [],
    inventoryDigest: null,
  };
  expect(() => assertPhysicalObservation(observation)).toThrow("running");
});

test("不存在观察只能使用未绑定身份并提供完整盘点摘要", () => {
  const observation: PhysicalObservation = {
    identity: { state: "unbound" },
    outcome: "absent",
    treeExited: true,
    channelsClosed: true,
    ownedJobsReconciled: true,
    ownedActionIds: [],
    unresolvedActionIds: [],
    inventoryDigest: "sha256:" + "a".repeat(64),
  };
  expect(() => assertPhysicalObservation(observation)).not.toThrow();
  expect(() => assertPhysicalObservation({ ...observation, inventoryDigest: null })).toThrow("inventoryDigest");
});
