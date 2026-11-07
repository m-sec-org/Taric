import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { $ } from "bun";
import { ADAPTER_CONTRACT_VERSION, API_CONTRACT_VERSION, EZ_BUDDY_LIFECYCLE_VERSION, SCHEMA_VERSION, coreSchema, operationContracts } from "@taric/schemas";
import { ADAPTER_CONTRACT_VERSION as CORE_ADAPTER_CONTRACT_VERSION, AUTHORITY_SQL_SCHEMA_VERSION, AUTHORITY_STORAGE_CONTRACT_VERSION } from "@taric/core";
import type { BuildManifest } from "../src/service/taric/manifest-types.js";
import { calculateApprovedBuildDigest } from "../src/service/taric/compatibility.js";

const root = resolve(import.meta.dir, "..");
const destination = join(root, "vendor", "taric");
const packageRoots = [
  ["@taric/schemas", join(root, "packages", "schemas"), "taric-schemas-1.1.0-approved-p0-06.tgz"],
  ["@taric/core", join(root, "packages", "core"), "taric-core-1.1.0-approved-p0-06.tgz"],
  ["@taric/driver-bun-sqlite", join(root, "packages", "driver-bun-sqlite"), "taric-driver-bun-sqlite-1.1.0-approved-p0-06.tgz"],
] as const;
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}
function sha256(value: string | Uint8Array): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }
async function command(command: string, ...args: string[]): Promise<string> {
  const result = await Bun.spawn([command, ...args], { cwd: root, stdout: "pipe", stderr: "pipe" }).exited;
  if (result !== 0) throw new Error(`${command} ${args.join(" ")} 退出码 ${result}`);
  return "";
}
await mkdir(destination, { recursive: true });
await $`npm run build`;
const packages: BuildManifest["packages"] = {};
for (const [name, packageRoot, filename] of packageRoots) {
  const packed = join(destination, filename);
  await rm(packed, { force: true });
  const output = await $`npm pack ${packageRoot} --pack-destination ${destination} --json`.text();
  const info = JSON.parse(output.trim())[0] as { filename: string };
  await rename(join(destination, info.filename), packed);
  const bytes = await readFile(packed);
  const hash = createHash("sha512");
  hash.update(bytes);
  packages[name] = { filename, sha512: hash.digest("hex"), integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`, bytes: bytes.byteLength };
}
const upstreamCommit = "19fb4ac69dcf4deeee41de9fa45b4f87f2f8e66";
const patchCommit = (await $`git rev-parse HEAD`.text()).trim();
const manifestBase = {
  manifestVersion: "taric-approved-build/1",
  upstreamCommit,
  patchCommit,
  extensionContractVersion: EZ_BUDDY_LIFECYCLE_VERSION,
  registryDigest: sha256(canonical(operationContracts)),
  coreSchemaDigest: sha256(canonical(coreSchema)),
  apiContractVersion: API_CONTRACT_VERSION,
  adapterContractVersion: ADAPTER_CONTRACT_VERSION,
  adapterRuntimeVersion: CORE_ADAPTER_CONTRACT_VERSION,
  schemaVersion: SCHEMA_VERSION,
  storageContractVersion: AUTHORITY_STORAGE_CONTRACT_VERSION,
  sqlSchemaVersion: AUTHORITY_SQL_SCHEMA_VERSION,
  approvalVersion: "ez-buddy-p0-06/1",
  packages,
  conformance: { commands: ["npm run build", "npm run typecheck", "npm run verify:matrix", "bun test packages/driver-bun-sqlite/test"], refs: ["packages/core/test/ez-buddy", "packages/driver-bun-sqlite/test/embedding-smoke.test.ts"] },
  build: { toolchain: `bun ${Bun.version}; npm ${await $`npm --version`.text()}`.trim(), generatedAt: new Date().toISOString() },
};
const manifest: BuildManifest = { ...manifestBase, approvedBuildDigest: "" };
manifest.approvedBuildDigest = calculateApprovedBuildDigest(manifest);
await writeFile(join(destination, "release-metadata.json"), `${JSON.stringify({ upstreamCommit, patchCommit, extensionContractVersion: manifest.extensionContractVersion, approvalVersion: manifest.approvalVersion, packages: Object.fromEntries(Object.entries(packages).map(([name, artifact]) => [name, { filename: artifact.filename }])), conformance: manifest.conformance, build: manifest.build }, null, 2)}\n`);
await writeFile(join(destination, "build-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`已生成批准 Taric 构建: ${Object.values(packages).map((item) => item.filename).join(", ")}`);
