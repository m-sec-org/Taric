import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createPrincipal, digest, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecisionFor, prepareQueuedDecision } from "./helpers/planner-decision.js";
import { collectPlannerPages } from "./helpers/planner.js";
import { prepareEbReport, uploadEbArtifact, claimEbStop, ackEbEffect } from "../../core/test/helpers/ez-buddy.mjs";

const sha = (hex: string) => `sha256:${hex}`;
const SUMMARY_HASH = sha("b".repeat(64));
const rawSha = (value: string) => sha(createHash("sha256").update(value).digest("hex"));

/** 规范定义的连续链摘要：chain(k) = sha256(prevChain + ":" + digest_k)，首版 prevChain 为空串。 */
const chainDigest = (prevChain: string, valueDigest: string) => rawSha(`${prevChain}:${valueDigest}`);

/** 新一轮规划：授权 -> tick -> 返回可领取的规划作业。 */
async function tickPlanner(f: any, p: any) {
  // 上一轮规划留有退避：只把时钟向前推进到下一次到期之后（绝不倒退到范围窗口之外）
  const schedule = await f.driver.get("SELECT next_tick_at FROM eb_planner_schedule WHERE engagement_id=?", p.engagementId);
  if (schedule?.next_tick_at) {
    const due = Date.parse(schedule.next_tick_at);
    if (Number.isFinite(due) && due > Date.parse(await f.driver.now())) f.setClock(new Date(due + 1000).toISOString());
  }
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  const current = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const queued = await f.dispatch("eb.planner.tick", p.host, {
    version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: current.managerEpoch,
    recoveryIncarnation: current.recoveryIncarnation, executionGeneration: current.executionGeneration,
    processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest,
  });
  if (queued.outcome === "hold") throw new Error(`规划器未产生快照：${queued.reason}`);
  return queued;
}

/** 规划运行提交后补记物理停止证明（真实宿主在提交后收口运行）。 */
async function closePlannerRun(pf: any, request: any) {
  const stop = await claimEbStop(pf, { execution: request.execution });
  await ackEbEffect(pf, stop.target, stop.claim, { state: "unbound" }, "absent");
}

/**
 * 真实可分支的前身：Planner 正式 dispatch 的 Solver 分派 -> 报告受理（run-bound 会话标识含 ':' 与 '-'，分派进入 awaiting_planner）
 * -> 在该会话上安装两版上下文修订 -> 登记已提交脱敏摘要。分支只发生在前身运行已结案之后。
 */
async function forkableWorkbench(f: any) {
  const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2, assetCount: 1 });
  const pf = { ...f, engagementId: p.engagementId, host: p.host };
  const { request } = await prepareDecisionFor(f, p, "dispatch", {}, queued);
  const receipt = await f.dispatch("eb.planner.commit", p.host, request);
  expect(receipt.kind).toBe("dispatch");
  await closePlannerRun(pf, request);
  const target = receipt.effect.assignments[0];
  const assignment = await f.dispatch("eb.assignment.query", p.host, { engagementId: p.engagementId, assignmentId: target.assignmentId });
  // 只受理前身报告（不派发审核分片，避免在途审核执行让规划器 hold）
  const report = await prepareEbReport(pf, { assignment });
  const evidence = await uploadEbArtifact(pf, report.sessionId, "前身报告证据正文", report.host, { chunkBytes: 4 });
  let previousHash: string | null = null;
  for (let sequence = 1; sequence <= 4; sequence += 1) {
    const appended = await f.dispatch("eb.history.append", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main", sequence, previousHash, event: { 内容: `前身历史${sequence}` } });
    previousHash = appended.hash;
  }
  const content = {
    ...report.content,
    checklistResults: [{ itemId: "criterion:1", conclusion: "已验证", evidenceRefs: [evidence.content_ref] }],
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
  };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await f.dispatch("eb.report.accept", report.host, { ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: digest(content) });
  // 物理停止证明收口前身运行（否则规划器以 unresolved_execution hold）
  const stop = await claimEbStop(pf, { execution: report.execution }, accepted.stopEffectId);
  await ackEbEffect(pf, stop.target, stop.claim, { state: "unbound" }, "absent");
  const sessionId = report.sessionId;
  const messages = [{ role: "system", content: "脱敏前的系统提示", timestamp: 0 }];
  const messages2 = [...messages, { role: "user", content: "复查请求正文", timestamp: 1 }];
  await f.dispatch("eb.context.install", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, expectedRevision: 0, sourceWatermark: 4, messages });
  await f.dispatch("eb.context.install", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, expectedRevision: 1, sourceWatermark: 4, messages: messages2 });
  const chain1 = chainDigest("", digest(messages));
  const chain2 = chainDigest(chain1, digest(messages2));
  return { p, pf, sessionId, assignmentId: String(target.assignmentId), messages, messages2, chain1, chain2 };
}

function adaptiveShard(p: any, forkSource: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    kind: "dispatch_adaptive", targets: [], reason: "检查点分支：基于已提交脱敏摘要复测",
    assetScope: [String(p.assets.assets[0].assetId)], directiveBrief: "检查点分支复测", sourceRefs: [], predecessorAssignmentIds: [],
    priorEvidenceRefs: [], contextIds: [], budget: { tokens: 200, bytes: 2000, costMicros: 2000 }, ...overrides, forkSource,
  };
}

const validFork = (w: Awaited<ReturnType<typeof forkableWorkbench>>) => ({
  predecessorAssignmentId: w.assignmentId, predecessorRosterName: "solver-parent", contextRevisionRef: `${w.sessionId}:2`,
  contextHeadHash: w.chain2, historyWatermark: 2, redactedSummaryRef: SUMMARY_HASH, redacted: true, forkDepth: 1,
});

async function registerSummary(f: any, p: any, w: Awaited<ReturnType<typeof forkableWorkbench>>, overrides: Record<string, unknown> = {}) {
  return f.dispatch("eb.evidence.ref.register", p.host, {
    engagementId: p.engagementId, requestId: `summary:${uuidv7()}`, sessionId: w.sessionId, contentHash: SUMMARY_HASH,
    artifactRef: `${p.engagementId}/${w.sessionId}/${SUMMARY_HASH}`, kind: "context_summary", ...overrides,
  });
}

test("eb.evidence.ref.register 登记已提交脱敏摘要（幂等），history_summary 投影有界 forkableSessions 且不输出任何 domain=history 条目", async () => {
  await withEbAuthority(async (f: any) => {
    const w = await forkableWorkbench(f);
    const registered = await registerSummary(f, w.p, w);
    expect(registered).toMatchObject({ engagementId: w.p.engagementId, sessionId: w.sessionId, contentHash: SUMMARY_HASH, kind: "context_summary", duplicate: false });
    // 同一请求号幂等；未绑定的会话与非法摘要格式拒绝
    expect(await f.dispatch("eb.evidence.ref.register", w.p.host, {
      engagementId: w.p.engagementId, requestId: registered.requestId, sessionId: w.sessionId, contentHash: SUMMARY_HASH,
      artifactRef: `${w.p.engagementId}/${w.sessionId}/${SUMMARY_HASH}`, kind: "context_summary",
    })).toMatchObject({ duplicate: true });
    await expect(registerSummary(f, w.p, w, { sessionId: "worker:unbound" })).rejects.toMatchObject({ code: "validation_error" });
    await expect(registerSummary(f, w.p, w, { contentHash: `${"0".repeat(8)}-0000-7000-8000-0000000000b1@v1` })).rejects.toMatchObject({ code: "validation_error" });

    const queued = await tickPlanner(f, w.p);
    const first = await f.dispatch("eb.planner.snapshot", w.p.host, { engagementId: w.p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 2 });
    const { items } = await collectPlannerPages(f, w.p, first);
    expect(items.filter((item: any) => item.domain === "history")).toHaveLength(0);
    const summary = items.find((item: any) => item.domain === "history_summary");
    expect(summary.value.forkableSessions).toEqual([
      { sessionId: w.sessionId, assignmentId: w.assignmentId, contextRevisionRef: `${w.sessionId}:2`, contextHeadHash: w.chain2, redactedSummaryRef: SUMMARY_HASH },
    ]);
    // 未登记摘要的会话（规划器自身会话）不进入可分支集合
    expect(summary.value.forkableSessions.every((entry: any) => !entry.sessionId.startsWith("规划模型"))).toBe(true);

    // 真实分支：五项全部通过，dispatch_adaptive 创建子分派并冻结 forkSource
    const { request } = await prepareDecisionFor(f, w.p, "dispatch_adaptive", { content: adaptiveShard(w.p, validFork(w)) }, queued);
    const receipt = await f.dispatch("eb.planner.commit", w.p.host, request);
    expect(receipt.kind).toBe("dispatch_adaptive");
    await closePlannerRun(w.pf, request);
    const child = await f.driver.get("SELECT task_manifest FROM eb_assignments WHERE engagement_id=? AND assignment_id=?", w.p.engagementId, receipt.effect.assignmentId);
    expect(JSON.parse(child.task_manifest).forkSource).toMatchObject({ predecessorAssignmentId: w.assignmentId, contextRevisionRef: `${w.sessionId}:2`, contextHeadHash: w.chain2, redactedSummaryRef: SUMMARY_HASH, redacted: true, forkDepth: 1 });
  });
});

test("ContextForkSource 五项 fail-closed：错误项目、未绑定会话或错误链摘要、未登记摘要、深度越界、资产越界各自被拒绝", async () => {
  // 每个拒绝模式都在独立项目的完整规划执行上提交（规划提交必须与模型原输入一致，且一个规划作业只承接一次决定）
  // 每个尝试使用独立 Authority 夹具（单租户只允许一个活动项目）
  const attempt = async (mutate: (w: Awaited<ReturnType<typeof forkableWorkbench>>, base: Record<string, unknown>) => { forkSource: Record<string, unknown>; overrides?: Record<string, unknown> }, prepare?: (f: any, w: Awaited<ReturnType<typeof forkableWorkbench>>) => Promise<void>) => {
    let outcome: { ok: true; value: unknown } | { ok: false; error: { code?: unknown; message?: unknown } } | undefined;
    await withEbAuthority(async (f: any) => {
      const w = await forkableWorkbench(f);
      await registerSummary(f, w.p, w);
      await prepare?.(f, w);
      const { forkSource, overrides } = mutate(w, validFork(w));
      const queued = await tickPlanner(f, w.p);
      const { request } = await prepareDecisionFor(f, w.p, "dispatch_adaptive", { content: adaptiveShard(w.p, forkSource, overrides) }, queued);
      const result = await f.dispatch("eb.planner.commit", w.p.host, request).then(
        (value: unknown) => ({ ok: true as const, value }),
        (error: { code?: unknown; message?: unknown }) => ({ ok: false as const, error }),
      );
      await closePlannerRun(w.pf, request);
      // 被拒绝的提交不留下子分派；通过的提交恰好创建一个子分派
      expect(await f.driver.all("SELECT a.assignment_id FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.engagement_id=? AND j.kind='solver'", w.p.engagementId)).toHaveLength(result.ok ? 2 : 1);
      outcome = result;
    });
    if (!outcome) throw new Error("夹具未执行");
    return outcome;
  };
  const forkOf = (patch: Record<string, unknown>) => (_w: unknown, base: Record<string, unknown>) => ({ forkSource: { ...base, ...patch } });
  const rejected = async (mutate: Parameters<typeof attempt>[0], code: string, message?: string, prepare?: Parameters<typeof attempt>[1]) => {
    const result = await attempt(mutate, prepare);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected rejection");
    expect(result.error).toMatchObject({ code, ...(message ? { message: expect.stringContaining(message) } : {}) });
  };

  // ① 前身分派不属于当前项目
  await rejected(forkOf({ predecessorAssignmentId: uuidv7() }), "authorization_error", "前置分派不存在或不属于当前项目");
  // ② 前身分派没有绑定该会话的真实 work_run；链摘要与 contextRevisionRef 处的连续链不符
  await rejected(forkOf({ contextRevisionRef: "worker:other:2" }), "authorization_error", "work_run");
  await rejected(forkOf({ contextHeadHash: sha("a".repeat(64)) }), "authorization_error", "链摘要");
  await rejected((w, base) => ({ forkSource: { ...base, contextRevisionRef: `${w.sessionId}:7` } }), "authorization_error");
  await rejected(forkOf({ contextRevisionRef: "2" }), "validation_error", "contextRevisionRef");
  // ③ 脱敏摘要尚未登记；登记在其他会话下的摘要也不算（必须属于被分支会话）
  await rejected(forkOf({ redactedSummaryRef: sha("c".repeat(64)) }), "conflict", "尚未登记");
  const foreignSummary = sha("d".repeat(64));
  await rejected(forkOf({ redactedSummaryRef: foreignSummary }), "conflict", "被分支会话", async (f, w) => {
    await f.driver.run("INSERT INTO eb_committed_evidence_refs(engagement_id,session_id,content_hash,artifact_ref,kind,created_at) VALUES(?,?,?,?,?,?)", w.p.engagementId, "worker:foreign", foreignSummary, `${w.p.engagementId}/worker:foreign/${foreignSummary}`, "context_summary", new Date().toISOString());
  });
  // ④ 无分支前身的 forkDepth 必须为 1；深度 4 由合同拒绝
  await rejected(forkOf({ forkDepth: 2 }), "validation_error", "forkDepth");
  await rejected(forkOf({ forkDepth: 4 }), "validation_error");
  // ⑤ 子任务资产不在当前范围
  await rejected((_w, base) => ({ forkSource: base, overrides: { assetScope: [uuidv7()] } }), "authorization_error");
  // 对照：五项全部通过的真实分支创建子分派
  expect((await attempt((_w, base) => ({ forkSource: base }))).ok).toBe(true);
});

test("上下文修订链摘要按规范确定性连续计算并持久化到 eb_context_revisions.chain_digest", async () => {
  await withEbAuthority(async (f: any) => {
    const w = await forkableWorkbench(f);
    const rows = await f.driver.all("SELECT revision,chain_digest FROM eb_context_revisions WHERE engagement_id=? AND session_id=? ORDER BY revision", w.p.engagementId, w.sessionId);
    expect(rows).toEqual([{ revision: 1, chain_digest: w.chain1 }, { revision: 2, chain_digest: w.chain2 }]);
    expect(w.chain1).not.toBe(w.chain2);
  });
});
