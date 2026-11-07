import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { openAuthority } from "../../../src/service/taric/authority.ts";

const runtimeRoot = resolve(process.env.EZ_BUDDY_TARIC_RUNTIME_ROOT);
const manifestPath = resolve(process.env.EZ_BUDDY_TARIC_MANIFEST);
const resolved = [import.meta.resolve("@taric/schemas"), import.meta.resolve("@taric/core"), import.meta.resolve("@taric/driver-bun-sqlite")];
if (resolved.some((value) => !value.includes(`${runtimeRoot}/node_modules/`))) throw new Error(`隔离 consumer 解析到了非批准路径: ${resolved.join(",")}`);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
for (const artifact of Object.values(manifest.packages)) {
  const bytes = await readFile(resolve(manifestPath, "..", artifact.filename));
  if (createHash("sha512").update(bytes).digest("hex") !== artifact.sha512) throw new Error(`隔离 consumer 包摘要不符: ${artifact.filename}`);
}
const root = resolve(runtimeRoot, "probe-data");
await mkdir(root, { recursive: true });
const authority = await openAuthority({ databasePath: resolve(root, "authority.sqlite"), contentRoot: resolve(root, "content"), cursorKeyPath: resolve(root, "content/.taric-context-cursor-key.v1"), approvedManifestPath: manifestPath, reconciliationKey: new Uint8Array(32).fill(7), identities: [{ role: "operator", id: "隔离操作员", capabilities: ["read", "propose", "admit", "writer", "audit", "operator", "content"] }, { role: "host", id: "隔离主机", capabilities: ["read", "propose", "work", "content"] }, { role: "reviewer", id: "隔离审核员", capabilities: ["read", "review"] }, { role: "writer", id: "隔离写入员", capabilities: ["read", "propose", "admit", "writer"] }] });
await authority.close();
