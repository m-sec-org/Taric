export type PackageArtifact = { filename: string; sha512: string; integrity: string; bytes: number };
export type BuildManifest = {
  manifestVersion: string;
  upstreamCommit: string;
  patchCommit: string;
  extensionContractVersion: string;
  registryDigest: string;
  coreSchemaDigest: string;
  apiContractVersion: string;
  adapterContractVersion: string;
  adapterRuntimeVersion?: string;
  schemaVersion: string;
  storageContractVersion: string;
  sqlSchemaVersion: string;
  approvedBuildDigest: string;
  approvalVersion: string;
  packages: Record<string, PackageArtifact>;
  conformance: { commands: string[]; refs: string[] };
  build: { toolchain: string; generatedAt: string };
};
export type ReleaseMetadata = {
  upstreamCommit: string;
  patchCommit: string;
  extensionContractVersion: string;
  approvalVersion: string;
  packages: Record<string, { filename: string }>;
  conformance: { commands: string[]; refs: string[] };
  build: { toolchain: string; generatedAt: string };
};
