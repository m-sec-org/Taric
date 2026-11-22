import type { EbFence, JsonObject } from "../types.js";
import type { Asset, ScopePolicyProjection } from "./engagement.js";

export type EbScopePermitInput = {
  engagementId: string; scopeRevision: string; assetId: string; actionKind: string;
  target: string; port: number; credentialRef: string | null; sourceRefs: string[];
  fence: EbFence; processingAuthorizationRef: string; method: string; requestDigest: string;
};
export type EbScopeAdmission = { policyDigest: string; scopeRevision: string; permitId: string; expiresAt: string; requestDigest: string; fence: EbFence };
export type EbCredentialMetadata = { engagementId: string; contentRef: string; sessionId: string; contentHash: string; byteLength: number; payloadKind: string; mediaType: string; storageMode: string; category: string; ownerHost: string | null; sessionMode: string; workRunId: string | null; attemptId: string | null; generation: number | null };
export type EbScopeValidation = { policyDigest: string; scopeRevision: string; requestDigest: string; fence: EbFence; expiresAt: string; jobId: string; asset: Asset; projection: ScopePolicyProjection; sourceHashes: Record<string, string>; credential: EbCredentialMetadata | null };
export type EbToolEffectPermit = {
  effectId: string; requestId: string; requestDigest: string; runId: string; fence: EbFence; scopeRevision: string;
  scopeInput: EbScopePermitInput; admission: EbScopeAdmission;
  reservation: { tokens: number; bytes: number; costMicros: number; deadlineAt: string };
};
export type EbToolEffectReceipt = { effectId: string; requestId: string; requestDigest: string; usage: { byteSource: "transport"; requestBytes: number; responseBytes: number }; result: JsonObject };
export type EbActionEntry =
  | { state: "permit"; permit: EbToolEffectPermit }
  | { state: "rejected"; permit: EbToolEffectPermit }
  | { state: "unknown"; permit: EbToolEffectPermit; error: string }
  | { state: "result"; receipt: EbToolEffectReceipt };
export type EbActionBeginRequest = { engagementId: string; permit: EbToolEffectPermit };
export type EbActionIdentity = { engagementId: string; requestId: string; requestDigest: string; effectId: string };
export type EbActionResultRequest = EbActionIdentity & { resultRef: string; resultDigest: string };
export type EbActionUnknownRequest = EbActionIdentity & { reason: string };
export type EbActionQueryRequest = { engagementId: string; requestId: string };
export type EbActionWriteResult = { actionId: string; jobId: string; fence: EbFence; created: boolean; entry: EbActionEntry };
export type EbActionQueryResult = { found: false } | { found: true; actionId: string; jobId: string; fence: EbFence; entry: EbActionEntry };
