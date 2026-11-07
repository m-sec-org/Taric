export type PrincipalRole = "operator" | "host" | "model" | "reviewer" | "writer";
export type Principal = { role: PrincipalRole; id: string; engagementId: string };
export type Fence = { workItemId: string; runId: string; attemptId: string; generation: number; owner: string; managerEpoch: number };
