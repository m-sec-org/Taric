export type EbRetesterJobKind = "retester";
export type EbCleanVerifyIsolationProfile = "clean_verify";

export type EbRetesterCleanVerifyPolicy = {
  isolationProfile: EbCleanVerifyIsolationProfile;
  inheritCookies: false;
  inheritSession: false;
  inheritFilesystem: false;
};

export type EbRetesterJobInput = {
  version: "eb.retester.job-input/1";
  tenantId: string;
  engagementId: string;
  candidateId: string;
  assetId: string;
  claimType: string;
  minimumEvidenceRefs: string[];
  scopeRevision: string;
  isolation: EbRetesterCleanVerifyPolicy;
};
