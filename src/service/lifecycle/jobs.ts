import { randomUUID } from "node:crypto";
import type { JsonObject } from "../../types/json.js";
import type { Principal } from "../../types/identity.js";
import { DomainError } from "../../types/errors.js";
import { requireJsonObject, type AuthorityPort } from "../taric/authority.js";
import type { JobExecution, JobInput, JobRef, JobService } from "../../types/jobs.js";

function assertOwner(expected: Principal, actual?: Principal): void {
  if (actual && (actual.role !== expected.role || actual.id !== expected.id || actual.engagementId !== expected.engagementId)) throw new DomainError("authorization_error", "任务主机必须固定为批准的宿主");
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) throw new DomainError("invalid_input", `${label} 回执字段不符合严格 wire 合同`);
}
function parseClaim(value: unknown): JobExecution | null {
  if (value === null) return null;
  const object = requireJsonObject(value);
  exactKeys(object, ["jobId", "workItemId", "fence", "input"], "任务");
  if (typeof object.jobId !== "string" || !object.jobId || typeof object.workItemId !== "string" || !object.workItemId) throw new DomainError("invalid_input", "任务回执标识无效");
  const fence = requireJsonObject(object.fence);
  exactKeys(fence, ["workItemId", "runId", "attemptId", "generation", "owner", "managerEpoch"], "任务栅栏");
  if (fence.workItemId !== object.workItemId || typeof fence.runId !== "string" || !fence.runId || typeof fence.attemptId !== "string" || !fence.attemptId || typeof fence.owner !== "string" || !fence.owner || typeof fence.generation !== "number" || !Number.isSafeInteger(fence.generation) || fence.generation < 1 || typeof fence.managerEpoch !== "number" || !Number.isSafeInteger(fence.managerEpoch) || fence.managerEpoch < 0) throw new DomainError("invalid_input", "任务栅栏字段无效");
  const input = requireJsonObject(object.input);
  return { jobId: object.jobId, workItemId: object.workItemId, fence: { workItemId: fence.workItemId, runId: fence.runId, attemptId: fence.attemptId, generation: fence.generation, owner: fence.owner, managerEpoch: fence.managerEpoch }, input };
}

export function createJobService(authority: AuthorityPort, host: Principal): JobService {
  if (host.role !== "host") throw new DomainError("authorization_error", "JobService 只能绑定 host");
  return {
    async enqueue(input: JobInput): Promise<JobRef> {
      if (input.engagementId !== host.engagementId) throw new DomainError("authorization_error", "任务不属于当前宿主 Engagement");
      const result = await authority.dispatch("eb.job.enqueue", host, { engagementId: input.engagementId, requestId: randomUUID(), kind: input.kind, input: input.input, inputDigest: input.inputDigest, processingAuthorizationRef: input.processingAuthorizationRef, budget: input.budget });
      return { jobId: String(result.jobId), workItemId: String(result.workItemId) };
    },
    async claim(jobId: string, owner?: Principal): Promise<JobExecution | null> {
      assertOwner(host, owner);
      const result = await authority.dispatch("eb.job.claim", host, { engagementId: host.engagementId, jobId });
      const execution = parseClaim(result);
      if (execution && execution.fence.owner !== host.id) throw new DomainError("authorization_error", "执行栅栏 owner 不属于固定宿主");
      return execution;
    },
    async commit(execution: JobExecution, result: JsonObject): Promise<JsonObject> {
      if (execution.fence.owner !== host.id) throw new DomainError("authorization_error", "执行栅栏 owner 不属于固定宿主");
      return authority.dispatch("eb.job.commit", host, { engagementId: host.engagementId, requestId: randomUUID(), execution: execution as unknown as JsonObject, result });
    },
  };
}
