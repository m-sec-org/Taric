import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readApprovedManifest, withColdAuthority, withRealAuthority } from "../../helpers/authority.js";
import { DomainError } from "../../../src/types/errors.js";
import { openAuthority } from "../../../src/service/taric/authority.js";
import { verifyCompatibility } from "../../../src/service/taric/compatibility.js";
import { observeCompatibility } from "../../../src/service/taric/compatibility.js";
import { createAuthorizedFixture } from "../../helpers/engagement.js";

test("真实 registry 与批准摘要不符时禁止激活", () => {
  const expected = readApprovedManifest();
  const observed = { ...expected, registryDigest: "sha256:5b54b6ddbd21c638480183db6fbd7036354f295ec3063553ee74cb746486f1bd" };
  expect(() => verifyCompatibility(expected, observed)).toThrow("构建兼容性不匹配");
});

test("批准构建来源字段被篡改时独立观察仍拒绝", async () => {
  const expected = readApprovedManifest();
  const tampered = { ...expected, upstreamCommit: "伪造上游", patchCommit: "伪造补丁", approvalVersion: "伪造批准", build: { ...expected.build, toolchain: "伪造工具链" }, conformance: { commands: ["伪造命令"], refs: ["伪造证据"] } };
  const observed = await observeCompatibility(tampered, resolve(import.meta.dir, "../../../vendor/taric/build-manifest.json"));
  expect(observed.upstreamCommit).toBe(expected.upstreamCommit);
  expect(observed.patchCommit).toBe(expected.patchCommit);
  expect(() => verifyCompatibility(tampered, observed)).toThrow("构建兼容性不匹配");
});

test("嵌入真实 Authority 可创建带租约的分工", async () => {
  await withRealAuthority(async (authority, bootstrap, test) => {
    expect(test.runtimeRoot).toContain("ez-buddy-approved-consumer-");
    const fixture = await createAuthorizedFixture(authority, bootstrap, test);
    expect(fixture.fence.runId).toBeString();
    expect(fixture.fence.generation).toBeGreaterThan(0);
  });
});

test("真实 Authority 冷重开保留 Core 生成的 Engagement ID", async () => {
  await withColdAuthority(async (authority, bootstrap) => {
    const status = await authority.dispatch("engagement.status", bootstrap.host, { engagement_id: bootstrap.engagementId });
    expect(status.schema_version).toBe("1.0.0");
  });
});

test("未授权身份不能借请求字段取得宿主权限", async () => {
  await withRealAuthority(async (authority, bootstrap) => {
    await expect(authority.dispatch("engagement.status", { role: "host", id: "伪造主机", engagementId: bootstrap.engagementId }, { engagement_id: bootstrap.engagementId })).rejects.toMatchObject({ code: "authorization_error" } satisfies Partial<DomainError>);
  });
});

test("AuthorityPort 不暴露密钥或任意记录写入口", async () => {
  await withRealAuthority(async (authority) => {
    expect(Object.keys(authority.bootstrap)).not.toContain("reconciliationKey");
    expect("fixtureCreateRecord" in authority).toBe(false);
  });
});

test("游标密钥路径偏离 Core 固定位置时拒绝打开", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-p0-06-cursor-"));
  try {
    await expect(openAuthority({ databasePath: join(root, "authority.sqlite"), contentRoot: join(root, "content"), cursorKeyPath: join(root, "wrong.key"), approvedManifestPath: resolve(import.meta.dir, "../../../vendor/taric/build-manifest.json"), reconciliationKey: randomBytes(32), identities: [] })).rejects.toMatchObject({ code: "validation_error" } satisfies Partial<DomainError>);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("批准包缺失时不能打开 Authority", async () => {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-p0-06-package-"));
  try {
    const manifest = readApprovedManifest();
    manifest.packages["@taric/core"] = { ...manifest.packages["@taric/core"]!, filename: "缺失批准包.tgz" };
    const manifestPath = join(root, "build-manifest.json");
    await writeFile(manifestPath, JSON.stringify(manifest));
    await expect(openAuthority({ databasePath: join(root, "authority.sqlite"), contentRoot: join(root, "content"), cursorKeyPath: join(root, "content", ".taric-context-cursor-key.v1"), approvedManifestPath: manifestPath, reconciliationKey: randomBytes(32), identities: [] })).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
