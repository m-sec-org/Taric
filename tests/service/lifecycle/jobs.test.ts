import { expect, test } from "bun:test";
import { createJobService } from "../../../src/service/lifecycle/jobs.js";

const host = { role: "host" as const, id: "宿主", engagementId: "项目" };
const authority = { dispatch: async () => ({ jobId: "任务", workItemId: "工作", extra: true }), close: async () => {}, bootstrap: {} as never, manifest: {} as never };

test("JobService 拒绝缺少 fence 的 claim 回执", async () => {
  await expect(createJobService(authority, host).claim("任务")).rejects.toThrow("任务");
});

test("JobService 拒绝合法形状但属于其他宿主的 claim 栅栏", async () => {
  const foreignAuthority = {
    ...authority,
    dispatch: async () => ({
      jobId: "任务",
      workItemId: "工作",
      fence: { workItemId: "工作", runId: "运行", attemptId: "尝试", generation: 1, owner: "其他宿主", managerEpoch: 1 },
      input: {},
    }),
  };
  await expect(createJobService(foreignAuthority, host).claim("任务")).rejects.toMatchObject({ code: "authorization_error" });
});
