import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startSupervisorProcess } from "../../helpers/supervisor.js";
import { acquireOwnerLock } from "../../../src/runtime/incarnation.js";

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

linuxOnly("首个 owner 退出后再次启动必须严格递增 incarnation", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "ez-buddy-supervisor-incarnation-"));
  const lockPath = `${dataRoot}/supervisor.lock`;
  const incarnationPath = `${dataRoot}/supervisor.incarnation`;
  try {
    const first = await startSupervisorProcess({ dataRoot, lockPath, incarnationPath });
    expect(await first.ready).toBe(true);
    await first.stop();
    const before = Number((await readFile(incarnationPath, "utf8")).trim());
    const second = await startSupervisorProcess({ dataRoot, lockPath, incarnationPath });
    try {
      expect(await second.ready).toBe(true);
      expect(Number((await readFile(incarnationPath, "utf8")).trim())).toBe(before + 1);
    } finally {
      await second.stop();
    }
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

linuxOnly("旧 incarnation 损坏时 owner 不得公布就绪", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "ez-buddy-supervisor-invalid-incarnation-"));
  const lockPath = `${dataRoot}/supervisor.lock`;
  const incarnationPath = `${dataRoot}/supervisor.incarnation`;
  try {
    await writeFile(incarnationPath, "损坏\n");
    await expect(startSupervisorProcess({ dataRoot, lockPath, incarnationPath })).rejects.toThrow("持久值无效");
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

linuxOnly("incarnation 持久写入失败时 owner 不得公布就绪", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "ez-buddy-supervisor-write-failure-"));
  const lockPath = `${dataRoot}/supervisor.lock`;
  const incarnationPath = `${dataRoot}/incarnation-directory`;
  try {
    await mkdir(incarnationPath);
    await expect(startSupervisorProcess({ dataRoot, lockPath, incarnationPath })).rejects.toThrow();
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

linuxOnly("同一 owner 锁路径不能产生两个排他 token", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "ez-buddy-owner-token-"));
  const lockPath = join(dataRoot, "supervisor.lock");
  const first = await acquireOwnerLock(lockPath);
  try {
    await expect(acquireOwnerLock(lockPath)).rejects.toThrow("owner 锁启动失败");
  } finally {
    await first.release();
    await rm(dataRoot, { recursive: true, force: true });
  }
});
