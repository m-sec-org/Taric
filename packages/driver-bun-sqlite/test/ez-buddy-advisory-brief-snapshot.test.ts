import { test, expect } from "bun:test";
import { ADVISORY_BRIEF_MAX_BYTES, createPrincipal, uuidv7, digest } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench, createPlannerAssignment, collectPlannerPages } from "./helpers/planner.js";
import { prepareDecisionFor, PLANNER_SYSTEM } from "./helpers/planner-decision.js";

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

function makeAdvisoryBrief(content: string, maxBytes = ADVISORY_BRIEF_MAX_BYTES) {
  return {
    digest: digest(content),
    maxBytes,
    content,
  };
}

async function seedClosed(f: any, p: any, count: number) {
  const template = await createPlannerAssignment(f, p);
  const job = await f.driver.get("SELECT * FROM eb_jobs WHERE job_id=?", template.jobId);
  const assignment = await f.driver.get("SELECT * FROM eb_assignments WHERE job_id=?", template.jobId);
  const binding = await f.driver.get("SELECT * FROM eb_provider_job_bindings WHERE job_id=?", template.jobId);
  const account = await f.driver.get(
    "SELECT * FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?",
    p.engagementId,
    `job:${template.jobId}`,
  );
  for (let i = 0; i < count; i++) {
    const jobId = uuidv7(), assignmentId = uuidv7(), workItemId = uuidv7();
    await f.driver.run(
      "INSERT INTO eb_jobs(job_id,engagement_id,work_item_id,kind,input_digest,input_body,active_run_ref,next_attempt_at,result_ref,budget_body,status) VALUES(?,?,?,?,?,?,NULL,NULL,NULL,?,'completed')",
      jobId, p.engagementId, workItemId, job.kind, job.input_digest, job.input_body, job.budget_body,
    );
    await f.driver.run(
      "INSERT INTO eb_assignments(assignment_id,job_id,engagement_id,scope_revision,deadline_at,task_manifest,control_revision,phase,revision) VALUES(?,?,?,?,?,?,?,'closed',1)",
      assignmentId, jobId, p.engagementId, assignment.scope_revision, assignment.deadline_at, assignment.task_manifest, assignment.control_revision,
    );
    if (binding) {
      await f.driver.run(
        "INSERT INTO eb_provider_job_bindings(job_id,engagement_id,authorization_ref,plan_revision,approval_body,rates_body,deadline_at) VALUES(?,?,?,?,?,?,?)",
        jobId, p.engagementId, binding.authorization_ref, binding.plan_revision, binding.approval_body, binding.rates_body, binding.deadline_at,
      );
    }
    if (account) {
      await f.driver.run(
        "INSERT INTO eb_provider_budget_accounts(engagement_id,account_id,parent_id,currency,token_limit,byte_limit,cost_limit_micros,reserved_tokens,reserved_bytes,reserved_cost_micros,consumed_tokens,consumed_bytes,consumed_cost_micros,overdrawn,revision) VALUES(?,?,?,?,?,?,?,0,0,0,0,0,0,0,0)",
        p.engagementId, `job:${jobId}`, account.parent_id, account.currency, account.token_limit, account.byte_limit, account.cost_limit_micros,
      );
    }
  }
}

async function seedBoard(f: any, p: any, assetIds: string[], count: number) {
  const items = Array.from({ length: count }, (_, i) => ({
    id: `obs-${i}`,
    kind: "observation",
    text: `历史观察 ${i}：` + "仅合成事实不构成结论".repeat(10),
    assetRefs: [assetIds[i % assetIds.length]],
    condition: "匿名",
    confidence: "unknown",
    sourceRefs: [{ ref: `artifact:obs-${i}`, hash: digest(`obs-${i}`), watermark: 1, visibility: "shared", assignmentId: null }],
    supersedes: [],
    visibility: "shared",
    assignmentId: null,
  }));
  await f.driver.run(
    "INSERT INTO eb_boards(engagement_id,scope_id,assignment_id,execution_generation,revision,processed_watermark,items,freshness,gap_refs,tokenizer_digest) VALUES(?,?,NULL,1,1,?,?,'current','[]',?)",
    p.engagementId, "折叠板", count, JSON.stringify(items), digest({ revision: "board/1", meter: "utf8-bytes" }),
  );
}

async function rounds(f: any, p: any, auth: any, n: number) {
  for (let i = 0; i < n; i++) {
    await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId,
      mode: "create",
      requestId: uuidv7(),
      processingAuthorizationRef: auth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
      limit: 200,
    });
  }
}

async function foldProvider(f: any, p: any, execution: any, group: any) {
  const { join } = await import("node:path");
  const { uploadEbArtifact } = await import("../../core/test/helpers/ez-buddy.mjs");
  const providerAttemptId = uuidv7();
  const approval = p.plan.plan.providerApproval;
  const requestDigest = digest({ fold: group.groupKey, sourceDigest: group.sourceDigest });
  const reserve = { tokens: 10, bytes: 100, costMicros: 1 };
  await f.dispatch("eb.provider.begin", p.host, {
    engagementId: p.engagementId,
    requestId: `provider:${providerAttemptId}`,
    providerAttemptId,
    jobId: execution.jobId,
    runId: execution.fence.runId,
    attemptId: execution.fence.attemptId,
    generation: execution.fence.generation,
    managerEpoch: execution.fence.managerEpoch,
    requestDigest,
    modelDigest: approval.modelDigest,
    approvalRef: approval.approvalRef,
    rateVersion: approval.rateVersion,
    currency: approval.currency,
    deadlineAt: execution.input.deadlineAt,
    reserve,
    purpose: "state_fold",
  });
  const summaryText = `冷块摘要 ${group.groupKey}：${group.sourceNodeIds.length} 个合成源节点。`;
  const terminalDigest = digest({ summaryText });
  const usage = {
    tokens: 1, inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    bytes: 1, costMicros: 1, tokenSource: "provider", byteSource: "transport", costSource: "approved_rate",
    rateVersion: approval.rateVersion, currency: approval.currency,
  };
  const session = `折叠用量-${providerAttemptId}`;
  await f.dispatch("artifact.session.bind", p.host, {
    engagement_id: p.engagementId,
    session_id: session,
    root: f.engagementSessionRoot(p.engagementId, session),
    mode: "host-session",
  });
  const artifact = await uploadEbArtifact(
    { ...f, engagementId: p.engagementId },
    session,
    JSON.stringify({
      version: "eb.provider.usage/2",
      engagementId: p.engagementId,
      providerAttemptId,
      requestDigest,
      modelDigest: approval.modelDigest,
      fence: execution.fence,
      outcome: "completed",
      terminalDigest,
      usage,
    }),
    p.host,
  );
  await f.dispatch("eb.provider.settle", p.host, {
    engagementId: p.engagementId,
    requestId: `provider:settle:${providerAttemptId}`,
    providerAttemptId,
    expectedRevision: 0,
    usage: { ...usage, evidenceRef: artifact.content_ref },
    outcome: "completed",
    terminalDigest,
  });
  return {
    summaryId: uuidv7(),
    summaryText,
    recoveryEntries: [`eb.state.fold.expand ${group.groupKey}`],
    limitations: ["合成摘要"],
    providerAttemptId,
  };
}

test("advisoryBrief 排除 semanticDigest 防自唤醒，同时纳入 snapshotDigest 并保留在冻结 header", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 1, 2, { promptDigest: digest(PLANNER_SYSTEM) });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });

    // 未携带 advisoryBrief 时 header 不得出现该键，保证旧快照摘要 100% 兼容。
    const plainSnapshot = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId,
      mode: "create",
      requestId: uuidv7(),
      processingAuthorizationRef: auth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
      limit: 50,
    });
    expect("advisoryBrief" in plainSnapshot.header).toBe(false);

    const briefA = makeAdvisoryBrief("{\"hotspots\":[\"/api/a\"],\"note\":\"第一轮态势\"}");
    const briefB = makeAdvisoryBrief("{\"hotspots\":[\"/api/b\"],\"note\":\"第二轮态势\"}");

    const tick1 = await f.dispatch("eb.planner.tick", p.host, {
      version: "eb.planner.tick/1",
      engagementId: p.engagementId,
      requestId: uuidv7(),
      managerEpoch: control.managerEpoch,
      recoveryIncarnation: control.recoveryIncarnation,
      executionGeneration: control.executionGeneration,
      processingAuthorizationRef: auth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
      advisoryBrief: briefA,
    });
    expect(tick1.outcome).toBe("queued");

    const snap1 = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId,
      mode: "read",
      snapshotId: tick1.snapshotId,
      snapshotDigest: tick1.snapshotDigest,
      limit: 50,
    });
    expect(snap1.header.advisoryBrief).toEqual(briefA);

    // 模拟首个 planner 任务完成并释放 pending_job_id 与调度冷却，使第二次 tick 真正创建新快照并比对 semanticDigest。
    await f.driver.run("UPDATE eb_jobs SET status='completed',active_run_ref=NULL WHERE job_id=?", tick1.jobId);
    await f.driver.run(
      "UPDATE eb_planner_schedule SET pending_job_id=NULL,next_tick_at='1970-01-01T00:00:00.000Z',lease_until='1970-01-01T00:00:00.000Z' WHERE engagement_id=?",
      p.engagementId,
    );

    const snap2 = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId,
      mode: "create",
      requestId: uuidv7(),
      processingAuthorizationRef: auth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
      limit: 50,
      advisoryBrief: briefB,
    });
    expect(snap2.header.advisoryBrief).toEqual(briefB);
    expect(snap2.header.snapshotDigest).not.toBe(snap1.header.snapshotDigest);
    expect(snap2.header.semanticDigest).toBe(snap1.header.semanticDigest);

    // 仅变更 advisoryBrief 的第二次 tick 不应自唤醒新 Planner 任务，必须命中 existing。
    const tick2 = await f.dispatch("eb.planner.tick", p.host, {
      version: "eb.planner.tick/1",
      engagementId: p.engagementId,
      requestId: uuidv7(),
      managerEpoch: control.managerEpoch,
      recoveryIncarnation: control.recoveryIncarnation,
      executionGeneration: control.executionGeneration,
      processingAuthorizationRef: auth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
      advisoryBrief: briefB,
    });
    expect(tick2.outcome).toBe("existing");
    expect(tick2.jobId).toBe(tick1.jobId);
    expect(tick2.semanticDigest).toBe(tick1.semanticDigest);
  });
});

test("超过 6144 UTF-8 字节或摘要不匹配的 advisoryBrief 被严格合同拒绝", async () => {
  await withEbAuthority(async (f: any) => {
    const p = await preparePlannerWorkbench(f, 1, 2, { promptDigest: digest(PLANNER_SYSTEM) });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });

    const baseTick = {
      version: "eb.planner.tick/1",
      engagementId: p.engagementId,
      managerEpoch: control.managerEpoch,
      recoveryIncarnation: control.recoveryIncarnation,
      executionGeneration: control.executionGeneration,
      processingAuthorizationRef: auth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
    };

    expect(ADVISORY_BRIEF_MAX_BYTES).toBe(6144);
    // 多字节 UTF-8 超限：2049 个汉字 UTF-16 length=2049 <= 6144，但 UTF-8 字节=6147 > 6144。
    const multiByteTooBig = "中".repeat(2049);
    expect(multiByteTooBig.length).toBeLessThan(ADVISORY_BRIEF_MAX_BYTES);
    expect(utf8Bytes(multiByteTooBig)).toBe(ADVISORY_BRIEF_MAX_BYTES + 3);
    await expect(
      f.dispatch("eb.planner.tick", p.host, {
        ...baseTick,
        requestId: uuidv7(),
        advisoryBrief: makeAdvisoryBrief(multiByteTooBig),
      }),
    ).rejects.toMatchObject({ code: "validation_error" });

    // ASCII 超限：6145 字节 > 6144。
    const asciiTooBig = "a".repeat(ADVISORY_BRIEF_MAX_BYTES + 1);
    await expect(
      f.dispatch("eb.planner.tick", p.host, {
        ...baseTick,
        requestId: uuidv7(),
        advisoryBrief: makeAdvisoryBrief(asciiTooBig),
      }),
    ).rejects.toMatchObject({ code: "validation_error" });

    // maxBytes 声明超限。
    await expect(
      f.dispatch("eb.planner.tick", p.host, {
        ...baseTick,
        requestId: uuidv7(),
        advisoryBrief: makeAdvisoryBrief("ok", ADVISORY_BRIEF_MAX_BYTES + 1),
      }),
    ).rejects.toMatchObject({ code: "validation_error" });

    // 正文超过自身声明的 maxBytes。
    await expect(
      f.dispatch("eb.planner.tick", p.host, {
        ...baseTick,
        requestId: uuidv7(),
        advisoryBrief: makeAdvisoryBrief("abcdef", 4),
      }),
    ).rejects.toMatchObject({ code: "validation_error" });

    // 摘要不匹配。
    await expect(
      f.dispatch("eb.planner.tick", p.host, {
        ...baseTick,
        requestId: uuidv7(),
        advisoryBrief: { digest: `sha256:${"0".repeat(64)}`, maxBytes: ADVISORY_BRIEF_MAX_BYTES, content: "tampered" },
      }),
    ).rejects.toMatchObject({ code: "validation_error" });

    // eb.planner.snapshot 直接传入超限 advisoryBrief 同样被拒绝。
    await expect(
      f.dispatch("eb.planner.snapshot", p.host, {
        engagementId: p.engagementId,
        mode: "create",
        requestId: uuidv7(),
        processingAuthorizationRef: auth.processingAuthorizationRef,
        policyDigest: p.authorizationInput.policyDigest,
        limit: 50,
        advisoryBrief: makeAdvisoryBrief(multiByteTooBig),
      }),
    ).rejects.toMatchObject({ code: "validation_error" });

    // eb.planner.snapshot mode=read 禁止携带 advisoryBrief。
    await expect(
      f.dispatch("eb.planner.snapshot", p.host, {
        engagementId: p.engagementId,
        mode: "read",
        snapshotId: uuidv7(),
        snapshotDigest: `sha256:${"0".repeat(64)}`,
        limit: 50,
        advisoryBrief: makeAdvisoryBrief("ok"),
      }),
    ).rejects.toMatchObject({ code: "validation_error" });
  });
});

test("命中 state-fold 封板时 seal.prompt 仍包含 advisoryBrief 且与 planner-decision 逐字校验一致", async () => {
  await withEbAuthority(async (f: any) => {
    // test_item 必留（携带全部适用资产标识）：54 个资产使必留区仍低于 48 KiB，保持紧凑封板路径。
    const p = await preparePlannerWorkbench(f, 2, 8, { assetCount: 54, promptDigest: digest(PLANNER_SYSTEM) });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const coldAssets = p.assets.assets.slice(2).map((a: any) => a.assetId);
    await seedClosed(f, p, 54);
    await seedBoard(f, p, coldAssets, 200);
    await rounds(f, p, auth, 5);

    const brief = makeAdvisoryBrief("{\"capec\":[\"CAPEC-66\"],\"hotspots\":[\"/vulnerabilities/sqli/\"]}");
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const queued = await f.dispatch("eb.planner.tick", p.host, {
      version: "eb.planner.tick/1",
      engagementId: p.engagementId,
      requestId: uuidv7(),
      managerEpoch: control.managerEpoch,
      recoveryIncarnation: control.recoveryIncarnation,
      executionGeneration: control.executionGeneration,
      processingAuthorizationRef: auth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
      advisoryBrief: brief,
    });
    expect(queued.outcome).toBe("queued");

    const { request, messages } = await prepareDecisionFor(
      f,
      p,
      "hold",
      {
        compact: true,
        afterClaim: async (f: any, p: any, execution: any) => {
          const pending = await f.dispatch("eb.state.fold.plan", p.host, {
            version: "eb.state.fold.plan/1",
            engagementId: p.engagementId,
            requestId: uuidv7(),
          });
          const groups = [];
          for (const group of pending.pendingGroups) groups.push({ ...group, ...(await foldProvider(f, p, execution, group)) });
          await f.dispatch("eb.state.fold.commit", p.host, {
            version: "eb.state.fold.commit/1",
            engagementId: p.engagementId,
            requestId: uuidv7(),
            planningRound: pending.planningRound,
            mode: pending.mode,
            policyVersion: pending.policy.version,
            jobId: execution.jobId,
            fence: execution.fence,
            groups,
          });
        },
      },
      queued,
    );

    const sealRow = await f.driver.get(
      "SELECT status,prompt FROM eb_state_fold_seals WHERE engagement_id=? AND snapshot_id=?",
      p.engagementId,
      queued.snapshotId,
    );
    expect(sealRow.status).toBe("sealed");
    expect(typeof sealRow.prompt).toBe("string");
    expect(utf8Bytes(sealRow.prompt)).toBeLessThanOrEqual(48 * 1024);

    // seal.prompt 必须完整保留 advisoryBrief 且与 eb.planner.commit 的 user 消息逐字一致。
    const compact = JSON.parse(sealRow.prompt);
    expect(compact.version).toBe("eb.planner.model-input/3");
    expect(compact.snapshot.header.advisoryBrief).toEqual(brief);
    expect(messages[1].content[0].text).toBe(sealRow.prompt);

    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.kind).toBe("hold");
    expect(receipt.decisionId).toBeString();
  });
});
