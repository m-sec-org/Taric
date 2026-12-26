import { expect, test } from "bun:test";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareToolExecution } from "./helpers/tool-effects.ts";

test("恢复快照 action 域仅投影标量列并包含 updated_at（不含 body）", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    const begun = await f.dispatch("eb.action.begin", p.host, p.begin);
    const row = await f.driver.get<{ updated_at: string }>(
      "SELECT updated_at FROM action_intents WHERE action_id=?",
      begun.actionId,
    );
    expect(row?.updated_at).toBeTruthy();

    const recovery = await f.dispatch("eb.manager.recovery.query", p.host, {
      engagementId: p.engagementId,
      limit: 100,
    });
    const actionItem = recovery.items.find(
      (item: { domain: string; record: Record<string, unknown> }) =>
        item.domain === "action" && item.record.action_id === begun.actionId,
    );
    expect(actionItem).toBeDefined();
    expect(Object.keys(actionItem.record).sort()).toEqual([
      "action_id",
      "generation",
      "run_id",
      "status",
      "updated_at",
    ]);
    expect(actionItem.record.updated_at).toBe(row!.updated_at);
    expect(String(actionItem.record.updated_at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/);
    expect("body" in actionItem.record).toBe(false);
  });
});
