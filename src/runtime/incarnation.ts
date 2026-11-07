import { chmod, lstat, mkdir, open, readFile, rename, unlink, type FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export async function readBootId(path = "/proc/sys/kernel/random/boot_id"): Promise<string> {
  const value = (await readFile(path, "utf8")).trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) throw new Error("无法读取可信 boot_id");
  return value;
}

export async function readIncarnation(path: string): Promise<string | null> {
  try {
    const value = (await readFile(path, "utf8")).trim();
    if (!/^[1-9][0-9]*$/.test(value)) throw new Error("incarnation 持久值无效");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function advanceIncarnation(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  let next: string;
  const previous = await readIncarnation(path);
  if (previous === null) next = "1";
  else {
    const number = Number(previous);
    if (!Number.isSafeInteger(number) || number >= Number.MAX_SAFE_INTEGER) throw new Error("incarnation 已耗尽");
    next = String(number + 1);
  }
  const temporary = join(dirname(path), `.${path.split("/").pop() ?? "incarnation"}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${next}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
  await chmod(path, 0o600);
  await syncDirectory(dirname(path));
  return next;
}

export async function openFixedLock(path: string): Promise<FileHandle> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  const handle = await open(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  const info = await lstat(path);
  if (!info.isFile()) { await handle.close(); throw new Error("监管锁路径必须是固定普通文件"); }
  return handle;
}

export async function ensureFixedLockFile(path: string): Promise<void> {
  const handle = await openFixedLock(path);
  await handle.close();
}

export async function removeIncarnationForTest(path: string): Promise<void> {
  await unlink(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
}
