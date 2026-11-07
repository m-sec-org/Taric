import { assertPhysicalObservation, type PhysicalObservation, type RuntimeIdentity } from "../types/runtime.js";

export type DockerState = {
  Status?: string;
  Running?: boolean;
  Paused?: boolean;
  Restarting?: boolean;
  Dead?: boolean;
  ExitCode?: number;
  Error?: string;
  StartedAt?: string;
  FinishedAt?: string;
};

export type DockerContainerInfo = {
  Id: string;
  Created: string;
  Config?: { Labels?: Record<string, string> | null };
  State?: DockerState | null;
};

export type ReconcileResult = {
  treeExited: boolean;
  channelsClosed: boolean;
  ownedJobsReconciled: boolean;
  ownedActionIds: string[];
  unresolvedActionIds: string[];
};

export type ReconcileContext = {
  expectedLabels: Record<string, string>;
  reconcile: (identity: RuntimeIdentity, info: DockerContainerInfo) => Promise<ReconcileResult>;
};

function unknown(identity: RuntimeIdentity): PhysicalObservation {
  return { identity, outcome: "unknown", treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: null };
}

function labelsMatch(info: DockerContainerInfo, expected: Record<string, string>): boolean {
  const labels = info.Config?.Labels;
  if (!labels) return false;
  return Object.entries(expected).every(([key, value]) => labels[key] === value);
}

export async function reconcileDockerObservation(identity: RuntimeIdentity, info: DockerContainerInfo, context: ReconcileContext): Promise<PhysicalObservation> {
  if (identity.state !== "bound" || info.Id !== identity.containerId || !info.Created || !Number.isFinite(Date.parse(info.Created)) || !labelsMatch(info, context.expectedLabels)) return unknown(identity);
  const state = info.State;
  if (!state || typeof state.Status !== "string") return unknown(identity);
  if (["created", "configured"].includes(state.Status) && !state.Running) {
    const observation: PhysicalObservation = { identity, outcome: "never_started", treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: null };
    assertPhysicalObservation(observation);
    return observation;
  }
  if (state.Running === true || state.Status === "running") {
    if (!state.StartedAt || !Number.isFinite(Date.parse(state.StartedAt))) return unknown(identity);
    const processStartIdentity = `${info.Id}:${state.StartedAt}`;
    const runningIdentity = identity.processStartIdentity === null ? { ...identity, processStartIdentity } : identity.processStartIdentity === processStartIdentity ? identity : undefined;
    if (!runningIdentity) return unknown(identity);
    const observation: PhysicalObservation = { identity: runningIdentity, outcome: "running", treeExited: false, channelsClosed: false, ownedJobsReconciled: false, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: null };
    assertPhysicalObservation(observation);
    return observation;
  }
  if (["exited", "dead"].includes(state.Status) || state.Running === false) {
    if (!state.StartedAt || !Number.isFinite(Date.parse(state.StartedAt))) return unknown(identity);
    const processStartIdentity = `${info.Id}:${state.StartedAt}`;
    if (identity.processStartIdentity !== processStartIdentity) return unknown(identity);
    const proof = await context.reconcile(identity, info);
    const observation: PhysicalObservation = { identity, outcome: proof.treeExited && proof.channelsClosed && proof.ownedJobsReconciled ? "exited" : "unknown", ...proof, inventoryDigest: null };
    assertPhysicalObservation(observation);
    return observation;
  }
  return unknown(identity);
}

