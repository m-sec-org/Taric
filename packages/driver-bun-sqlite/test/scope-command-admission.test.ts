import { expect, test } from "bun:test";
import { join } from "node:path";
import { buildScopeArtifact, createPrincipal, digest, uuidv7 } from "../../core/dist/index.js";
import { completeEbRecovery, signedReceipt, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

async function setupLocalhostScopeEngagement(f: any, allowedProtocols: Array<"http" | "https" | "tcp" | "udp">) {
  const engagement = await f.dispatch("eb.engagement.create", f.operator, {
    requestId: uuidv7(),
    expectedRevision: 0,
    name: "命令范围准入项目",
    clientProjectId: "客户命令一",
    testWindow: {
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      endsAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
    authorizationMaterialRefs: [],
    roeRefs: [],
  });
  const engagementId = engagement.engagementId as string;
  const actor = createPrincipal("operator", f.operator.id, engagementId);
  const host = createPrincipal("host", f.host.id, engagementId, ["work", "read", "propose", "content", "provider_read"]);
  const call = (operation: string, input: Record<string, unknown>) => f.dispatch(operation, actor, { engagementId, ...input });

  const assets = await call("eb.asset.put", {
    requestId: uuidv7(),
    expectedRevision: 1,
    assets: [{ kind: "url", canonicalTarget: "http://127.0.0.1:4280/", tags: ["dvwa"] }],
  });
  const items = await call("eb.test-item.put", {
    requestId: uuidv7(),
    expectedRevision: assets.revision,
    testItems: [{
      actionCategory: "探测",
      applicableAssetIds: assets.assets.map((a: any) => a.assetId),
      acceptanceCriteria: ["验证命令范围准入"],
      requiredEvidenceKinds: ["http"],
      riskTags: [],
    }],
  });

  const sessionId = "命令范围正文";
  await f.dispatch("artifact.session.bind", host, {
    engagement_id: engagementId,
    session_id: sessionId,
    root: f.engagementSessionRoot(engagementId, engagementId),
    mode: "host-session",
  });
  const source = await uploadEbArtifact({ ...f, engagementId }, sessionId, "批准的命令范围来源", host);

  const commitScopeWith = async (
    expectedRevision: number,
    extra: {
      executionPolicy?: "strict" | "range_relaxed";
      commandPolicy?: { allowlist?: string[]; denylist?: string[]; interceptList?: string[]; approvalTimeoutMs?: number };
    },
  ) => {
    const scopeInput = {
      assetIds: assets.assets.map((a: any) => a.assetId),
      excludedTargets: [],
      allowedActionCategories: ["探测"],
      forbiddenActions: ["破坏"],
      allowedProtocols,
      allowedPorts: [4280],
      validFrom: engagement.testWindow.startsAt,
      validUntil: null,
      credentialUseRule: { mode: "none", allowedRefs: [] },
      sourceRefs: [source.content_ref],
      transportPolicy: {
        methods: ["GET"],
        dns: { require_pinned_addresses: true, reject_private_addresses: false, max_addresses: 1 },
        redirects: { max_hops: 0, same_scope_only: true },
      },
      ...extra,
    };
    const request = { engagementId, requestId: uuidv7(), expectedRevision, revision: scopeInput };
    const artifact = await uploadEbArtifact(
      { ...f, engagementId },
      sessionId,
      buildScopeArtifact(engagement, assets.assets, request as any, actor.id),
      host,
    );
    return call("eb.scope.commit", { ...request, artifactRef: artifact.content_ref, artifactVersion: artifact.version });
  };

  return { engagement, engagementId, actor, host, call, assets, items, source, commitScopeWith };
}

test("Scope 持久化 executionPolicy 与 commandPolicy 并将其纳入 policyDigest", async () => {
  await withEbAuthority(async f => {
    const env = await setupLocalhostScopeEngagement(f, ["http"]);
    const first = await env.commitScopeWith(env.items.revision, {
      executionPolicy: "strict",
      commandPolicy: {
        allowlist: ["curl"],
        denylist: ["nc"],
        interceptList: ["nmap"],
        approvalTimeoutMs: 60_000,
      },
    });
    const queried1 = await env.call("eb.scope.query", {});
    expect(queried1.scope.executionPolicy).toBe("strict");
    expect(queried1.scope.commandPolicy).toEqual({
      allowlist: ["curl"],
      denylist: ["nc"],
      interceptList: ["nmap"],
      approvalTimeoutMs: 60_000,
    });
    expect(queried1.projection.executionPolicy).toBe("strict");
    expect(queried1.projection.commandPolicy).toEqual(queried1.scope.commandPolicy);

    const second = await env.commitScopeWith(first.revision, {
      executionPolicy: "strict",
      commandPolicy: {
        allowlist: ["curl", "dig"],
        denylist: ["nc"],
        interceptList: ["nmap"],
        approvalTimeoutMs: 60_000,
      },
    });
    const queried2 = await env.call("eb.scope.query", {});
    expect(second.scope.digest).not.toBe(first.scope.digest);
    expect(queried2.projection.policyDigest).toBe(second.scope.digest);
    expect(queried2.projection.policyDigest).not.toBe(queried1.projection.policyDigest);
  });
});

test("eb.scope.validate 支持 method=COMMAND 放行授权目标并拒绝越界目标与未批准协议", async () => {
  await withEbAuthority(async f => {
    const env = await setupLocalhostScopeEngagement(f, ["http"]);
    const scope = await env.commitScopeWith(env.items.revision, {
      executionPolicy: "strict",
      commandPolicy: { allowlist: ["curl"], denylist: [], interceptList: ["nmap"] },
    });
    const deadlineAt = new Date(Date.now() + 600_000).toISOString();
    const plan = await env.call("eb.plan.commit", {
      requestId: uuidv7(),
      expectedRevision: scope.revision,
      revision: {
        testItemIds: env.items.testItems.map((i: any) => i.testItemId),
        priorities: env.items.testItems.map((i: any) => ({ testItemId: i.testItemId, priority: 1 })),
        plannerPolicy: { promptDigest: `sha256:${"a".repeat(64)}`, modelRef: "测试模型" },
        providerApproval: {
          approvalRef: "测试批准模型",
          modelDigest: `sha256:${"b".repeat(64)}`,
          endpointDigest: `sha256:${"c".repeat(64)}`,
          rateVersion: "测试费率一",
          currency: "USD",
          contextLimit: 10000,
          maxOutputTokens: 1000,
          thinking: "required",
        },
        concurrencyLimit: 1,
        budgets: { deadlineAt, tokenLimit: 10000, bytesLimit: 100000, costLimitMicros: 500000, currency: "USD" },
        autoDispatch: true,
        pausePolicy: { onBudgetExhausted: "pause", onScopeExpiry: "pause" },
      },
    });
    const projection = await env.call("eb.coverage.project", {
      requestId: uuidv7(),
      expectedRevision: plan.revision,
      scopeRevision: scope.scope.scopeRevision,
      planRevision: plan.plan.planRevision,
    });
    await f.dispatch("eb.engagement.activate", f.operator, {
      engagementId: env.engagementId,
      requestId: uuidv7(),
      expectedRevision: projection.revision,
      expectedSlotRevision: 0,
    });
    const activated = await f.dispatch("eb.authority.activate", env.host, { ...f.activation(), engagementId: env.engagementId });
    await completeEbRecovery(f, env.engagementId, env.host);
    const context = { engagementId: env.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
    const ready = await f.dispatch("eb.authority.ready", env.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context) });
    const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
    const authorized = await env.call("eb.processing.authorize", {
      requestId: uuidv7(),
      roles: ["solver"],
      sourceRefs: [env.source.content_ref],
      expiresAt: deadlineAt,
      budget,
      policyDigest: digest({ purpose: "solver" }),
      approvalRef: "测试批准模型",
    });
    const assignment = await f.dispatch("eb.assignment.create", env.host, {
      engagementId: env.engagementId,
      requestId: uuidv7(),
      expectedRevision: ready.revision,
      taskManifest: {
        title: "命令准入分派",
        objective: "验证 COMMAND 准入",
        acceptanceCriteria: ["仅访问授权目标"],
        coverageManifestRef: projection.manifestRef,
        coverageCellRefs: [projection.bindings[0].cellId],
        credentialRefs: [],
        sourceRefs: [env.source.content_ref],
      },
      scopeRevision: scope.scope.scopeRevision,
      deadlineAt,
      budget,
      processingAuthorizationRef: authorized.processingAuthorizationRef,
    });
    const execution = await f.dispatch("eb.job.claim", env.host, { engagementId: env.engagementId, jobId: assignment.jobId });

    const basePermit = {
      engagementId: env.engagementId,
      scopeRevision: scope.scope.scopeRevision,
      assetId: env.assets.assets[0].assetId,
      actionKind: "探测",
      target: "http://127.0.0.1:4280/",
      port: 4280,
      credentialRef: null,
      sourceRefs: [env.source.content_ref],
      fence: execution.fence,
      processingAuthorizationRef: authorized.processingAuthorizationRef,
      method: "COMMAND",
      requestDigest: digest({ command: ["curl", "http://127.0.0.1:4280/"] }),
    };

    const allowed = await f.dispatch("eb.scope.validate", env.host, basePermit);
    expect(allowed.scopeRevision).toBe(scope.scope.scopeRevision);

    await expect(
      f.dispatch("eb.scope.validate", env.host, {
        ...basePermit,
        target: "http://169.254.169.254/latest/meta-data",
        port: 80,
      }),
    ).rejects.toMatchObject({ code: "scope_violation" });

    // tcp 未在 allowedProtocols 中时必须被拒绝
    await expect(
      f.dispatch("eb.scope.validate", env.host, {
        ...basePermit,
        target: "tcp://127.0.0.1:4280",
        port: 4280,
      }),
    ).rejects.toMatchObject({ code: "scope_violation" });
  });
});

test("eb.scope.validate 在 allowedProtocols 包含 tcp 时允许 COMMAND 访问授权 tcp 目标", async () => {
  await withEbAuthority(async f => {
    const env = await setupLocalhostScopeEngagement(f, ["http", "tcp"]);
    const scope = await env.commitScopeWith(env.items.revision, {
      executionPolicy: "strict",
      commandPolicy: { allowlist: ["curl", "nmap"], denylist: [], interceptList: [] },
    });
    const deadlineAt = new Date(Date.now() + 600_000).toISOString();
    const plan = await env.call("eb.plan.commit", {
      requestId: uuidv7(),
      expectedRevision: scope.revision,
      revision: {
        testItemIds: env.items.testItems.map((i: any) => i.testItemId),
        priorities: env.items.testItems.map((i: any) => ({ testItemId: i.testItemId, priority: 1 })),
        plannerPolicy: { promptDigest: `sha256:${"a".repeat(64)}`, modelRef: "测试模型" },
        providerApproval: {
          approvalRef: "测试批准模型",
          modelDigest: `sha256:${"b".repeat(64)}`,
          endpointDigest: `sha256:${"c".repeat(64)}`,
          rateVersion: "测试费率一",
          currency: "USD",
          contextLimit: 10000,
          maxOutputTokens: 1000,
          thinking: "required",
        },
        concurrencyLimit: 1,
        budgets: { deadlineAt, tokenLimit: 10000, bytesLimit: 100000, costLimitMicros: 500000, currency: "USD" },
        autoDispatch: true,
        pausePolicy: { onBudgetExhausted: "pause", onScopeExpiry: "pause" },
      },
    });
    const projection = await env.call("eb.coverage.project", {
      requestId: uuidv7(),
      expectedRevision: plan.revision,
      scopeRevision: scope.scope.scopeRevision,
      planRevision: plan.plan.planRevision,
    });
    await f.dispatch("eb.engagement.activate", f.operator, {
      engagementId: env.engagementId,
      requestId: uuidv7(),
      expectedRevision: projection.revision,
      expectedSlotRevision: 0,
    });
    const activated = await f.dispatch("eb.authority.activate", env.host, { ...f.activation(), engagementId: env.engagementId });
    await completeEbRecovery(f, env.engagementId, env.host);
    const context = { engagementId: env.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
    const ready = await f.dispatch("eb.authority.ready", env.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context) });
    const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
    const authorized = await env.call("eb.processing.authorize", {
      requestId: uuidv7(),
      roles: ["solver"],
      sourceRefs: [env.source.content_ref],
      expiresAt: deadlineAt,
      budget,
      policyDigest: digest({ purpose: "solver" }),
      approvalRef: "测试批准模型",
    });
    const assignment = await f.dispatch("eb.assignment.create", env.host, {
      engagementId: env.engagementId,
      requestId: uuidv7(),
      expectedRevision: ready.revision,
      taskManifest: {
        title: "TCP 命令准入分派",
        objective: "验证 tcp COMMAND 准入",
        acceptanceCriteria: ["仅访问授权 tcp 端口"],
        coverageManifestRef: projection.manifestRef,
        coverageCellRefs: [projection.bindings[0].cellId],
        credentialRefs: [],
        sourceRefs: [env.source.content_ref],
      },
      scopeRevision: scope.scope.scopeRevision,
      deadlineAt,
      budget,
      processingAuthorizationRef: authorized.processingAuthorizationRef,
    });
    const execution = await f.dispatch("eb.job.claim", env.host, { engagementId: env.engagementId, jobId: assignment.jobId });

    const allowedTcp = await f.dispatch("eb.scope.validate", env.host, {
      engagementId: env.engagementId,
      scopeRevision: scope.scope.scopeRevision,
      assetId: env.assets.assets[0].assetId,
      actionKind: "探测",
      target: "tcp://127.0.0.1:4280",
      port: 4280,
      credentialRef: null,
      sourceRefs: [env.source.content_ref],
      fence: execution.fence,
      processingAuthorizationRef: authorized.processingAuthorizationRef,
      method: "COMMAND",
      requestDigest: digest({ command: ["nmap", "-p", "4280", "127.0.0.1"] }),
    });
    expect(allowedTcp.scopeRevision).toBe(scope.scope.scopeRevision);
  });
});
