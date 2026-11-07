export type RuntimeIdentity =
  | { state: "unbound" }
  | {
      state: "bound";
      hostId: string;
      bootId: string;
      supervisorIncarnation: string;
      workerId: string;
      containerId: string;
      processStartIdentity: string | null;
    };

export type PhysicalObservation = {
  identity: RuntimeIdentity;
  outcome: "running" | "exited" | "never_started" | "absent" | "unknown";
  treeExited: boolean;
  channelsClosed: boolean;
  ownedJobsReconciled: boolean;
  ownedActionIds: string[];
  unresolvedActionIds: string[];
  inventoryDigest: string | null;
};

export type GateClosure = { runId: string; gateRevision: number; payloadHash: string; closedAt: string };

export type SupervisorClient = {
  closeGate(runId: string, payloadHash: string): GateClosure;
  observe(runId: string): Promise<PhysicalObservation>;
  stop(runId: string): Promise<void>;
};

const identityKeys = ["state", "hostId", "bootId", "supervisorIncarnation", "workerId", "containerId", "processStartIdentity"] as const;
const observationKeys = ["identity", "outcome", "treeExited", "channelsClosed", "ownedJobsReconciled", "ownedActionIds", "unresolvedActionIds", "inventoryDigest"] as const;

function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}
function nonEmptyString(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name} 必须是非空字符串`);
}

function digestOrNull(value: unknown, name: string): asserts value is string | null {
  if (value === null) return;
  nonEmptyString(value, name);
  if (!/^sha256:[0-9a-f]{64}$/.test(value)) throw new Error(`${name} 必须是 sha256 摘要`);
}

export function assertRuntimeIdentity(value: unknown): asserts value is RuntimeIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("identity 必须是对象");
  if (!hasOnlyKeys(value, identityKeys)) throw new Error("identity 含未知字段");
  const candidate = value as Record<string, unknown>;
  if (candidate.state === "unbound") {
    if (Object.keys(candidate).length !== 1) throw new Error("unbound identity 只能包含 state");
    return;
  }
  if (candidate.state !== "bound") throw new Error("identity state 无效");
  for (const name of ["hostId", "bootId", "supervisorIncarnation", "workerId", "containerId"]) nonEmptyString(candidate[name], name);
  if (candidate.processStartIdentity !== null) nonEmptyString(candidate.processStartIdentity, "processStartIdentity");
  if (!("processStartIdentity" in candidate)) throw new Error("bound identity 缺少 processStartIdentity");
}

export function sameRuntimeIdentity(a: RuntimeIdentity, b: RuntimeIdentity): boolean {
  if (a.state !== "bound" || b.state !== "bound") return false;
  return a.hostId === b.hostId
    && a.bootId === b.bootId
    && a.supervisorIncarnation === b.supervisorIncarnation
    && a.workerId === b.workerId
    && a.containerId === b.containerId
    && a.processStartIdentity === b.processStartIdentity;
}

export function assertPhysicalObservation(value: unknown): asserts value is PhysicalObservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("物理观察必须是对象");
  if (!hasOnlyKeys(value, observationKeys)) throw new Error("物理观察含未知字段");
  const candidate = value as Record<string, unknown>;
  assertRuntimeIdentity(candidate.identity);
  if (!["running", "exited", "never_started", "absent", "unknown"].includes(String(candidate.outcome))) throw new Error("物理观察 outcome 无效");
  for (const name of ["treeExited", "channelsClosed", "ownedJobsReconciled"]) if (typeof candidate[name] !== "boolean") throw new Error(`${name} 必须是布尔值`);
  for (const name of ["ownedActionIds", "unresolvedActionIds"]) {
    if (!Array.isArray(candidate[name]) || candidate[name].some((item) => typeof item !== "string" || item.length === 0)) throw new Error(`${name} 必须是字符串数组`);
  }
  digestOrNull(candidate.inventoryDigest, "inventoryDigest");
  const identity = candidate.identity as RuntimeIdentity;
  const outcome = candidate.outcome as PhysicalObservation["outcome"];
  if (outcome === "running") {
    if (identity.state !== "bound" || identity.processStartIdentity === null || candidate.treeExited !== false) throw new Error("running 观察必须是已启动且执行树未退出");
  }
  if (outcome === "exited") {
    if (identity.state !== "bound" || identity.processStartIdentity === null || candidate.treeExited !== true) throw new Error("exited 观察必须保留真实启动身份且执行树已退出");
  }
  if (outcome === "never_started") {
    if (identity.state !== "bound" || identity.processStartIdentity !== null) throw new Error("never_started 只能对应未启动的绑定身份");
  }
  if (outcome === "absent") {
    if (candidate.inventoryDigest === null) throw new Error("absent 必须提供 inventoryDigest");
    if (identity.state !== "unbound" || candidate.treeExited !== true || candidate.channelsClosed !== true || candidate.ownedJobsReconciled !== true) throw new Error("absent 必须是未绑定身份的完整盘点");
  }
}
