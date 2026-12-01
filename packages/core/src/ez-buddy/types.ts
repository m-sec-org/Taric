export type { EbPrincipal, EbFence, EbJobExecution, EbAuthorityActivateRequest, EbAuthorityReadyRequest, EbAuthorityResult, EbReconciliationReceipt, JsonValue, JsonObject } from "@taric/schemas";

/** 密钥只由可信部署配置注入，不能序列化到权威记录。 */
export type EzBuddyConfiguration = {
  approvedBuildDigests: readonly string[];
  approvalVersion: string;
  reconciliationKey: Uint8Array;
  legacyAuditCursorKeyRoot?: string;
  approvedProviders?: readonly {
    approvalRef: string;
    modelDigest: string;
    endpointDigest: string;
    rateVersion: string;
    currency: string;
    contextLimit: number;
    maxOutputTokens: number;
    thinking: "required" | "optional";
    rates: { inputMicrosPerMillion: number; outputMicrosPerMillion: number; cacheReadMicrosPerMillion: number; cacheWriteMicrosPerMillion: number };
  }[];
  approvedQaReviewerIds?: readonly string[];
};
export type EbControlRow = {
  engagement_id: string;
  revision: number;
  launch_gate: "open" | "closed";
  execution_generation: number;
  manager_epoch: number;
  supervisor_incarnation: string;
  recovery_incarnation: string;
  owner_host: string;
  approved_build_digest: string;
  approval_version: string;
  reconciliation_receipt: string | null;
};
