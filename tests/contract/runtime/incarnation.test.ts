import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { advanceIncarnation, ensureFixedLockFile, readIncarnation, readBootId } from "../../../src/runtime/incarnation.js";

test("incarnation 在持久文件上原子推进且冷重开继续递增", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-incarnation-"));
  try {
    const path = join(root, "incarnation");
    expect(await advanceIncarnation(path)).toBe("1");
    expect(await advanceIncarnation(path)).toBe("2");
    expect(await readIncarnation(path)).toBe("2");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("损坏的旧 incarnation 阻止继续启动", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-incarnation-invalid-"));
  try {
    const path = join(root, "incarnation");
    await writeFile(path, "旧值\n");
    await expect(advanceIncarnation(path)).rejects.toThrow("持久值无效");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("缺失 boot_id 不能伪造启动身份", async () => {
  await expect(readBootId("/不存在的/boot_id")).rejects.toThrow();
});

test("boot_id 必须是规范 Linux UUID", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-boot-id-"));
  try {
    const path = join(root, "boot_id");
    await writeFile(path, "--------\n");
    await expect(readBootId(path)).rejects.toThrow("boot_id");
    await writeFile(path, "550E8400-E29B-41D4-A716-446655440000\n");
    await expect(readBootId(path)).rejects.toThrow("boot_id");
    await writeFile(path, "550e8400-e29b-41d4-a716-446655440000\n");
    await expect(readBootId(path)).resolves.toBe("550e8400-e29b-41d4-a716-446655440000");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("固定锁路径拒绝符号链接避免替换物理 inode", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-lock-link-"));
  try {
    const target = join(root, "target");
    const link = join(root, "lock");
    await writeFile(target, "");
    await symlink(target, link);
    await expect(ensureFixedLockFile(link)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
