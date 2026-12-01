import type {
  DisposeObservation, EbPrincipal, EvidencePosition, ObservationItem, ObservationPage,
  ObservationReceipt, ObservationSource, QueryObservations, RecordObservation,
} from "@taric/schemas";
import { uuidv7 } from "../identity.js";
import { ContractValidationError as DomainError, validateContract } from "../validation.js";
import { digest } from "./digest.js";
import { decodeCursor, encodeCursor } from "./manager-snapshot.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";
import {
  readFrozenReviewArtifact, readFrozenReviewSnapshot, verifyArtifactWithoutProjection, type ReadArtifactPage,
} from "./review-audit-summary.js";
import { readReviewCase } from "./reviews.js";
import type { EbTransaction } from "./transaction.js";
import type { EzBuddyConfiguration } from "./types.js";

const recordOperation = "eb.review.observation.record";
const disposeOperation = "eb.review.observation.dispose";
const queryOperation = "eb.review.observation.query";

type Status = ObservationReceipt["status"];
const transitions: Readonly<Record<Status, readonly Status[]>> = {
  open: ["deferred", "resolved"],
  deferred: ["open", "resolved"],
  resolved: [],
};

type ArchivedSource = { kind: "archived"; position: EvidencePosition };
type MissingSource = Extract<ObservationSource, { kind: "missing" }>;
type StoredSource = ArchivedSource | MissingSource;
type ObservationRow = {
  observation_id: string;
  revision: number;
  report_revision: number;
  commit_seq: number | string;
  status: Status;
  observation: string;
  reason: string | null;
  submitted_by: string;
  submitted_at: string;
  source_body: string;
};

async function caseFor(tx: EbTransaction, principal: EbPrincipal, input: Pick<RecordObservation, "engagementId" | "reviewCaseId">) {
  if (principal.role !== "operator" || principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "人工观察只允许同项目操作员访问");
  }
  return readReviewCase(tx, principal, input.reviewCaseId);
}

async function frozenEvidence(
  tx: EbTransaction, principal: EbPrincipal, reviewCaseId: string, source: Extract<ObservationSource, { kind: "archived" }>,
) {
  const snapshot = await readFrozenReviewSnapshot(tx, principal, {
    engagementId: principal.engagementId, reviewCaseId, snapshotRevision: source.snapshotRevision,
  });
  const evidence = snapshot.evidence.find(item => item.ref === source.evidenceRef);
  if (!evidence) throw new DomainError("source_acl_denied", "工件不属于指定审核快照的证据");
  const position = {
    snapshotRevision: snapshot.snapshotRevision, snapshotHash: snapshot.snapshotHash,
    evidenceRef: evidence.ref, hash: evidence.hash,
  };
  return { snapshot, evidence, position };
}

async function currentSource(
  tx: EbTransaction, principal: EbPrincipal, reviewCaseId: string, source: StoredSource, readArtifact: ReadArtifactPage,
): Promise<ObservationItem["source"]> {
  if (source.kind === "missing") return { kind: "missing", reason: source.reason };
  const { snapshot, evidence, position } = await frozenEvidence(tx, principal, reviewCaseId, { kind: "archived", ...source.position });
  if (position.snapshotHash !== source.position.snapshotHash || position.hash !== source.position.hash) {
    throw new DomainError("source_snapshot_changed", "观察来源与原始冻结摘要不符");
  }
  let availability: "available" | "unavailable";
  try {
    const artifact = await readFrozenReviewArtifact(tx, principal.engagementId, snapshot, "evidence", evidence.ref, evidence.hash, evidence.catalog);
    await verifyArtifactWithoutProjection(artifact, readArtifact);
    availability = artifact.availability ? "unavailable" : "available";
  } catch (cause) {
    if (!(cause instanceof DomainError) || (cause.code !== "source_incomplete" && cause.code !== "archive_pending")) throw cause;
    availability = "unavailable";
  }
  return { kind: "archived", position, availability };
}

async function ledgerSequence(tx: EbTransaction): Promise<number> {
  const row = await tx.sql.get<{ seq: number | string }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events");
  return Number(row!.seq);
}

async function appendRevision(
  tx: EbTransaction, principal: EbPrincipal, operation: typeof recordOperation | typeof disposeOperation,
  input: RecordObservation | DisposeObservation, outcome: ObservationReceipt,
  reportRevision: number, observation: string, reason: string | null, sourceBody: string,
): Promise<ObservationReceipt> {
  // Authority appends the audit event immediately after this handler under the same write lock.
  const commitSeq = (await ledgerSequence(tx)) + 1;
  await tx.sql.run(
    `INSERT INTO eb_review_observation_revisions(
       engagement_id,review_case_id,observation_id,revision,report_revision,commit_seq,
       status,observation,reason,submitted_by,submitted_at,source_body,escalated_lead_id
     ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
    principal.engagementId, input.reviewCaseId, outcome.observationId, outcome.revision, reportRevision,
    commitSeq, outcome.status, observation, reason, principal.id, await tx.sql.now(), sourceBody,
  );
  tx.auditMetadata = { observationId: outcome.observationId, observationRevision: outcome.revision, status: outcome.status };
  await rememberRequest(tx, principal, operation, input, outcome);
  return outcome;
}

export async function recordObservation(
  tx: EbTransaction, principal: EbPrincipal, input: RecordObservation, readArtifact: ReadArtifactPage,
): Promise<ObservationReceipt> {
  const review = await caseFor(tx, principal, input);
  const replay = await priorRequest(tx, principal, recordOperation, input);
  if (replay) {
    tx.auditSuppressed = true;
    return replay as ObservationReceipt;
  }
  const report = await tx.sql.get(
    "SELECT 1 FROM eb_reports WHERE engagement_id=? AND report_id=? AND assignment_id=? AND report_revision=? AND submission_kind='final'",
    principal.engagementId, review.report_id, review.assignment_id, input.reportRevision,
  );
  if (!report || input.reportRevision !== review.report_revision) throw new DomainError("stale_version", "人工观察必须绑定审核案例的报告修订");

  let source: StoredSource;
  if (input.source.kind === "missing") {
    source = input.source;
  } else {
    const { snapshot, evidence, position } = await frozenEvidence(tx, principal, input.reviewCaseId, input.source);
    const artifact = await readFrozenReviewArtifact(tx, principal.engagementId, snapshot, "evidence", evidence.ref, evidence.hash, evidence.catalog);
    if (artifact.availability) throw new DomainError("source_incomplete", "指定审核证据正文目前不可用");
    await verifyArtifactWithoutProjection(artifact, readArtifact);
    source = { kind: "archived", position };
  }

  const outcome: ObservationReceipt = { observationId: uuidv7(), revision: 1, status: "open" };
  return appendRevision(tx, principal, recordOperation, input, outcome, input.reportRevision, input.observation.trim(), null, JSON.stringify(source));
}

export async function disposeObservation(
  tx: EbTransaction, principal: EbPrincipal, input: DisposeObservation, readArtifact: ReadArtifactPage,
): Promise<ObservationReceipt> {
  await caseFor(tx, principal, input);
  const replay = await priorRequest(tx, principal, disposeOperation, input);
  if (replay) {
    tx.auditSuppressed = true;
    return replay as ObservationReceipt;
  }
  const current = await tx.sql.get<ObservationRow>(
    `SELECT * FROM eb_review_observation_revisions
     WHERE engagement_id=? AND review_case_id=? AND observation_id=? ORDER BY revision DESC LIMIT 1`,
    principal.engagementId, input.reviewCaseId, input.observationId,
  );
  if (!current) throw new DomainError("authorization_error", "人工观察不属于当前审核案例");
  if (current.revision !== input.expectedRevision) throw new DomainError("stale_version", "人工观察修订已变更");
  if (!transitions[current.status].includes(input.status)) throw new DomainError("conflict", "不允许该人工观察状态转换");
  await currentSource(tx, principal, input.reviewCaseId, JSON.parse(current.source_body) as StoredSource, readArtifact);

  const outcome = { observationId: input.observationId, revision: current.revision + 1, status: input.status };
  return appendRevision(tx, principal, disposeOperation, input, outcome, current.report_revision, current.observation, input.reason.trim(), current.source_body);
}

export async function queryObservations(
  tx: EbTransaction, principal: EbPrincipal, input: QueryObservations, config: EzBuddyConfiguration, readArtifact: ReadArtifactPage,
): Promise<ObservationPage> {
  await caseFor(tx, principal, input);
  // Keep the signed cursor bounded independently of the transport's actor ID length.
  const cursorPrincipal = { ...principal, id: digest(principal.id) };
  const cursorFor = (readSeq: number, afterSeq: number, afterId: string) => encodeCursor({
    operation: queryOperation, engagementId: cursorPrincipal.engagementId, principalId: cursorPrincipal.id,
    principalRole: cursorPrincipal.role, reviewCaseId: input.reviewCaseId, readSeq, afterSeq, afterId,
  }, config);
  const limit = input.limit ?? 20;
  let readSeq = await ledgerSequence(tx), afterSeq = 0, afterId = "";
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor, queryOperation, cursorPrincipal, config);
    if (cursor.reviewCaseId !== input.reviewCaseId || typeof cursor.afterSeq !== "number" ||
      !Number.isSafeInteger(cursor.afterSeq) || cursor.afterSeq < 1 || cursor.afterSeq > Number(cursor.readSeq) ||
      Number(cursor.readSeq) > readSeq || typeof cursor.afterId !== "string" || !cursor.afterId) {
      throw new DomainError("invalid_cursor", "人工观察游标的案例或水位不符");
    }
    readSeq = Number(cursor.readSeq);
    afterSeq = cursor.afterSeq;
    afterId = cursor.afterId;
    if (input.cursor !== cursorFor(readSeq, afterSeq, afterId)) {
      throw new DomainError("invalid_cursor", "人工观察游标编码不符");
    }
  }

  const rows = await tx.sql.all<ObservationRow>(
    `SELECT o.* FROM eb_review_observation_revisions o
     WHERE o.engagement_id=? AND o.review_case_id=? AND o.commit_seq<=?
       AND (o.commit_seq>? OR (o.commit_seq=? AND o.observation_id>?))
       AND NOT EXISTS (
         SELECT 1 FROM eb_review_observation_revisions newer
         WHERE newer.engagement_id=o.engagement_id AND newer.review_case_id=o.review_case_id
           AND newer.observation_id=o.observation_id AND newer.revision>o.revision AND newer.commit_seq<=?
       )
     ORDER BY o.commit_seq,o.observation_id LIMIT ?`,
    principal.engagementId, input.reviewCaseId, readSeq, afterSeq, afterSeq, afterId, readSeq, limit + 1,
  );
  const selected = rows.slice(0, limit);
  const items: ObservationItem[] = [];
  for (const row of selected) {
    items.push({
      observationId: row.observation_id, revision: row.revision, status: row.status,
      observation: row.observation, reason: row.reason, submittedBy: row.submitted_by, submittedAt: row.submitted_at,
      source: await currentSource(tx, principal, input.reviewCaseId, JSON.parse(row.source_body) as StoredSource, readArtifact),
    });
  }
  const last = selected.at(-1);
  const nextCursor = rows.length > limit && last ? cursorFor(readSeq, Number(last.commit_seq), last.observation_id) : null;
  const output = { items, nextCursor, readSeq };
  validateContract("ebObservationPage", output);
  return output;
}
