export type BootstrapPrincipal = { role: "operator"; id: string };
export type EngagementRecord = {
  engagementId: string; name: string; clientProjectId: string;
  status: "draft" | "ready" | "running" | "paused" | "sealing" | "published" | "closed" | "archived";
  active: boolean; testWindow: { startsAt: string; endsAt: string };
  currentScopeRevision: string | null; currentPlanRevision: string | null;
  authorizationMaterialRefs: string[]; roeRefs: string[];
  authorizationStatus: "unknown" | "recorded" | "confirmed" | "expired";
  revision: number;
};
export type CreateEngagementInput = Pick<EngagementRecord, "name" | "clientProjectId" | "testWindow" | "authorizationMaterialRefs" | "roeRefs"> & { requestId: string; expectedRevision: number };
export type EngagementMetadata = Omit<EngagementRecord, "engagementId" | "name" | "active">;
export type EngagementSlot = { activeEngagementId: string | null; slotRevision: number };
