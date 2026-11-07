import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { openAuthorityForTests, type AuthorityPort, type BootstrapContext, type TestAuthorityContext } from "../../src/service/taric/authority.js";
import type { BuildManifest } from "../../src/service/taric/manifest-types.js";

export function readApprovedManifest(): BuildManifest {
  const path = resolve(new URL("../../vendor/taric/build-manifest.json", import.meta.url).pathname);
  return JSON.parse(readFileSync(path, "utf8")) as BuildManifest;
}

export async function withRealAuthority(run: (authority: AuthorityPort, bootstrap: BootstrapContext, test: TestAuthorityContext) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-p0-06-"));
  const contentRoot = join(root, "content");
  const databasePath = join(root, "authority.sqlite");
  const key = randomBytes(32);
  let authority: AuthorityPort | undefined;
  try {
    const opened = await openAuthorityForTests({
      databasePath,
      contentRoot,
      cursorKeyPath: join(contentRoot, ".taric-context-cursor-key.v1"),
      approvedManifestPath: resolve(new URL("../../vendor/taric/build-manifest.json", import.meta.url).pathname),
      reconciliationKey: key,
      identities: [
        { role: "operator", id: "测试全局操作员", capabilities: ["read", "propose", "admit", "writer", "audit", "operator", "content"] },
        { role: "host", id: "测试主机", capabilities: ["read", "propose", "work", "checkpoint", "action", "content"] },
        { role: "reviewer", id: "测试审核员", capabilities: ["read", "review"], reviewer_attestation: { capability: "deterministic", ruleset_digest: "sha256:" + "a".repeat(64) } },
        { role: "writer", id: "测试写入员", capabilities: ["read", "propose", "admit", "writer"] },
      ],
    });
    authority = opened.authority;
    await run(authority, authority.bootstrap, opened.test);
  } finally {
    if (authority) await authority.close();
    await rm(root, { recursive: true, force: true });
  }
}

export async function withColdAuthority(run: (authority: AuthorityPort, bootstrap: BootstrapContext, test: TestAuthorityContext) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "ez-buddy-p0-06-cold-"));
  const contentRoot = join(root, "content");
  const databasePath = join(root, "authority.sqlite");
  const key = randomBytes(32);
  const manifestPath = resolve(new URL("../../vendor/taric/build-manifest.json", import.meta.url).pathname);
  const base = { databasePath, contentRoot, cursorKeyPath: join(contentRoot, ".taric-context-cursor-key.v1"), approvedManifestPath: manifestPath, reconciliationKey: key };
  let first: AuthorityPort | undefined;
  let firstTest: TestAuthorityContext | undefined;
  let second: AuthorityPort | undefined;
  let secondTest: TestAuthorityContext | undefined;
  try {
    const firstOpened = await openAuthorityForTests({ ...base, identities: [{ role: "operator", id: "冷恢复操作员", capabilities: ["operator", "audit", "read", "propose", "admit", "writer", "content"] }, { role: "host", id: "冷恢复主机", capabilities: ["work", "read", "propose", "content"] }, { role: "reviewer", id: "冷恢复审核员", capabilities: ["read", "review"] }, { role: "writer", id: "冷恢复写入员", capabilities: ["read", "writer", "propose", "admit"] }] });
    first = firstOpened.authority; firstTest = firstOpened.test;
    const engagementId = first.bootstrap.engagementId;
    await first.close(); first = undefined;
    const secondOpened = await openAuthorityForTests({ ...base, identities: [{ role: "operator", id: "冷恢复操作员", engagement_id: engagementId, capabilities: ["operator", "audit", "read", "propose", "admit", "writer", "content"] }, { role: "host", id: "冷恢复主机", engagement_id: engagementId, capabilities: ["work", "read", "propose", "content"] }, { role: "reviewer", id: "冷恢复审核员", engagement_id: engagementId, capabilities: ["read", "review"] }, { role: "writer", id: "冷恢复写入员", engagement_id: engagementId, capabilities: ["read", "writer", "propose", "admit"] }] });
    second = secondOpened.authority; secondTest = secondOpened.test;
    await run(second, second.bootstrap, secondTest);
  } finally {
    if (first) await first.close();
    if (second) await second.close();
    await rm(root, { recursive: true, force: true });
  }
}
