export type EbIsolationProfile = "inherit_readonly" | "isolated_ephemeral" | "clean_verify";

export type EbSandboxKind = "macos_seatbelt" | "linux_bwrap";

export type EbInheritReadonlyStopFields = {
  isolationProfile: "inherit_readonly";
  pid: number;
  processGroupExited: boolean;
  ipcClosed: boolean;
  sandboxKind?: EbSandboxKind;
  sandboxProfileDigest?: string;
};

export type EbNonInheritIsolationFields = {
  isolationProfile?: "isolated_ephemeral" | "clean_verify";
};
