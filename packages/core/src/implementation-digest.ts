import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** 发布证明绑定所有分发 JavaScript 文件的相对路径及实际字节。 */
export function runtimeImplementationDigest(directory = import.meta.dirname): string {
  const files: string[] = [];
  function collect(relativeDirectory: string): void {
    for (const entry of readdirSync(join(directory, relativeDirectory), { withFileTypes: true })) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) collect(relativePath);
      else if (entry.isFile() && entry.name.endsWith(".js")) files.push(relativePath);
    }
  }
  collect("");
  const hasher = createHash("sha256");
  for (const filename of files.sort()) {
    hasher.update(filename).update("\0").update(readFileSync(join(directory, filename))).update("\0");
  }
  return `sha256:${hasher.digest("hex")}`;
}
