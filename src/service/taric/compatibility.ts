import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ADAPTER_CONTRACT_VERSION, API_CONTRACT_VERSION, EZ_BUDDY_LIFECYCLE_VERSION, SCHEMA_VERSION, coreSchema, operationContracts } from "@taric/schemas";
import { AUTHORITY_SQL_SCHEMA_VERSION, AUTHORITY_STORAGE_CONTRACT_VERSION } from "@taric/core";
import { ADAPTER_CONTRACT_VERSION as CORE_ADAPTER_CONTRACT_VERSION } from "@taric/core";
import type { JsonValue } from "../../types/json.js";
import type { BuildManifest } from "./manifest-types.js";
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
  const fields: (keyof BuildManifest)[] = ["upstreamCommit", "patchCommit", "extensionContractVersion", "registryDigest", "coreSchemaDigest", "apiContractVersion", "adapterContractVersion", "adapterRuntimeVersion", "schemaVersion", "storageContractVersion", "sqlSchemaVersion", "approvedBuildDigest"];
  for (const field of fields) if (expected[field] !== observed[field]) throw new Error(`构建兼容性不匹配: ${String(field)}`);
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

export async function observeCompatibility(expected: BuildManifest, manifestPath: string): Promise<BuildManifest> {
  const packageRoot = join(resolve(manifestPath, ".."));
  const packages: BuildManifest["packages"] = {};
  for (const [name, artifact] of Object.entries(expected.packages ?? {})) {
    const bytes = await readFile(join(packageRoot, artifact.filename));
    const sha512 = createHash("sha512").update(bytes).digest("hex");
    packages[name] = { ...artifact, sha512, integrity: packageSha512(bytes), bytes: bytes.byteLength };
  }
  const observed: BuildManifest = {
    ...expected,
    registryDigest: sha256(canonical(operationContracts as unknown as JsonValue)),
    coreSchemaDigest: sha256(canonical(coreSchema as unknown as JsonValue)),
    apiContractVersion: API_CONTRACT_VERSION,
    adapterContractVersion: ADAPTER_CONTRACT_VERSION,
    schemaVersion: SCHEMA_VERSION,
    extensionContractVersion: EZ_BUDDY_LIFECYCLE_VERSION,
    storageContractVersion: AUTHORITY_STORAGE_CONTRACT_VERSION,
    sqlSchemaVersion: AUTHORITY_SQL_SCHEMA_VERSION,
    adapterRuntimeVersion: CORE_ADAPTER_CONTRACT_VERSION,
    packages,
  };
  observed.approvedBuildDigest = calculateApprovedBuildDigest(observed);
  return observed;
}
