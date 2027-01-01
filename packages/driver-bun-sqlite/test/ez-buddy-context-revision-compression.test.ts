import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_VERSION } from "@taric/schemas";
import {
  AUTHORITY_SQL_INITIAL_METADATA,
  AUTHORITY_SQL_SCHEMA_VERSION,
  AUTHORITY_SQL_TABLES,
  decodeContextRevisionRow,
  digest,
  encodeContextRevisionBody,
  uuidv7,
} from "../../core/dist/index.js";
import { BunSqliteAuthorityDriver } from "../dist/index.js";
import { createEbAssignment, prepareEbReport, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecision } from "./helpers/planner-decision.js";

function buildTypical120KiBMessages(): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  let index = 0;
  while (Buffer.byteLength(JSON.stringify(messages), "utf8") < 120 * 1024) {
    index += 1;
    messages.push({
      role: index % 2 === 1 ? "assistant" : "toolResult",
      toolCallId: `call_${String(index).padStart(4, "0")}`,
      content: [
        {
          type: "text",
          text:
            `HTTP/1.1 200 OK\nContent-Type: application/json\nX-Request-Id: req-${index}\n\n` +
            `{"endpoint":"/api/v1/projects/${index % 7}/members","status":"ok","items":[` +
            `{"id":"m-${index}-1","role":"viewer","scope":["read:project","read:report"]},` +
            `{"id":"m-${index}-2","role":"auditor","scope":["read:project","read:evidence"]},` +
            `{"id":"m-${index}-3","role":"operator","scope":["read:project","write:note"]}]}\n` +
            `分析结论：第 ${index} 次探测响应结构与基线一致，未观察到跨项目越权字段回显，继续核查参数边界与会话失效策略。\n`,
        },
      ],
      timestamp: 1700000000000 + index * 1000,
    });
  }
  return messages;
}

function bindHostSession(f: any, sessionId: string) {
  return f.dispatch("artifact.session.bind", f.host, {
    engagement_id: f.engagementId,
    session_id: sessionId,
    root: `${f.sessionRoot()}/${sessionId}`,
    mode: "host-session",
  });
}

test("新旧压缩格式混合读取与 digest 恒等（覆盖 history.ts 与 planner-decision.ts 全部读取路径）", async () => {
  await withEbAuthority(async f => {
    await createEbAssignment(f);
    const sessionId = "混合编码会话";
    await bindHostSession(f, sessionId);
    const legacyMessages = [
      { role: "user", content: [{ type: "text", text: "旧版 identity 格式消息" }], timestamp: 10 },
      { role: "assistant", content: [{ type: "text", text: "旧版响应内容" }], timestamp: 11 },
    ];
    const legacyDigest = digest(legacyMessages);

    const appended = await f.dispatch("eb.history.append", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId,
      branchId: "main",
      sequence: 1,
      previousHash: null,
      event: { type: "message_end", message: legacyMessages[0] },
    });

    // 手工注入 storage_encoding='identity' 的历史旧行（修订 1）
    const legacyPayload = {
      sessionId,
      revision: 1,
      sourceWatermark: appended.watermark,
      digest: legacyDigest,
      messages: legacyMessages,
    };
    const legacyReqId = uuidv7();
    const legacyReq = {
      engagementId: f.engagementId,
      requestId: legacyReqId,
      sessionId,
      expectedRevision: 0,
      sourceWatermark: appended.watermark,
      messages: legacyMessages,
    };
    await f.driver.run(
      "INSERT INTO eb_context_revisions(engagement_id,session_id,revision,body,body_compressed,storage_encoding) VALUES(?,?,?,?,NULL,'identity')",
      f.engagementId,
      sessionId,
      1,
      JSON.stringify(legacyPayload),
    );
    await f.driver.run(
      "INSERT INTO eb_context_heads(engagement_id,session_id,revision) VALUES(?,?,1)",
      f.engagementId,
      sessionId,
    );
    await f.driver.run(
      "INSERT INTO eb_authority_requests(engagement_id,request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?,?)",
      f.engagementId,
      legacyReqId,
      "eb.context.install",
      `${f.host.role}:${f.host.id}`,
      digest(legacyReq),
      JSON.stringify({ sessionId, revision: 1, digest: legacyDigest, sourceWatermark: appended.watermark }),
    );

    // 路径 1：history.ts readContext 读取 identity 旧行
    const q1 = await f.dispatch("eb.context.query", f.host, { engagementId: f.engagementId, sessionId });
    expect(q1.messages).toEqual(legacyMessages);
    expect(q1.digest).toBe(legacyDigest);

    // 路径 2：history.ts hydrateContextInstallResult 读取 identity 旧行（4 键 compact 回执重放）
    const r1 = await f.dispatch("eb.context.install", f.host, legacyReq);
    expect(r1.messages).toEqual(legacyMessages);
    expect(r1.digest).toBe(legacyDigest);

    // 路径 3：history.ts installContext 同水位短路读取 identity 旧行
    const sc1 = await f.dispatch("eb.context.install", f.host, { ...legacyReq, requestId: uuidv7() });
    expect(sc1.messages).toEqual(legacyMessages);
    expect(sc1.digest).toBe(legacyDigest);

    // 写入 storage_encoding='gzip' 新行（修订 2）
    const gzipMessages = [
      ...legacyMessages,
      { role: "user", content: [{ type: "text", text: "新版 gzip 压缩格式消息".repeat(20) }], timestamp: 12 },
    ];
    const gzipDigest = digest(gzipMessages);
    const gzipReqId = uuidv7();
    const gzipReq = {
      engagementId: f.engagementId,
      requestId: gzipReqId,
      sessionId,
      expectedRevision: 1,
      sourceWatermark: appended.watermark,
      messages: gzipMessages,
    };
    const installed = await f.dispatch("eb.context.install", f.host, gzipReq);
    expect(installed.revision).toBe(2);
    expect(installed.digest).toBe(gzipDigest);
    expect(installed.messages).toEqual(gzipMessages);

    const rawGzipRow = await f.driver.get<{ body: string; body_compressed: Uint8Array | null; storage_encoding: string }>(
      "SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=2",
      f.engagementId,
      sessionId,
    );
    expect(rawGzipRow?.storage_encoding).toBe("gzip");
    expect(rawGzipRow?.body).toBe("");
    expect(rawGzipRow?.body_compressed).toBeTruthy();

    // 验证 history.ts 三处路径读取 gzip 新行一致
    const q2 = await f.dispatch("eb.context.query", f.host, { engagementId: f.engagementId, sessionId });
    expect(q2.messages).toEqual(gzipMessages);
    expect(q2.digest).toBe(gzipDigest);

    const r2 = await f.dispatch("eb.context.install", f.host, gzipReq);
    expect(r2.messages).toEqual(gzipMessages);
    expect(r2.digest).toBe(gzipDigest);

    const sc2 = await f.dispatch("eb.context.install", f.host, {
      ...gzipReq,
      requestId: uuidv7(),
      expectedRevision: 0,
    });
    expect(sc2.messages).toEqual(gzipMessages);
    expect(sc2.digest).toBe(gzipDigest);

  });

  // 验证 eb.context.commit 路径同样写入 gzip 压缩格式且可透明读回
  await withEbAuthority(async f => {
    const report = await prepareEbReport(f);
    await f.dispatch("eb.history.session.open", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId: report.sessionId,
      fence: report.execution.fence,
    });
    const ev1 = await f.dispatch("eb.history.append", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId: report.sessionId,
      branchId: "main",
      sequence: 1,
      previousHash: null,
      event: { type: "message_end", message: { role: "user", content: [{ type: "text", text: "压缩前消息一" }], timestamp: 1 } },
    });
    const hostSections = {
      scope: { scopeRevision: "scope-1", assignmentId: "assignment-1", acceptanceCriteria: ["只访问回环目标"] },
      undigestedLeads: [{ leadId: "lead-1", recoveryEntry: ev1.ref }],
    };
    const prepared = await f.dispatch("eb.context.prepare", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId: report.sessionId,
      operationId: uuidv7(),
      fence: report.execution.fence,
      baseRevision: 0,
      throughSequence: ev1.watermark,
      retainFromEventId: ev1.ref,
      hostSections,
    });
    const manifestId = uuidv7();
    await f.dispatch("eb.context.summary.record", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId: report.sessionId,
      operationId: prepared.operationId,
      summaryManifestId: manifestId,
      fence: report.execution.fence,
      summary: {
        version: "ez-summary-manifest/1",
        originalEventIds: prepared.originalEventIds,
        discardedPolicy: { retainFromEventId: ev1.ref },
        sections: {
          scope: hostSections.scope,
          confirmedFacts: [],
          undigestedLeads: hostSections.undigestedLeads,
          authSession: {},
          negativeResults: [],
          unpersistedObservations: [],
          currentPosition: {},
          nextActions: [],
        },
      },
    });
    const compactMsgs = [{ role: "user", content: [{ type: "text", text: "压缩后保留消息" }], timestamp: 2 }];
    const committed = await f.dispatch("eb.context.commit", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId: report.sessionId,
      operationId: prepared.operationId,
      summaryManifestId: manifestId,
      fence: report.execution.fence,
      baseRevision: 0,
      context: {
        sourceWatermark: ev1.watermark,
        digest: digest(compactMsgs),
        summaryManifestId: manifestId,
        originalEventIds: prepared.originalEventIds,
        messages: compactMsgs,
      },
    });
    expect(committed.revision).toBe(1);
    const compactRaw = await f.driver.get<{ body: string; body_compressed: Uint8Array | null; storage_encoding: string }>(
      "SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=1",
      f.engagementId,
      report.sessionId,
    );
    expect(compactRaw?.storage_encoding).toBe("gzip");
    expect(compactRaw?.body).toBe("");
    const compactQuery = await f.dispatch("eb.context.query", f.host, { engagementId: f.engagementId, sessionId: report.sessionId });
    expect(compactQuery.messages).toEqual(compactMsgs);
    expect(compactQuery.digest).toBe(digest(compactMsgs));
  });

  // 路径 4 & 5：planner-decision.ts inputContext 与 modelEvidence 混合读取 identity + gzip
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "hold");
    const ev = request.modelEvidence;
    const inputRevRow = await f.driver.get<{ body: string; body_compressed: Uint8Array | null; storage_encoding: string }>(
      "SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=?",
      p.engagementId,
      ev.sessionId,
      ev.inputContextRevision,
    );
    expect(inputRevRow?.storage_encoding).toBe("gzip");
    const outputRevRow = await f.driver.get<{ body: string; body_compressed: Uint8Array | null; storage_encoding: string }>(
      "SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=?",
      p.engagementId,
      ev.sessionId,
      ev.outputContextRevision,
    );
    expect(outputRevRow?.storage_encoding).toBe("gzip");

    // 将 inputContext 修订降回 identity 旧格式，outputContext 保持 gzip 新格式，混合提交验证两条读取路径
    const decodedInput = await decodeContextRevisionRow(inputRevRow!);
    await f.driver.run(
      "UPDATE eb_context_revisions SET body=?,body_compressed=NULL,storage_encoding='identity' WHERE engagement_id=? AND session_id=? AND revision=?",
      JSON.stringify(decodedInput),
      p.engagementId,
      ev.sessionId,
      ev.inputContextRevision,
    );
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt).toMatchObject({ kind: "hold", jobId: request.execution.jobId });
  });
});

test("典型 120 KiB 上下文消息数组压缩后体积下降 >= 70%", async () => {
  const messages = buildTypical120KiBMessages();
  const payload = {
    sessionId: "压缩率验证会话",
    revision: 1,
    sourceWatermark: 42,
    digest: digest(messages),
    messages,
  };
  const rawBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  expect(rawBytes).toBeGreaterThanOrEqual(120 * 1024);

  await withEbAuthority(async f => {
    await createEbAssignment(f);
    const sessionId = payload.sessionId;
    await bindHostSession(f, sessionId);
    const appended = await f.dispatch("eb.history.append", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId,
      branchId: "main",
      sequence: 1,
      previousHash: null,
      event: { type: "message_end", message: { role: "user", content: [{ type: "text", text: "种子" }], timestamp: 1 } },
    });
    const installed = await f.dispatch("eb.context.install", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId,
      expectedRevision: 0,
      sourceWatermark: appended.watermark,
      messages,
    });
    expect(installed.digest).toBe(payload.digest);

    const stored = await f.driver.get<{ body: string; body_compressed: Uint8Array; storage_encoding: string }>(
      "SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=1",
      f.engagementId,
      sessionId,
    );
    expect(stored?.storage_encoding).toBe("gzip");
    expect(stored?.body).toBe("");
    const compressedBytes = stored!.body_compressed.byteLength;
    const reduction = 1 - compressedBytes / rawBytes;
    console.info(
      `[context-codec] raw=${rawBytes}B compressed=${compressedBytes}B reduction=${(reduction * 100).toFixed(2)}%`,
    );
    expect(reduction).toBeGreaterThanOrEqual(0.7);

    const queried = await f.dispatch("eb.context.query", f.host, { engagementId: f.engagementId, sessionId });
    expect(queried.messages).toEqual(messages);
    expect(queried.digest).toBe(payload.digest);
  });
});

test("损坏的 gzip 载荷、缺失压缩体与未知编码均 fail-closed 抛出明确中文完整性错误", async () => {
  const validEncoded = await encodeContextRevisionBody({
    sessionId: "s1",
    revision: 1,
    sourceWatermark: 1,
    digest: digest([]),
    messages: [],
  });

  // 1) 损坏 gzip 字节
  const corrupted = new Uint8Array(validEncoded.bodyCompressed);
  corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff;
  await expect(
    decodeContextRevisionRow({ body: "", body_compressed: corrupted, storage_encoding: "gzip" }),
  ).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/gzip|损坏|完整性|解压/) });

  // 2) 缺失 body_compressed
  await expect(
    decodeContextRevisionRow({ body: "", body_compressed: null, storage_encoding: "gzip" }),
  ).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/缺失|为空|损坏/) });

  // 3) 未知 storage_encoding
  await expect(
    decodeContextRevisionRow({ body: "{}", body_compressed: null, storage_encoding: "brotli" }),
  ).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/编码|不支持/) });

  // 4) 端到端 eb.context.query 读到损坏行必须抛中文错误而非返回空消息
  await withEbAuthority(async f => {
    await createEbAssignment(f);
    const sessionId = "损坏行验证会话";
    await bindHostSession(f, sessionId);
    const appended = await f.dispatch("eb.history.append", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId,
      branchId: "main",
      sequence: 1,
      previousHash: null,
      event: { type: "message_end", message: { role: "user", content: [{ type: "text", text: "消息" }], timestamp: 1 } },
    });
    await f.dispatch("eb.context.install", f.host, {
      engagementId: f.engagementId,
      requestId: uuidv7(),
      sessionId,
      expectedRevision: 0,
      sourceWatermark: appended.watermark,
      messages: [{ role: "user", content: [{ type: "text", text: "不可静默丢失" }], timestamp: 2 }],
    });
    await f.driver.run(
      "UPDATE eb_context_revisions SET body_compressed=? WHERE engagement_id=? AND session_id=? AND revision=1",
      new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]),
      f.engagementId,
      sessionId,
    );
    await expect(
      f.dispatch("eb.context.query", f.host, { engagementId: f.engagementId, sessionId }),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/gzip|损坏|完整性|解压/) });
  });
});

test("存量 4 列 eb_context_revisions SQLite 库打开时幂等补列并保留旧行可读", async () => {
  const dir = mkdtempSync(join(tmpdir(), "taric-ctx-migrate-"));
  const dbPath = join(dir, "legacy-ctx.sqlite");
  try {
    const seed = new Database(dbPath);
    try {
      seed.exec(AUTHORITY_SQL_TABLES);
      seed.exec("DROP TABLE eb_context_revisions");
      seed.exec("CREATE TABLE eb_context_revisions (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(engagement_id,session_id,revision))");
      for (const [key, value] of AUTHORITY_SQL_INITIAL_METADATA) {
        seed.query("INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING").run(key, value);
      }
      seed.query("INSERT INTO eb_context_revisions(engagement_id,session_id,revision,body) VALUES('eng-1','sess-1',1,?)").run(
        JSON.stringify({ sessionId: "sess-1", revision: 1, sourceWatermark: 0, digest: digest([]), messages: [] }),
      );
      // B3-6 全表多租户：存量 eb_ 行必须带 engagement→tenant 绑定，否则迁移 fail-closed 回滚。
      seed.query("INSERT INTO eb_tenants(tenant_id,body,created_at) VALUES('local-single-tenant','{\"tenantId\":\"local-single-tenant\"}','2026-01-01T00:00:00.000Z')").run();
      seed.query("INSERT INTO eb_engagement_tenants(engagement_id,tenant_id) VALUES('eng-1','local-single-tenant')").run();
      seed.query("INSERT INTO metadata(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(SCHEMA_VERSION);
      seed.query("INSERT INTO metadata(key,value) VALUES('storage_format',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(AUTHORITY_SQL_SCHEMA_VERSION);
    } finally {
      seed.close();
    }

    const driver = new BunSqliteAuthorityDriver(dbPath);
    try {
      await driver.ready;
      const cols = (await driver.all<{ name: string }>("PRAGMA table_info(eb_context_revisions)")).map(c => c.name);
      expect(cols).toContain("body_compressed");
      expect(cols).toContain("storage_encoding");
      expect(cols).toContain("tenant_id");
      expect(await driver.get<{ tenant_id: string }>("SELECT tenant_id FROM eb_context_revisions WHERE engagement_id='eng-1'")).toEqual({ tenant_id: "local-single-tenant" });
      const row = await driver.get<{ body: string; body_compressed: Uint8Array | null; storage_encoding: string }>(
        "SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id='eng-1' AND session_id='sess-1' AND revision=1",
      );
      expect(row?.storage_encoding).toBe("identity");
      expect(row?.body_compressed).toBeNull();
      const decoded = await decodeContextRevisionRow(row!);
      expect(decoded.messages).toEqual([]);
    } finally {
      await driver.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
