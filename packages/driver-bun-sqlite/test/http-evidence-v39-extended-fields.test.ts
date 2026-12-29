import { expect, test } from "bun:test";
import { digest } from "../../core/dist/index.js";
import { withEbAuthority, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareToolExecution, toolReceipt } from "./helpers/tool-effects.ts";

async function submitHttpResult(f: any, p: any, editEnvelope: (envelope: any) => any) {
  await f.dispatch("eb.action.begin", p.host, p.begin);
  const receipt = await toolReceipt(f, p, editEnvelope);
  const bytes = JSON.stringify({ version: "eb.action.result/1", engagementId: p.engagementId, fence: p.execution.fence, receipt });
  const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, p.sessionId, bytes, p.host);
  const request = {
    engagementId: p.engagementId,
    requestId: receipt.requestId,
    requestDigest: receipt.requestDigest,
    effectId: receipt.effectId,
    resultRef: artifact.content_ref,
    resultDigest: digest(receipt.result),
  };
  return { receipt, request };
}

test("v39 HTTP 完整证据放行 rawRequestTarget、elapsedMs 与 passiveSignals", async () => {
  await withEbAuthority(async f => {
    const p = await prepareToolExecution(f);
    const { receipt, request } = await submitHttpResult(f, p, envelope => ({
      ...envelope,
      request: { ...envelope.request, rawRequestTarget: "/login?next=%2Fadmin" },
      response: {
        ...envelope.response,
        elapsedMs: 42,
        passiveSignals: { missingHeaders: ["csp"], setCookieFlags: ["httponly"] },
      },
    }));
    const settled = await f.dispatch("eb.action.result", p.host, request);
    expect(settled).toMatchObject({ created: true, entry: { state: "result", receipt } });
  });
});

test("v39 HTTP 完整证据拒绝负值 elapsedMs、超长 rawRequestTarget 与未知键", async () => {
  await withEbAuthority(async f => {
    const p1 = await prepareToolExecution(f);
    const { request: badElapsed } = await submitHttpResult(f, p1, envelope => ({
      ...envelope,
      response: { ...envelope.response, elapsedMs: -1 },
    }));
    await expect(f.dispatch("eb.action.result", p1.host, badElapsed)).rejects.toMatchObject({ code: "authorization_error" });
  });

  await withEbAuthority(async f => {
    const p2 = await prepareToolExecution(f);
    const { request: unknownKey } = await submitHttpResult(f, p2, envelope => ({
      ...envelope,
      response: { ...envelope.response, bogus: 1 },
    }));
    await expect(f.dispatch("eb.action.result", p2.host, unknownKey)).rejects.toMatchObject({ code: "authorization_error" });
  });

  await withEbAuthority(async f => {
    const p3 = await prepareToolExecution(f);
    const { request: tooLongRaw } = await submitHttpResult(f, p3, envelope => ({
      ...envelope,
      request: { ...envelope.request, rawRequestTarget: "x".repeat(8193) },
    }));
    await expect(f.dispatch("eb.action.result", p3.host, tooLongRaw)).rejects.toMatchObject({ code: "authorization_error" });
  });
});
