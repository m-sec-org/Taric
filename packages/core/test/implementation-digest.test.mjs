import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeImplementationDigest } from "../dist/index.js";

test("只改变扩展子目录代码也必须改变构建摘要", () => {
  const directory = mkdtempSync(join(tmpdir(), "taric-implementation-"));
  try {
    mkdirSync(join(directory, "ez-buddy"));
    writeFileSync(join(directory, "index.js"), "export {};");
    const extension = join(directory, "ez-buddy", "activation.js");
    writeFileSync(extension, "export const epoch = 1;");
    const original = runtimeImplementationDigest(directory);
    writeFileSync(extension, "export const epoch = 2;");
    assert.notEqual(runtimeImplementationDigest(directory), original);
    const changed = runtimeImplementationDigest(directory);
    renameSync(extension, join(directory, "ez-buddy", "ready.js"));
    assert.notEqual(runtimeImplementationDigest(directory), changed);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("构建摘要只绑定常规JavaScript文件并使用稳定相对路径", () => {
  const directory = mkdtempSync(join(tmpdir(), "taric-implementation-"));
  try {
    const left = join(directory, "甲"); const right = join(directory, "乙");
    for (const root of [left, right]) mkdirSync(join(root, "扩展"), { recursive: true });
    writeFileSync(join(left, "index.js"), "export {};");
    writeFileSync(join(left, "扩展", "a.js"), "export const a = 1;");
    writeFileSync(join(right, "扩展", "a.js"), "export const a = 1;");
    writeFileSync(join(right, "index.js"), "export {};");
    assert.equal(runtimeImplementationDigest(left), runtimeImplementationDigest(right));
    const original = runtimeImplementationDigest(left);
    writeFileSync(join(left, "扩展", "README.md"), "不进入摘要");
    writeFileSync(join(directory, "外部.js"), "不进入摘要");
    symlinkSync(join(directory, "外部.js"), join(left, "外链.js"));
    assert.equal(runtimeImplementationDigest(left), original);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
