/** 已提交脱敏摘要登记（宿主）：把 EvidenceContentStore 中的脱敏摘要内容哈希登记为可分支的 redactedSummaryRef。 */
export type EbEvidenceRefKind = "context_summary";

export type EbEvidenceRefRegisterRequest = { engagementId: string; requestId: string; sessionId: string; contentHash: string; artifactRef: string; kind: EbEvidenceRefKind };
export type EbEvidenceRefRegisterResult = EbEvidenceRefRegisterRequest & { duplicate: boolean };
