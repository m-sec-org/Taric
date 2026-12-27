export type EbIsolationProfile = "inherit_readonly" | "isolated_ephemeral" | "clean_verify";

export type EbInheritReadonlyStopFields = {
  isolationProfile: "inherit_readonly";
  pid: number;
  processGroupExited: boolean;
  ipcClosed: boolean;
};

export type EbNonInheritIsolationFields = {
  isolationProfile?: "isolated_ephemeral" | "clean_verify";
};
