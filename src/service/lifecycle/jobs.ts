import { randomUUID } from "node:crypto";
import type { JsonObject } from "../../types/json.js";
import type { Principal } from "../../types/identity.js";
import { DomainError } from "../../types/errors.js";
import type { AuthorityPort } from "../taric/authority.js";
import type { JobExecution, JobInput, JobRef, JobService } from "../../types/jobs.js";

function assertOwner(expected: Principal, actual?: Principal): void {
  if (actual && (actual.role !== expected.role || actual.id !== expected.id || actual.engagementId !== expected.engagementId)) throw new DomainError("authorization_error", "任务主机必须固定为批准的宿主");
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
      return result as unknown as JobExecution;
    },
    async commit(execution: JobExecution, result: JsonObject): Promise<JsonObject> {
      if (execution.fence.owner !== host.id) throw new DomainError("authorization_error", "执行栅栏 owner 不属于固定宿主");
      return authority.dispatch("eb.job.commit", host, { engagementId: host.engagementId, requestId: randomUUID(), execution: execution as unknown as JsonObject, result });
    },
  };
}
