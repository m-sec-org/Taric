import test from "node:test";
import assert from "node:assert/strict";
import { unresolvedExecution } from "../../dist/ez-buddy/planner-tick.js";

test("P0-2: launch=applying 过期但同 attempt 已有 stop=applied 且 run 终态时不再阻塞 unresolvedExecution", async () => {
  const queries = [];
  const tx = {
    sql: {
      async get(sqlText, ...args) {
        queries.push({ sqlText, args });
        // 验证 SQL 含已停止 launch 豁免条款
        if (sqlText.includes("eb_runtime_effects e")) {
          assert.ok(sqlText.includes("NOT (e.kind='launch'"));
          assert.ok(sqlText.includes("s.kind='stop' AND s.status='applied'"));
        }
        return undefined;
      },
      async all() {
        return [];
      },
    },
  };
  const blocked = await unresolvedExecution(tx, "eng-1", { owner_host: "h1", manager_epoch: 1, recovery_incarnation: "r1" }, "2026-12-15T00:00:00.000Z");
  assert.equal(blocked, false);
  assert.ok(queries.some(q => q.sqlText.includes("eb_runtime_effects e")));
});
