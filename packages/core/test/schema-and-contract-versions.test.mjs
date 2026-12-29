import test from "node:test";
import assert from "node:assert/strict";
import { EZ_BUDDY_WORKBENCH_VERSION } from "@taric/schemas";
import { AUTHORITY_SQL_SCHEMA_VERSION, AUTHORITY_STORAGE_CONTRACT_VERSION } from "../dist/index.js";

test("contract and schema version floors >= workbench/39 and sql/36", () => {
  const wb = Number(EZ_BUDDY_WORKBENCH_VERSION.split("/")[1]);
  const sql = Number(AUTHORITY_SQL_SCHEMA_VERSION.match(/ez-buddy-workbench\/(\d+)$/)?.[1] ?? 0);
  const st = Number(AUTHORITY_STORAGE_CONTRACT_VERSION.match(/ez-buddy-workbench\/(\d+)$/)?.[1] ?? 0);
  assert.ok(wb >= 39, `expected >= 39, got ${EZ_BUDDY_WORKBENCH_VERSION}`);
  assert.ok(sql >= 36, `expected >= 36, got ${AUTHORITY_SQL_SCHEMA_VERSION}`);
  assert.ok(st >= 39, `expected >= 39, got ${AUTHORITY_STORAGE_CONTRACT_VERSION}`);
});
