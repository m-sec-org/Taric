import { expect, test } from "bun:test";
import { createJobService } from "../../../src/service/lifecycle/jobs.js";

const host = { role: "host" as const, id: "宿主", engagementId: "项目" };
const authority = { dispatch: async () => ({ jobId: "任务", workItemId: "工作", extra: true }), close: async () => {}, bootstrap: {} as never, manifest: {} as never };

test("JobService 拒绝缺少 fence 的 claim 回执", async () => {
  await expect(createJobService(authority, host).claim("任务")).rejects.toThrow("任务");
});
