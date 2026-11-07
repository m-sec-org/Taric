import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startSupervisorProcess } from "../../helpers/supervisor.js";

const linuxOnly = process.platform === "linux" ? test : test.skip;

linuxOnly("同一固定锁只允许一个监管进程公布就绪", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "ez-buddy-supervisor-owner-"));
  const lockPath = `${dataRoot}/supervisor.lock`;
  try {
    const first = await startSupervisorProcess({ dataRoot, lockPath });
    try {
      expect(await first.ready).toBe(true);
      await expect(startSupervisorProcess({ dataRoot, lockPath })).rejects.toThrow("锁");
    } finally {
      await first.stop();
    }
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
