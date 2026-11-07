import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { JsonValue } from "../../types/json.js";
import type { BuildManifest, ReleaseMetadata } from "./manifest-types.js";
export type { BuildManifest } from "./manifest-types.js";

function canonical(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`).join(",")}}`;
}
function sha256(value: string | Uint8Array): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
function packageSha512(value: Uint8Array): string { return `sha512-${createHash("sha512").update(value).digest("base64")}`; }
export function calculateApprovedBuildDigest(manifest: BuildManifest): string {
  const { approvedBuildDigest: _ignored, build, ...rest } = manifest;
  return sha256(canonical({ ...rest, build: { toolchain: build.toolchain }, packages: rest.packages } as unknown as JsonValue));
}

export function verifyCompatibility(expected: BuildManifest, observed: BuildManifest): void {
  const fields: (keyof BuildManifest)[] = ["manifestVersion", "upstreamCommit", "patchCommit", "extensionContractVersion", "registryDigest", "coreSchemaDigest", "apiContractVersion", "adapterContractVersion", "adapterRuntimeVersion", "schemaVersion", "storageContractVersion", "sqlSchemaVersion", "approvalVersion", "approvedBuildDigest"];
  for (const field of fields) if (expected[field] !== observed[field]) throw new Error(`构建兼容性不匹配: ${String(field)}`);
  if (canonical(expected.conformance as unknown as JsonValue) !== canonical(observed.conformance as unknown as JsonValue)) throw new Error("构建兼容性不匹配: conformance");
  if (canonical(expected.build as unknown as JsonValue) !== canonical(observed.build as unknown as JsonValue)) throw new Error("构建兼容性不匹配: build");
  const expectedPackages = expected.packages ?? {};
  const observedPackages = observed.packages ?? {};
  if (Object.keys(expectedPackages).sort().join("\0") !== Object.keys(observedPackages).sort().join("\0")) throw new Error("构建兼容性不匹配: package 闭包");
  for (const name of Object.keys(expectedPackages).sort()) {
    const left = expectedPackages[name];
    const right = observedPackages[name];
    if (!right || left.sha512 !== right.sha512 || left.integrity !== right.integrity || left.filename !== right.filename || left.bytes !== right.bytes) throw new Error(`构建兼容性不匹配: package.${name}`);
  }
}

export async function readBuildManifest(path: string): Promise<BuildManifest> {
  return JSON.parse(await readFile(resolve(path), "utf8")) as BuildManifest;
}

async function loadRuntime(runtimeRoot?: string): Promise<{ schemas: typeof import("@taric/schemas"); core: typeof import("@taric/core") }> {
  if (!runtimeRoot) return { schemas: await import("@taric/schemas"), core: await import("@taric/core") };
  const schemas = await import(pathToFileURL(join(resolve(runtimeRoot), "node_modules/@taric/schemas/dist/src/index.js")).href) as typeof import("@taric/schemas");
  const core = await import(pathToFileURL(join(resolve(runtimeRoot), "node_modules/@taric/core/dist/index.js")).href) as typeof import("@taric/core");
  return { schemas, core };
}

export async function observeCompatibility(expected: BuildManifest, manifestPath: string, runtimeRoot?: string): Promise<BuildManifest> {
  const packageRoot = join(resolve(manifestPath, ".."));
  const metadata = JSON.parse(await readFile(join(packageRoot, "release-metadata.json"), "utf8")) as ReleaseMetadata;
  const runtime = await loadRuntime(runtimeRoot);
  const { schemas, core } = runtime;
  const packages: BuildManifest["packages"] = {};
  for (const [name, artifact] of Object.entries(metadata.packages)) {
    const bytes = await readFile(join(packageRoot, artifact.filename));
    const sha512 = createHash("sha512").update(bytes).digest("hex");
    packages[name] = { ...artifact, sha512, integrity: packageSha512(bytes), bytes: bytes.byteLength };
  }
  const observed: BuildManifest = {
    manifestVersion: "taric-approved-build/1",
    upstreamCommit: metadata.upstreamCommit,
    patchCommit: metadata.patchCommit,
    extensionContractVersion: metadata.extensionContractVersion,
    registryDigest: sha256(canonical(schemas.operationContracts as unknown as JsonValue)),
    coreSchemaDigest: sha256(canonical(schemas.coreSchema as unknown as JsonValue)),
    apiContractVersion: schemas.API_CONTRACT_VERSION,
    adapterContractVersion: schemas.ADAPTER_CONTRACT_VERSION,
    schemaVersion: schemas.SCHEMA_VERSION,
    storageContractVersion: core.AUTHORITY_STORAGE_CONTRACT_VERSION,
    sqlSchemaVersion: core.AUTHORITY_SQL_SCHEMA_VERSION,
    adapterRuntimeVersion: core.ADAPTER_CONTRACT_VERSION,
    approvalVersion: metadata.approvalVersion,
    packages,
    conformance: metadata.conformance,
    build: metadata.build,
    approvedBuildDigest: "",
  };
  observed.approvedBuildDigest = calculateApprovedBuildDigest(observed);
  return observed;
}
