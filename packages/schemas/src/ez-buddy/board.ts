import type { EbCandidateSourceRef } from "./candidate.js";
import type { EbFence } from "../types.js";

export type EbBoardScope = {
  engagementId: string;
  scopeId: string;
  assignmentId: string | null;
  executionGeneration: number;
};

export type EbBoardItem = {
  id: string;
  kind: "idea" | "observation" | "failure_boundary" | "hint" | "blocker";
  text: string;
  assetRefs: string[];
  condition: string;
  confidence: "unknown" | "uncertain" | "supported";
  sourceRefs: EbCandidateSourceRef[];
  supersedes: string[];
  visibility: "shared" | "assignment_private";
  assignmentId: string | null;
};

export type EbBoardChange =
  | { op: "add"; item: EbBoardItem; reason: string }
  | { op: "update"; itemId: string; item: EbBoardItem; reason: string }
  | { op: "merge"; itemIds: string[]; item: EbBoardItem; reason: string }
  | { op: "retire"; itemId: string; sourceRefs: EbCandidateSourceRef[]; reason: string };

export type EbBoardProposal =
  | { mode: "NO_CHANGE"; changes: [] }
  | { mode: "PATCH"; changes: EbBoardChange[] };

export type EbBoardSnapshot = EbBoardScope & {
  revision: number;
  processedWatermark: number;
  items: EbBoardItem[];
  freshness: "current" | "stale" | "gap";
  gapRefs: string[];
  tokenizerDigest: string;
};

export type EbBoardCommitInput = EbBoardScope & {
  requestId: string;
  baseRevision: number;
  assignmentRevision: number;
  eventFrom: number;
  eventThrough: number;
  inputDigest: string;
  fence: EbFence;
  proposal: EbBoardProposal;
};
