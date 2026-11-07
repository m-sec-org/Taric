import type { JsonObject } from "./json.js";
import type { Fence, Principal } from "./identity.js";

export type JobInput = { kind: string; engagementId: string; input: JsonObject; inputDigest: string; processingAuthorizationRef: string; budget: JsonObject };
export type JobRef = { jobId: string; workItemId: string };
export type JobExecution = JobRef & { fence: Fence; input: JsonObject };
export type JobService = {
  enqueue(input: JobInput): Promise<JobRef>;
  claim(jobId: string, owner?: Principal): Promise<JobExecution | null>;
  commit(execution: JobExecution, result: JsonObject): Promise<JsonObject>;
};
