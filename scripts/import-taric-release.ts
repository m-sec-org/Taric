import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readBuildManifest } from "../src/service/taric/compatibility.js";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { $ } from "bun";

const root = resolve(import.meta.dir, "..");
const verifyRuntime = process.argv.includes("--verify-runtime");
const manifestArg = process.argv.find((arg) => !arg.startsWith("--") && arg !== process.argv[0] && arg !== process.argv[1]);
const manifestPath = resolve(manifestArg ?? join(root, "vendor", "taric", "build-manifest.json"));
const manifest = await readBuildManifest(manifestPath);
for (const [name, artifact] of Object.entries(manifest.packages)) {
  const bytes = await readFile(join(resolve(manifestPath, ".."), artifact.filename));
  const sha512 = createHash("sha512").update(bytes).digest("hex");
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (sha512 !== artifact.sha512 || integrity !== artifact.integrity || bytes.byteLength !== artifact.bytes) throw new Error(`批准包校验失败: ${name}`);
}
console.log(`批准包导入校验通过: ${Object.keys(manifest.packages).length} 个包`);
if (verifyRuntime) {
  const consumerRoot = join(root, "vendor", "taric", "consumer");
  await mkdir(consumerRoot, { recursive: true });
  const packageJson = { name: "ez-buddy-approved-consumer", private: true, type: "module", dependencies: { "@taric/schemas": "file:../taric-schemas-1.1.0-approved-p0-06.tgz", "@taric/core": "file:../taric-core-1.1.0-approved-p0-06.tgz", "@taric/driver-bun-sqlite": "file:../taric-driver-bun-sqlite-1.1.0-approved-p0-06.tgz" }, overrides: { "@taric/schemas": "file:../taric-schemas-1.1.0-approved-p0-06.tgz", "@taric/core": "file:../taric-core-1.1.0-approved-p0-06.tgz" } };
  await writeFile(join(consumerRoot, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
  await $`bun install --frozen-lockfile`.cwd(consumerRoot);
  try {
    await $`bun probe.mjs`.cwd(consumerRoot).env({ EZ_BUDDY_TARIC_RUNTIME_ROOT: consumerRoot, EZ_BUDDY_TARIC_MANIFEST: manifestPath });
    console.log("隔离 consumer 运行包校验通过");
  } finally {
    await rm(join(consumerRoot, "node_modules"), { recursive: true, force: true });
    await rm(join(consumerRoot, "probe-data"), { recursive: true, force: true });
  }
}
