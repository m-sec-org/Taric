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
export type CreateEngagementInput = Pick<EngagementRecord, "name" | "clientProjectId" | "testWindow" | "authorizationMaterialRefs" | "roeRefs"> & { requestId: string; expectedRevision: number; tenantId?: string };
export type EngagementMetadata = Omit<EngagementRecord, "engagementId" | "name" | "active">;
export type EngagementSlot = { activeEngagementId: string | null; slotRevision: number };
export type EngagementListResult = { engagements: EngagementRecord[] };
export type AssetInput = { assetId?: string; kind: "url" | "domain" | "ip" | "host" | "service"; canonicalTarget: string; tags: string[] };
export type Asset = Required<AssetInput> & { scopeRevision: string | null; coverageManifestRef: string | null; coverageStatus: "pending" | "in_progress" | "tested" | "blocked"; lastAssignmentId: string | null };
export type TestItem = { testItemId: string; actionCategory: string; applicableAssetIds: string[]; acceptanceCriteria: string[]; requiredEvidenceKinds: string[]; riskTags: string[] };
export type TransportPolicy = { methods: string[]; dns: { require_pinned_addresses: boolean; reject_private_addresses: boolean; max_addresses: number }; redirects: { max_hops: number; same_scope_only: boolean } };
export type ScopeExecutionPolicy = "strict" | "range_relaxed";
export type ScopeCommandPolicy = { allowlist?: string[]; denylist?: string[]; interceptList?: string[]; approvalTimeoutMs?: number };
export type EbScopeRevision = { scopeRevision: string; assetIds: string[]; excludedTargets: string[]; allowedActionCategories: string[]; forbiddenActions: string[]; allowedProtocols: ("http" | "https" | "tcp" | "udp")[]; allowedPorts: number[]; validFrom: string; validUntil: string | null; credentialUseRule: { mode: "none" | "named_refs_only"; allowedRefs: string[] }; sourceRefs: string[]; transportPolicy: TransportPolicy; executionPolicy?: ScopeExecutionPolicy; commandPolicy?: ScopeCommandPolicy; digest: string };
export type ProviderApproval = { approvalRef: string; modelDigest: string; endpointDigest: string; rateVersion: string; currency: string; contextLimit: number; maxOutputTokens: number; thinking: "required" | "optional" };
/** B3-6 异构档位：按角色键控的批准模型（每档真实不同 modelDigest/费率）；缺省仍回落 providerApproval。 */
export type ProviderApprovalRole = "planner" | "solver" | "reviewer" | "retester" | "observer";
export type ProviderApprovals = Partial<Record<ProviderApprovalRole, ProviderApproval>>;
export type ProviderRatesByRole = Partial<Record<ProviderApprovalRole, ProviderRates>>;
export type ProviderRates = { inputMicrosPerMillion: number; outputMicrosPerMillion: number; cacheReadMicrosPerMillion: number; cacheWriteMicrosPerMillion: number };
/** §7.2 / F-30 异构模型档位目录：按 profileId 键控的批准模型（切档只允许在检查点 continue_assignment 边界发生）。 */
export type ModelProfile = { profileId: string; provider: string; modelId: string; modelDigest: string; rateVersion: string; maxInputTokens: number; maxOutputTokens: number; allowedRoles: ProviderApprovalRole[] };
export type ModelProfiles = ModelProfile[];
/** 档位键控批准：服务端在 commitPlan 以部署批准清单逐字段校验，费率只取自已批准清单。 */
export type ProviderApprovalsByProfile = Record<string, ProviderApproval>;
export type ProviderRatesByProfile = Record<string, ProviderRates>;
export type PerAssignmentSoftCap = { tokens?: number; bytes?: number; costMicros?: number; mode?: "clamp" | "reject" };
export type LeadRetestPolicy = { allowPositiveLeadRetest?: boolean };
export type TestPlanRevision = { planRevision: string; scopeRevision: string; testItemIds: string[]; priorities: { testItemId: string; priority: number }[]; plannerPolicy: { promptDigest: string; modelRef: string }; providerApproval: ProviderApproval; providerApprovals?: ProviderApprovals; providerRates: ProviderRates; providerRatesByRole?: ProviderRatesByRole; modelProfiles?: ModelProfiles; providerApprovalsByProfile?: ProviderApprovalsByProfile; providerRatesByProfile?: ProviderRatesByProfile; concurrencyLimit: number; budgets: { deadlineAt: string; tokenLimit: number; bytesLimit: number; costLimitMicros: number; currency: string; perAssignmentSoftCap?: PerAssignmentSoftCap }; autoDispatch: boolean; pausePolicy: { onBudgetExhausted: "pause"; onScopeExpiry: "pause" }; leadRetestPolicy?: LeadRetestPolicy; assetVersions: Record<string, number>; testItemVersions: Record<string, number> };
export type CommitScopeInput = { engagementId: string; requestId: string; expectedRevision: number; revision: Omit<EbScopeRevision, "scopeRevision" | "digest">; artifactRef: string; artifactVersion: number };
export type CommitTestPlanInput = { engagementId: string; requestId: string; expectedRevision: number; revision: Omit<TestPlanRevision, "planRevision" | "scopeRevision" | "assetVersions" | "testItemVersions" | "providerRates" | "providerRatesByRole" | "providerRatesByProfile"> };
export type ScopePolicyProjection = { scopeRevision: string; validFrom: string; validUntil: string; allowedHosts: string[]; excludedTargets: string[]; allowedAssetIds: string[]; allowedProtocols: EbScopeRevision["allowedProtocols"]; allowedPorts: number[]; allowedActions: string[]; forbiddenActions: string[]; credentialUseRule: EbScopeRevision["credentialUseRule"]; sourceRefs: string[]; transportPolicy: TransportPolicy; executionPolicy?: ScopeExecutionPolicy; commandPolicy?: ScopeCommandPolicy; policyDigest: string };
export type CoverageCellBinding = { cellId: string; assetId: string; testItemId: string; coverageManifestRef: string; scopeRevision: string; status: "pending" | "in_progress" | "tested" | "blocked" | "not_applicable"; nativeStatus: string; gaps: string[] };
export type ProjectCoverageInput = { engagementId: string; requestId: string; expectedRevision: number; scopeRevision: string; planRevision: string };
export type ArchiveReceipt = { receiptId: string; supervisorIncarnation: string; observedAt: string; physicalInventoryDigest: string; spoolInventoryDigest: string; physicalComplete: boolean; spoolComplete: boolean; unresolvedIds: string[]; pendingDeliveryIds: string[]; signature: string };
export type ArchiveEngagementInput = { engagementId: string; requestId: string; expectedRevision: number; managerEpoch: number; reason: string; archiveReceipt: ArchiveReceipt };

export type ArchiveBusinessInput = Omit<ArchiveEngagementInput, "archiveReceipt">;

export type EngagementPauseRequest = {
  version: "eb.engagement.pause/1";
  engagementId: string; requestId: string;
  expectedRevision: number; expectedControlRevision: number;
  managerEpoch: number; recoveryIncarnation: string; ownerHost: string; reason: string;
};
export type EngagementResumeBusinessRequest = Omit<EngagementPauseRequest, "version"> & {
  version: "eb.engagement.resume/1"; processingAuthorizationRef: string; policyDigest: string;
};
export type EngagementResumeRequest = EngagementResumeBusinessRequest & {
  reconciliationReceipt: import("../types.js").EbReconciliationReceipt;
};
export type EngagementControlReceipt = {
  version: "eb.engagement.pause/1" | "eb.engagement.resume/1";
  engagementId: string; requestId: string; status: "paused" | "running";
  revision: number; controlRevision: number; managerEpoch: number;
  recoveryIncarnation: string; executionGeneration: number; ownerHost: string;
};
