import { expect, test } from "bun:test";
import { buildScopeArtifact, createPrincipal, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareToolExecution } from "./helpers/tool-effects.ts";

test("凭据准入只返回目录生成的精确元数据而非调用者定位", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f, { credential: true });
    const result = await f.dispatch("eb.scope.validate", p.host, { ...p.input, credentialRef: p.credential.content_ref });
    expect(result.credential).toEqual({ engagementId: p.engagementId, contentRef: p.credential.content_ref, sessionId: p.sessionId, contentHash: p.credential.content_hash, byteLength: p.credential.byte_length, payloadKind: "text", mediaType: p.credential.media_type, storageMode: "taric_stored", category: "task_credential", ownerHost: null, sessionMode: "host-session", workRunId: null, attemptId: null, generation: null });
    expect((await f.dispatch("eb.scope.validate", p.host, p.input)).credential).toBeNull();
  });
});

test("范围批准但分派未冻结的凭据不能成为目标许可", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f, { credential: true, freezeCredentials: false });
    await expect(f.dispatch("eb.scope.validate", p.host, { ...p.input, credentialRef: p.credential.content_ref })).rejects.toMatchObject({ code: "authorization_error" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM action_intents WHERE run_id=?", p.execution.fence.runId)).toEqual({ count: 0 });
  });
});

test("分派创建拒绝未批准凭据和旧形状且凭据不可进入模型来源", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f, { credential: true });
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const request = { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: control.revision, taskManifest: p.execution.input.taskManifest, scopeRevision: p.input.scopeRevision, deadlineAt: p.execution.input.deadlineAt, budget: { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" }, processingAuthorizationRef: p.input.processingAuthorizationRef };
    await expect(f.dispatch("eb.assignment.create", p.host, { ...request, taskManifest: { ...request.taskManifest, credentialRefs: [`${uuidv7()}@v1`] } })).rejects.toMatchObject({ code: "authorization_error" });
    const { credentialRefs, ...legacy } = request.taskManifest;
    await expect(f.dispatch("eb.assignment.create", p.host, { ...request, taskManifest: legacy })).rejects.toMatchObject({ code: "validation_error" });
    await expect(f.dispatch("eb.assignment.create", p.host, { ...request, taskManifest: { ...request.taskManifest, sourceRefs: [p.credential.content_ref] } })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

for (const change of ["跨项目", "其他宿主", "目录未验证", "目录不存在"] as const) test(`冻结凭据${change}后领取及工具准入均拒绝`, async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f, { credential: true });
    const row = await f.driver.get("SELECT body FROM artifact_catalog WHERE content_ref=?", p.credential.content_ref);
    if (change === "其他宿主") await f.driver.run("UPDATE artifact_sessions SET owner_host=? WHERE engagement_id=? AND session_id=?", "另一宿主", p.engagementId, p.sessionId);
    else if (change === "目录不存在") await f.driver.run("DELETE FROM artifact_catalog WHERE content_ref=?", p.credential.content_ref);
    else await f.driver.run("UPDATE artifact_catalog SET body=? WHERE content_ref=?", JSON.stringify({ ...JSON.parse(row.body), ...(change === "跨项目" ? { engagement_id: uuidv7() } : { integrity_status: "mismatch" }) }), p.credential.content_ref);
    await expect(f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: p.assignment.jobId })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.scope.validate", p.host, { ...p.input, credentialRef: p.credential.content_ref })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("范围准入返回真实资产当前计划和来源摘要", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    const result = await f.dispatch("eb.scope.validate", p.host, p.input);
    expect(result).toMatchObject({ policyDigest: p.scope.scope.digest, scopeRevision: p.input.scopeRevision, asset: { assetId: p.input.assetId, canonicalTarget: p.input.target }, jobId: p.assignment.jobId, sourceHashes: { [p.source.content_ref]: p.source.content_hash } });
    expect(Date.parse(result.expiresAt) - Date.parse(await f.driver.now())).toBeLessThanOrEqual(30000);
  });
});

test("同一范围两资产不能互冒目标且未分派资产不能借范围集合授权", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    await expect(f.dispatch("eb.scope.validate", p.host, p.input)).resolves.toBeDefined();
    await expect(f.dispatch("eb.scope.validate", p.host, { ...p.input, target: p.input.target.replace(/\/$/, ":8080/"), port: 8080 })).resolves.toBeDefined();
    const other = p.assets.assets.find(a => a.assetId !== p.input.assetId);
    await expect(f.dispatch("eb.scope.validate", p.host, { ...p.input, target: other.canonicalTarget })).rejects.toMatchObject({ code: "scope_violation" });
    await expect(f.dispatch("eb.scope.validate", p.host, { ...p.input, target: other.canonicalTarget, assetId: other.assetId })).rejects.toMatchObject({ code: "scope_violation" });
  });
});

test("合法基线只改变端口协议方法动作凭据或来源便拒绝准入", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    await expect(f.dispatch("eb.scope.validate", p.host, p.input)).resolves.toBeDefined();
    for (const [patch, code] of [
      [{ target: p.input.target.replace("http:", "https:"), port: 443 }, "scope_violation"],
      [{ target: p.input.target.replace(/\/$/, ":4444/"), port: 4444 }, "scope_violation"],
      [{ port: 8080 }, "scope_violation"],
      [{ method: "POST" }, "scope_violation"],
      [{ actionKind: "破坏" }, "scope_violation"],
      [{ actionKind: "未分派检查" }, "scope_violation"],
      [{ credentialRef: "未批准凭据" }, "authorization_error"],
      [{ sourceRefs: ["未批准来源"] }, "authorization_error"],
      [{ processingAuthorizationRef: uuidv7() }, "authorization_error"],
    ] as const) await expect(f.dispatch("eb.scope.validate", p.host, { ...p.input, ...patch })).rejects.toMatchObject({ code });
  });
});

test("旧范围完整fence和资产版本在Action前关闭", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    await expect(f.dispatch("eb.scope.validate", p.host, p.input)).resolves.toBeDefined();
    await expect(f.dispatch("eb.scope.validate", p.host, { ...p.input, scopeRevision: uuidv7() })).rejects.toMatchObject({ code: "stale_version" });
    await expect(f.dispatch("eb.scope.validate", p.host, { ...p.input, fence: { ...p.input.fence, managerEpoch: p.input.fence.managerEpoch + 1 } })).rejects.toMatchObject({ code: "stale_version" });
    const asset = await f.store.get(p.input.assetId);
    await f.store.compareAndSet(asset.id, asset.version, { revision: 2 }, "L2");
    await expect(f.dispatch("eb.scope.validate", p.host, p.input)).rejects.toMatchObject({ code: "stale_version" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM action_intents WHERE run_id=?", p.execution.fence.runId)).toEqual({ count: 0 });
  });
});

test("两个真实范围修订之间的旧许可失效而不是仅检查字符串存在", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    await f.dispatch("eb.scope.validate", p.host, p.input);
    const current = await p.call("eb.engagement.query", {}), { scopeRevision, digest, ...revision } = p.scope.scope;
    const request = { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: current.revision, revision: { ...revision, allowedPorts: [80] } };
    const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, p.sessionId, buildScopeArtifact(current, p.assets.assets, request, p.actor.id), p.host);
    const updated = await p.call("eb.scope.commit", { ...request, artifactRef: artifact.content_ref, artifactVersion: artifact.version });
    expect(updated.scope.scopeRevision).not.toBe(p.input.scopeRevision);
    await expect(f.dispatch("eb.scope.validate", p.host, p.input)).rejects.toMatchObject({ code: "stale_version" });
    await expect(f.dispatch("eb.action.begin", p.host, p.begin)).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("暂停有效期和完整Fence每一项改变均在持久Action准入前拒绝", async () => {
  for (const change of ["暂停", "范围过期", "workItemId", "runId", "attemptId", "generation", "owner", "managerEpoch"] as const) await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    await f.dispatch("eb.scope.validate", p.host, p.input);
    let input = p.input;
    if (change === "暂停") {
      const record = await f.store.get(p.engagementId);
      await f.store.compareAndSet(record.id, record.version, { eb_workbench: { ...record.eb_workbench, status: "paused" } }, "L2");
    } else if (change === "范围过期") f.setClock(new Date(Date.parse(p.scope.scope.validUntil) + 1).toISOString());
    else input = { ...input, fence: { ...input.fence, [change]: typeof input.fence[change] === "number" ? input.fence[change] + 1 : uuidv7() } };
    await expect(f.dispatch("eb.scope.validate", p.host, input)).rejects.toMatchObject({ code: change === "owner" ? "authorization_error" : "stale_version" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM action_intents WHERE run_id=?", p.execution.fence.runId)).toEqual({ count: 0 });
  });
});

test("命名凭据必须仍是同项目已验证凭证且来源ACL不能跨宿主", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f, { credential: true });
    const input = { ...p.input, credentialRef: p.credential.content_ref };
    await expect(f.dispatch("eb.scope.validate", p.host, input)).resolves.toBeDefined();
    const row = await f.driver.get("SELECT body FROM artifact_catalog WHERE content_ref=?", p.credential.content_ref);
    await f.driver.run("UPDATE artifact_catalog SET body=? WHERE content_ref=?", JSON.stringify({ ...JSON.parse(row.body), integrity_status: "mismatch" }), p.credential.content_ref);
    await expect(f.dispatch("eb.scope.validate", p.host, input)).rejects.toMatchObject({ code: "authorization_error" });
  });
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    await f.dispatch("eb.scope.validate", p.host, p.input);
    await f.driver.run("UPDATE artifact_sessions SET owner_host=? WHERE engagement_id=? AND session_id=?", "另一主机", p.engagementId, p.sessionId);
    await expect(f.dispatch("eb.scope.validate", p.host, p.input)).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("来源摘要或ACL失效以及仅审核用途授权不能成为工具许可", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    await expect(f.dispatch("eb.scope.validate", p.host, p.input)).resolves.toBeDefined();
    const authorized = await p.call("eb.processing.authorize", { requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [p.source.content_ref], expiresAt: p.plan.plan.budgets.deadlineAt, budget: { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" }, policyDigest: p.scope.scope.digest });
    await expect(f.dispatch("eb.scope.validate", p.host, { ...p.input, processingAuthorizationRef: authorized.processingAuthorizationRef })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.scope.validate", createPrincipal("reviewer", "审核员", p.engagementId), p.input)).rejects.toMatchObject({ code: "authorization_error" });
    const row = await f.driver.get("SELECT body FROM artifact_catalog WHERE content_ref=?", p.source.content_ref);
    await f.driver.run("UPDATE artifact_catalog SET body=? WHERE content_ref=?", JSON.stringify({ ...JSON.parse(row.body), content_hash: `sha256:${"0".repeat(64)}` }), p.source.content_ref);
    await expect(f.dispatch("eb.scope.validate", p.host, p.input)).rejects.toMatchObject({ code: "authorization_error" });
  });
});
