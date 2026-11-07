import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readBuildManifest } from "../src/service/taric/compatibility.js";

const root = resolve(import.meta.dir, "..");
const manifestPath = resolve(process.argv[2] ?? join(root, "vendor", "taric", "build-manifest.json"));
const manifest = await readBuildManifest(manifestPath);
for (const [name, artifact] of Object.entries(manifest.packages)) {
  const bytes = await readFile(join(resolve(manifestPath, ".."), artifact.filename));
  const sha512 = createHash("sha512").update(bytes).digest("hex");
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (sha512 !== artifact.sha512 || integrity !== artifact.integrity || bytes.byteLength !== artifact.bytes) throw new Error(`批准包校验失败: ${name}`);
}
console.log(`批准包导入校验通过: ${Object.keys(manifest.packages).length} 个包`);
