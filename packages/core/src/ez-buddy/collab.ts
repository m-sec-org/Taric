import type {
  EbCollabBoardAppendRequest,
  EbCollabBoardAppendResult,
  EbCollabBoardMessage,
  EbCollabBoardQueryRequest,
  EbCollabBoardQueryResult,
  EbPrincipal,
  EbRosterMember,
  EbRosterMemberState,
  EbRosterQueryRequest,
  EbRosterQueryResult,
  EbRosterUpsertRequest,
  EbRosterUpsertResult,
  JsonObject,
} from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { assertTenantBinding } from "./tenant.js";
import { appendDomainEvent } from "./events.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";

const ALLOWED_ROSTER_TRANSITIONS: Record<EbRosterMemberState, readonly EbRosterMemberState[]> = {
  waiting: ["working", "retired"],
  queued: ["working", "retired"],
  working: ["waiting", "waiting_approval", "waiting_continuation", "settling", "stopped", "retired"],
  waiting_approval: ["working", "settling", "stopped"],
  waiting_continuation: ["queued", "retired"],
  settling: ["waiting_continuation", "retired"],
  stopped: ["waiting_continuation", "retired"],
  retired: [],
};

type CollabRow = {
  engagement_id: string;
  tenant_id: string;
  sequence: number;
  message_id: string;
  kind: EbCollabBoardMessage["kind"];
  author_member: string;
  mentions: string;
  work_group_id: string | null;
  assignment_id: string | null;
  source_refs: string;
  trust_tier: EbCollabBoardMessage["trustTier"];
  confidence: EbCollabBoardMessage["confidence"];
  summary: string;
  correlation_id: string;
  hop_count: number;
  payload_digest: string;
  created_at: string;
};

type RosterRow = {
  engagement_id: string;
  tenant_id: string;
  name: string;
  role_kind: EbRosterMember["roleKind"];
  state: EbRosterMember["state"];
  work_group_id: string | null;
  assignment_id: string | null;
  current_node_id: string | null;
  model_profile_ref: string | null;
  revision: number;
  updated_at: string;
};

function projectCollabRow(row: CollabRow): EbCollabBoardMessage {
  return {
    messageId: row.message_id,
    tenantId: row.tenant_id,
    engagementId: row.engagement_id,
    sequence: Number(row.sequence),
    kind: row.kind,
    authorMember: row.author_member,
    mentions: JSON.parse(row.mentions) as string[],
    workGroupId: row.work_group_id,
    assignmentId: row.assignment_id,
    sourceRefs: JSON.parse(row.source_refs) as string[],
    trustTier: row.trust_tier,
    confidence: row.confidence,
    summary: row.summary,
    correlationId: row.correlation_id,
    hopCount: Number(row.hop_count),
    payloadDigest: row.payload_digest,
    createdAt: row.created_at,
  };
}

function projectRosterRow(row: RosterRow): EbRosterMember {
  return {
    tenantId: row.tenant_id,
    engagementId: row.engagement_id,
    name: row.name,
    roleKind: row.role_kind,
    state: row.state,
    workGroupId: row.work_group_id,
    assignmentId: row.assignment_id,
    currentNodeId: row.current_node_id,
    modelProfileRef: row.model_profile_ref,
    revision: Number(row.revision),
    updatedAt: row.updated_at,
  };
}

/** 原子追加结构化协同留言并同事务写 eb_domain_events（带 mentions 路由元数据）；按 requestId 与 messageId 幂等。 */
export async function appendCollabBoardMessage(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbCollabBoardAppendRequest,
): Promise<EbCollabBoardAppendResult> {
  if (principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "协同留言写入只允许同项目身份");
  }
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const prior = await priorRequest(tx, principal, "eb.collab.board.append", input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    const saved = prior as unknown as EbCollabBoardAppendResult;
    return { ...saved, duplicate: true };
  }
  const existing = await tx.sql.get<CollabRow>(
    "SELECT * FROM eb_collab_messages WHERE engagement_id=? AND message_id=?",
    principal.engagementId,
    input.messageId,
  );
  if (existing) {
    if (existing.payload_digest !== input.payloadDigest) {
      throw new DomainError("idempotency_conflict", "协同留言 messageId 已绑定其他内容");
    }
    const eventRow = await tx.sql.get<{ sequence: number }>(
      "SELECT sequence FROM eb_domain_events WHERE engagement_id=? AND domain='collab_board' AND entity_id=? ORDER BY sequence DESC LIMIT 1",
      principal.engagementId,
      input.messageId,
    );
    return {
      message: projectCollabRow(existing),
      duplicate: true,
      domainEventSequence: Number(eventRow?.sequence ?? existing.sequence),
    };
  }
  if (Buffer.byteLength(input.summary, "utf8") > 2048) {
    throw new DomainError("validation_error", "协同留言摘要超过 2048 字节上限");
  }
  if (input.confidence === "observed" && input.sourceRefs.length === 0) {
    throw new DomainError("validation_error", "observed 协同留言必须绑定证据来源");
  }
  const nextSeq = Number(
    (await tx.sql.get<{ next: number }>(
      "SELECT COALESCE(MAX(sequence),0)+1 AS next FROM eb_collab_messages WHERE engagement_id=?",
      principal.engagementId,
    ))!.next,
  );
  const mentions = [...new Set(input.mentions.map(item => item.trim()).filter(Boolean))];
  const sourceRefs = [...new Set(input.sourceRefs)];
  await tx.sql.run(
    `INSERT INTO eb_collab_messages(
      engagement_id,tenant_id,sequence,message_id,kind,author_member,mentions,
      work_group_id,assignment_id,source_refs,trust_tier,confidence,summary,
      correlation_id,hop_count,payload_digest,created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    principal.engagementId,
    tenantId,
    nextSeq,
    input.messageId,
    input.kind,
    input.authorMember,
    JSON.stringify(mentions),
    input.workGroupId,
    input.assignmentId,
    JSON.stringify(sourceRefs),
    input.trustTier,
    input.confidence,
    input.summary,
    input.correlationId,
    input.hopCount,
    input.payloadDigest,
    input.createdAt,
  );
  const event = await appendDomainEvent(tx, { ...principal, tenantId }, {
    domain: "collab_board",
    entityId: input.messageId,
    revision: nextSeq,
    idempotencyKey: `${input.requestId}:collab-append`,
    payload: {
      sequence: nextSeq,
      kind: input.kind,
      authorMember: input.authorMember,
      mentions,
      workGroupId: input.workGroupId,
      assignmentId: input.assignmentId,
      correlationId: input.correlationId,
      hopCount: input.hopCount,
    },
  });
  const message: EbCollabBoardMessage = {
    messageId: input.messageId,
    tenantId,
    engagementId: principal.engagementId,
    sequence: nextSeq,
    kind: input.kind,
    authorMember: input.authorMember,
    mentions,
    workGroupId: input.workGroupId,
    assignmentId: input.assignmentId,
    sourceRefs,
    trustTier: input.trustTier,
    confidence: input.confidence,
    summary: input.summary,
    correlationId: input.correlationId,
    hopCount: input.hopCount,
    payloadDigest: input.payloadDigest,
    createdAt: input.createdAt,
  };
  const result: EbCollabBoardAppendResult = {
    message,
    duplicate: false,
    domainEventSequence: event.sequence,
  };
  await rememberRequest(tx, principal, "eb.collab.board.append", input as unknown as JsonObject, result as unknown as JsonObject);
  return result;
}

/** 只读分页查询协同留言板（支持 afterSeq / kind / mention / workGroupId 过滤，严格租户隔离）。 */
export async function queryCollabBoardMessages(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbCollabBoardQueryRequest,
): Promise<EbCollabBoardQueryResult> {
  if (principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "协同留言查询只允许同项目身份");
  }
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const afterSeq = input.afterSeq ?? 0;
  const limit = input.limit ?? 100;
  const clauses = ["engagement_id=?", "tenant_id=?", "sequence>?"];
  const params: unknown[] = [principal.engagementId, tenantId, afterSeq];
  if (input.kind !== undefined) {
    clauses.push("kind=?");
    params.push(input.kind);
  }
  if (input.workGroupId !== undefined) {
    clauses.push("work_group_id=?");
    params.push(input.workGroupId);
  }
  const rows = await tx.sql.all<CollabRow>(
    `SELECT * FROM eb_collab_messages WHERE ${clauses.join(" AND ")} ORDER BY sequence ASC`,
    ...params,
  );
  let items = rows.map(projectCollabRow);
  if (input.mention !== undefined) {
    items = items.filter(item => item.mentions.includes(input.mention!));
  }
  items = items.slice(0, limit);
  const nextSeq = items.length ? items[items.length - 1]!.sequence : afterSeq;
  return {
    source: "authority",
    engagementId: principal.engagementId,
    items,
    nextSeq,
  };
}

/** 原子注册或按 8 态状态机推进花名册成员并同事务写 eb_domain_events（支持 expectedRevision CAS）。 */
export async function upsertRosterMember(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbRosterUpsertRequest,
): Promise<EbRosterUpsertResult> {
  if (principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "花名册写入只允许同项目身份");
  }
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const prior = await priorRequest(tx, principal, "eb.roster.upsert", input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    const saved = prior as unknown as EbRosterUpsertResult;
    return { ...saved, duplicate: true };
  }
  const existing = await tx.sql.get<RosterRow>(
    "SELECT * FROM eb_roster_members WHERE engagement_id=? AND name=?",
    principal.engagementId,
    input.name,
  );
  const now = await tx.sql.now();
  let revision: number;
  if (!existing) {
    if (input.expectedRevision !== undefined && input.expectedRevision !== 0) {
      throw new DomainError("stale_version", `花名册成员 ${input.name} 不存在，期望修订 ${input.expectedRevision}`);
    }
    revision = 1;
    await tx.sql.run(
      `INSERT INTO eb_roster_members(
        engagement_id,tenant_id,name,role_kind,state,work_group_id,assignment_id,
        current_node_id,model_profile_ref,revision,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      principal.engagementId,
      tenantId,
      input.name,
      input.roleKind,
      input.state,
      input.workGroupId,
      input.assignmentId,
      input.currentNodeId,
      input.modelProfileRef,
      revision,
      now,
    );
  } else {
    const currentRevision = Number(existing.revision);
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw new DomainError("stale_version", `花名册成员 ${input.name} 修订冲突：期望 ${input.expectedRevision}，当前 ${currentRevision}`);
    }
    if (existing.state !== input.state) {
      const allowed = ALLOWED_ROSTER_TRANSITIONS[existing.state];
      if (!allowed.includes(input.state)) {
        throw new DomainError("conflict", `非法花名册状态迁移：${existing.state} -> ${input.state}`);
      }
    }
    revision = currentRevision + 1;
    const updated = await tx.sql.run(
      `UPDATE eb_roster_members
       SET role_kind=?,state=?,work_group_id=?,assignment_id=?,current_node_id=?,model_profile_ref=?,revision=?,updated_at=?
       WHERE engagement_id=? AND name=? AND revision=?`,
      input.roleKind,
      input.state,
      input.workGroupId,
      input.assignmentId,
      input.currentNodeId,
      input.modelProfileRef,
      revision,
      now,
      principal.engagementId,
      input.name,
      currentRevision,
    );
    if (updated.changes !== 1) {
      throw new DomainError("stale_version", `花名册成员 ${input.name} 并发更新冲突`);
    }
  }
  const event = await appendDomainEvent(tx, { ...principal, tenantId }, {
    domain: "roster",
    entityId: input.name,
    revision,
    idempotencyKey: `${input.requestId}:roster-upsert`,
    payload: {
      name: input.name,
      roleKind: input.roleKind,
      state: input.state,
      workGroupId: input.workGroupId,
      assignmentId: input.assignmentId,
      currentNodeId: input.currentNodeId,
      modelProfileRef: input.modelProfileRef,
    },
  });
  const member: EbRosterMember = {
    tenantId,
    engagementId: principal.engagementId,
    name: input.name,
    roleKind: input.roleKind,
    state: input.state,
    workGroupId: input.workGroupId,
    assignmentId: input.assignmentId,
    currentNodeId: input.currentNodeId,
    modelProfileRef: input.modelProfileRef,
    revision,
    updatedAt: now,
  };
  const result: EbRosterUpsertResult = {
    member,
    duplicate: false,
    domainEventSequence: event.sequence,
  };
  await rememberRequest(tx, principal, "eb.roster.upsert", input as unknown as JsonObject, result as unknown as JsonObject);
  return result;
}

/** 只读查询项目命名花名册（严格租户隔离，支持按 workGroupId / state 过滤）。 */
export async function queryRosterMembers(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbRosterQueryRequest,
): Promise<EbRosterQueryResult> {
  if (principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "花名册查询只允许同项目身份");
  }
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const clauses = ["engagement_id=?", "tenant_id=?"];
  const params: unknown[] = [principal.engagementId, tenantId];
  if (input.workGroupId !== undefined) {
    clauses.push("work_group_id=?");
    params.push(input.workGroupId);
  }
  if (input.state !== undefined) {
    clauses.push("state=?");
    params.push(input.state);
  }
  const rows = await tx.sql.all<RosterRow>(
    `SELECT * FROM eb_roster_members WHERE ${clauses.join(" AND ")} ORDER BY name ASC`,
    ...params,
  );
  return {
    source: "authority",
    engagementId: principal.engagementId,
    members: rows.map(projectRosterRow),
  };
}

/** 执行成员提交终态报告进入审核：绑定该分派的 Solver/Retester 花名册成员置为 waiting_continuation（幂等，仅 Authority 事务内调用）。 */
export async function markExecutionRosterWaitingContinuation(tx: EbTransaction, engagementId: string, assignmentId: string): Promise<void> {
  const now = await tx.sql.now();
  await tx.sql.run("UPDATE eb_roster_members SET state='waiting_continuation',revision=revision+1,updated_at=? WHERE engagement_id=? AND assignment_id=? AND role_kind IN ('solver','retester') AND state IN ('queued','working','waiting')", now, engagementId, assignmentId);
}

/** Authority 统一掌握执行花名册终态：结案/移交/取消/崩溃收敛时把绑定该分派的 Solver/Retester 成员置为 retired（幂等，仅 Authority 事务内调用）。 */
export async function retireExecutionRoster(tx: EbTransaction, engagementId: string, assignmentId: string): Promise<void> {
  const now = await tx.sql.now();
  await tx.sql.run("UPDATE eb_roster_members SET state='retired',revision=revision+1,updated_at=? WHERE engagement_id=? AND assignment_id=? AND role_kind IN ('solver','retester') AND state<>'retired'", now, engagementId, assignmentId);
}
