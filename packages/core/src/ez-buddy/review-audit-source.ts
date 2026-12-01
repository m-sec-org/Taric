import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  AuditSourceItem, AuditSourceAvailability, AuditSourcePage, AuditSourcePageRequest, AuditSourceRead, AuditSourceReadRequest, EbPrincipal,
} from "@taric/schemas";
import { InvalidCursorError, loadAuthorityCursorKey } from "../cursor-key.js";
import { ContractValidationError } from "../validation.js";
import { canonicalJson } from "./digest.js";
import { auditSummaryDigest, readAuditSourceProjection, type FrozenReviewAuditManifest, type ReadArtifactPage, type ReadHistoryEvent } from "./review-audit-summary.js";

type CursorKey = { root: string; authority: string };

const itemLimit = 16;
const excerptBytes = 256;
const bodyBytes = 4096;
const responseBytes = 16384;

function sourceCursor(
  principal: EbPrincipal, request: AuditSourcePageRequest | AuditSourceReadRequest, key: CursorKey, createKey: boolean,
) {
  const domain = canonicalJson([
    "review-audit-source/1", principal.id, principal.engagementId, request.reviewCaseId, request.snapshotRevision,
    request.summaryDigest, "sourceRef" in request ? ["body", request.sourceRef] : ["list"],
  ]);
  const signature = (position: number, create: boolean) => createHmac("sha256", loadAuthorityCursorKey(key.root, key.authority, create))
    .update(domain).update(".").update(String(position)).digest("base64url");

  if (!request.cursor) return { position: 0, encode: (position: number) => `a1.${position}.${signature(position, createKey)}` };
  const parts = /^a1\.([1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/u.exec(request.cursor);
  const position = Number(parts?.[1]);
  if (!parts || !Number.isSafeInteger(position) ||
      !timingSafeEqual(Buffer.from(parts[2]!), Buffer.from(signature(position, false)))) throw new InvalidCursorError();
  return { position, encode: (position: number) => `a1.${position}.${signature(position, false)}` };
}

function availability(row: AuditSourceItem): AuditSourceAvailability {
  if (row.availability) return row.availability;
  if (row.text !== null) return "available";
  if (row.limitations.includes("not_collected")) return "not_collected";
  if (row.limitations.includes("non_text")) return "unavailable";
  return "unknown";
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

export async function readReviewAuditSources(
  manifest: FrozenReviewAuditManifest,
  principal: EbPrincipal,
  request: AuditSourcePageRequest | AuditSourceReadRequest,
  key: CursorKey,
  readArtifact: ReadArtifactPage,
  readHistory: ReadHistoryEvent,
): Promise<AuditSourceRead | AuditSourcePage> {
  if (request.summaryDigest !== auditSummaryDigest(manifest.source)) {
    throw new ContractValidationError("source_snapshot_changed", "摘要与冻结清单绑定不符");
  }
  const cursor = sourceCursor(principal, request, key, !("kind" in manifest.source));
  if ("sourceRef" in request) {
    const entry = manifest.entries.find(item => item.ref === request.sourceRef);
    if (!entry) throw new ContractValidationError("source_snapshot_changed", "所选来源不在冻结清单");
    const { row, truncated } = await readAuditSourceProjection(entry, readArtifact, readHistory, bodyBytes, { startByte: cursor.position, sourcePage: true });
    let text = row.text;
    let more = truncated;
    // JSON can expand control characters more than the UTF-8 payload size.
    if (text !== null && jsonBytes(text) > responseBytes - 256) {
      const points = Array.from(text);
      text = points.slice(0, Math.floor(points.length / 2)).join("");
      more = true;
    }
    const nextCursor = more && text ? cursor.encode(cursor.position + Buffer.byteLength(text, "utf8")) : null;
    return { availability: availability(row), text, nextCursor };
  }

  const items: AuditSourcePage["items"] = [];
  const { entries } = manifest;
  let index = cursor.position;
  if (index > 0 && index >= entries.length) throw new InvalidCursorError();
  // Reserve room for the envelope and encoded continuation.
  let size = 256;
  while (index < entries.length && items.length < itemLimit) {
    const entry = entries[index]!;
    const { row, truncated } = await readAuditSourceProjection(entry, readArtifact, readHistory, excerptBytes, { sourcePage: true });
    const limitations = [...row.limitations];
    if (truncated) limitations.push("summary_excerpt");
    const item = { ...row, limitations, availability: availability(row) };
    size += jsonBytes(item) + 1;
    if (size > responseBytes) {
      if (!items.length) throw new ContractValidationError("source_incomplete", "冻结来源标识超出单页上限");
      break;
    }
    items.push(item);
    index += 1;
  }
  return { items, nextCursor: index < entries.length ? cursor.encode(index) : null };
}
