import { expect, test } from "bun:test";
import { $ } from "bun";
import { resolve } from "node:path";

test("隔离 consumer 以固定 vendor tgz 安装并运行批准包", async () => {
  const output = await $`bun scripts/import-taric-release.ts --verify-runtime`.cwd(resolve(import.meta.dir, "../../.."));
  expect(output.exitCode).toBe(0);
  expect(output.stdout.toString()).toContain("隔离 consumer 运行包校验通过");
});
