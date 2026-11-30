import { expect, test } from "bun:test";
import { digest, uuidv7 } from "@taric/core";
import { prepareEbReport, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];

const hostSections = {
  scope: { scopeRevision: "scope-1", assignmentId: "assignment-1", acceptanceCriteria: ["只访问回环目标"] },
  undigestedLeads: [{ leadId: "lead-1", recoveryEntry: "history:1" }],
};
const summarySections = (host = hostSections) => ({
  scope: host.scope,
  confirmedFacts: [],
  undigestedLeads: host.undigestedLeads,
  authSession: {},
  negativeResults: [],
  unpersistedObservations: [],
  currentPosition: {},
  nextActions: [],
});

async function session(f: Fixture) {
  const report = await prepareEbReport(f);
  const opened = await f.dispatch("eb.history.session.open", f.host, {
    engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, fence: report.execution.fence,
  });
  return { report, opened };
}

async function append(f: Fixture, sessionId: string, sequence: number, previousHash: string | null, event: unknown, principal: Parameters<typeof f.dispatch>[1] | undefined = undefined) {
  return f.dispatch("eb.history.append", principal ?? f.host, {
    engagementId: f.engagementId, requestId: uuidv7(), sessionId, branchId: "main", sequence, previousHash, event: event as never,
  });
}

test("session open and frontier expose the raw barrier without gaps", async () => {
  await withEbAuthority(async f => {
    const { report, opened } = await session(f);
    expect(opened).toMatchObject({ sessionId: report.sessionId, branchId: "main", activeBranch: "main", revision: 0, sourceWatermark: 0, state: "open" });
    const frontier = await f.dispatch("eb.history.frontier", f.host, { engagementId: f.engagementId, sessionId: report.sessionId, branchId: "main" });
    expect(frontier).toMatchObject({ durableThrough: 0, durableHead: null, activeBranch: "main", gaps: [], incomplete: false });
  });
});

test("prepare refuses a raw history gap before any summary work", async () => {
  await withEbAuthority(async f => {
    const { report } = await session(f);
    const gap = await append(f, report.sessionId, 2, `sha256:${"a".repeat(64)}`, { type: "message_end", message: { role: "user", content: [], timestamp: 1 } }, f.host);
    await expect(f.dispatch("eb.context.prepare", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, operationId: uuidv7(), fence: report.execution.fence,
      baseRevision: 0, retainFromEventId: gap.ref, throughSequence: 2, hostSections,
    })).rejects.toMatchObject({ code: "history_ingest_gap" });
  });
});

test("prepare refuses a cut between assistant toolCall and toolResult", async () => {
  await withEbAuthority(async f => {
    const { report } = await session(f);
    const first = await append(f, report.sessionId, 1, null, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "开始" }], timestamp: 1 } }, f.host);
    const second = await append(f, report.sessionId, 2, first.hash, { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "http-request", arguments: {} }], timestamp: 2 } }, f.host);
    const third = await append(f, report.sessionId, 3, second.hash, { type: "message_end", message: { role: "toolResult", toolCallId: "call-1", content: [], timestamp: 3 } }, f.host);
    await expect(f.dispatch("eb.context.prepare", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, operationId: uuidv7(), fence: report.execution.fence,
      baseRevision: 0, retainFromEventId: third.ref, throughSequence: 3, hostSections,
    })).rejects.toMatchObject({ code: "invalid_compaction_boundary" });
  });
});

test("prepare refuses a cut between a multi-call assistant and its later toolResult", async () => {
  await withEbAuthority(async f => {
    const { report } = await session(f);
    const first = await append(f, report.sessionId, 1, null, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "开始" }], timestamp: 1 } }, f.host);
    const second = await append(f, report.sessionId, 2, first.hash, { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", id: "c1" }, { type: "toolCall", id: "c2" }], timestamp: 2 } }, f.host);
    const third = await append(f, report.sessionId, 3, second.hash, { type: "message_end", message: { role: "toolResult", toolCallId: "c1", content: [], timestamp: 3 } }, f.host);
    const fourth = await append(f, report.sessionId, 4, third.hash, { type: "message_end", message: { role: "toolResult", toolCallId: "c2", content: [], timestamp: 4 } }, f.host);
    await expect(f.dispatch("eb.context.prepare", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, operationId: uuidv7(), fence: report.execution.fence,
      baseRevision: 0, retainFromEventId: fourth.ref, throughSequence: 4, hostSections,
    })).rejects.toMatchObject({ code: "invalid_compaction_boundary" });
  });
});

test("prepare is idempotent and records host-bound original event lineage", async () => {
  await withEbAuthority(async f => {
    const { report } = await session(f);
    const first = await append(f, report.sessionId, 1, null, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "开始" }], timestamp: 1 } }, f.host);
    const second = await append(f, report.sessionId, 2, first.hash, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "继续" }], timestamp: 2 } }, f.host);
    const operationId = uuidv7(), requestId = uuidv7();
    const request = { engagementId: f.engagementId, requestId, sessionId: report.sessionId, operationId, fence: report.execution.fence, baseRevision: 0, retainFromEventId: second.ref, throughSequence: 2, hostSections };
    const prepared = await f.dispatch("eb.context.prepare", f.host, request);
    expect(prepared).toMatchObject({ state: "prepared", originalEventIds: [first.ref, second.ref], retainedEventIds: [second.ref], discardedEventIds: [first.ref] });
    expect(await f.dispatch("eb.context.prepare", f.host, request)).toEqual(prepared);
  });
});

test("summary record preserves host sections and rejects a model rewrite", async () => {
  await withEbAuthority(async f => {
    const { report } = await session(f);
    const first = await append(f, report.sessionId, 1, null, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "开始" }], timestamp: 1 } }, f.host);
    const second = await append(f, report.sessionId, 2, first.hash, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "继续" }], timestamp: 2 } }, f.host);
    const prepared = await f.dispatch("eb.context.prepare", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, operationId: uuidv7(), fence: report.execution.fence,
      baseRevision: 0, retainFromEventId: second.ref, throughSequence: 2, hostSections,
    });
    const summaryManifestId = uuidv7();
    const request = { engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, operationId: prepared.operationId, summaryManifestId, fence: report.execution.fence, summary: { version: "ez-summary-manifest/1", sections: summarySections(), discardedPolicy: { retainFromEventId: second.ref }, originalEventIds: prepared.originalEventIds } };
    const recorded = await f.dispatch("eb.context.summary.record", f.host, request);
    expect(recorded).toMatchObject({ state: "summary_generated", summaryManifestId });
    await expect(f.dispatch("eb.context.summary.record", f.host, { ...request, requestId: uuidv7(), summary: { ...request.summary, sections: { ...summarySections(), scope: { scopeRevision: "forged" } } } })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("commit CAS installs one revision and keeps the committed fact after abort", async () => {
  await withEbAuthority(async f => {
    const { report } = await session(f);
    const first = await append(f, report.sessionId, 1, null, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "开始" }], timestamp: 1 } }, f.host);
    const second = await append(f, report.sessionId, 2, first.hash, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "继续" }], timestamp: 2 } }, f.host);
    const prepared = await f.dispatch("eb.context.prepare", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, operationId: uuidv7(), fence: report.execution.fence,
      baseRevision: 0, retainFromEventId: second.ref, throughSequence: 2, hostSections,
    });
    const summaryManifestId = uuidv7();
    await f.dispatch("eb.context.summary.record", f.host, {
      engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, operationId: prepared.operationId, summaryManifestId,
      fence: report.execution.fence,
      summary: { version: "ez-summary-manifest/1", sections: summarySections(), discardedPolicy: { retainFromEventId: second.ref }, originalEventIds: prepared.originalEventIds },
    });
    const messages = [{ role: "system", content: [], timestamp: 1 }, { role: "user", content: [{ type: "text", text: "开始" }], timestamp: 1 }];
    const request = { engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, operationId: prepared.operationId, fence: report.execution.fence, baseRevision: 0, summaryManifestId, context: { messages, digest: digest(messages), sourceWatermark: 2, summaryManifestId, originalEventIds: prepared.originalEventIds } };
    const committed = await f.dispatch("eb.context.commit", f.host, request);
    expect(committed).toMatchObject({ revision: 1, sourceWatermark: 2, summaryManifestId, originalEventIds: prepared.originalEventIds });
    expect(await f.dispatch("eb.context.commit", f.host, request)).toEqual(committed);
    await expect(f.dispatch("eb.context.abort", f.host, { engagementId: f.engagementId, requestId: uuidv7(), sessionId: report.sessionId, operationId: prepared.operationId, reason: "late" })).rejects.toMatchObject({ code: "conflict" });
    expect(await f.dispatch("eb.context.operation.get", f.host, { engagementId: f.engagementId, sessionId: report.sessionId, operationId: prepared.operationId })).toMatchObject({ state: "committed", contextRevision: 1 });
    const recovery = await f.dispatch("eb.context.recovery.list", f.host, { engagementId: f.engagementId, sessionId: report.sessionId });
    expect(recovery.operations).toHaveLength(1);
    expect(recovery.operations[0]).toMatchObject({ state: "committed", contextRevision: 1 });
  });
});

async function liveSolver(f: Fixture) {
  const p = await (await import("./ez-buddy-engagement-coverage.test.ts")).prepareWorkbench(f);
  const projection = await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
  await f.dispatch("eb.engagement.activate", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: projection.revision, expectedSlotRevision: 0 });
  f.setClock(new Date(Date.parse(p.plan.plan.budgets.deadlineAt) - 1000).toISOString());
  const activated = await f.dispatch("eb.authority.activate", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: 0, supervisorIncarnation: "主机一:启动一:监管一", recoveryIncarnation: "恢复一", approvedBuildDigest: "sha256:dcc87e5dbd822de845876e7f096548e2aecd538a971c881af172b64cad7cca28" });
  const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
  const authorized = await f.dispatch("eb.processing.authorize", p.actor, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["solver"], sourceRefs: [], expiresAt: p.plan.plan.budgets.deadlineAt, budget, policyDigest: `sha256:${"a".repeat(64)}`, approvalRef: "测试批准模型" });
  const assignment = await f.dispatch("eb.assignment.create", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: activated.revision, taskManifest: { title: "额度测试", objective: "固定计划用量", acceptanceCriteria: ["记账"], coverageManifestRef: projection.manifestRef, coverageCellRefs: projection.bindings.map(cell => cell.cellId), credentialRefs: [], sourceRefs: [p.artifact.content_ref] }, scopeRevision: p.scope.scope.scopeRevision, deadlineAt: p.plan.plan.budgets.deadlineAt, budget, processingAuthorizationRef: authorized.processingAuthorizationRef });
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
  return { ...p, assignment, execution };
}



