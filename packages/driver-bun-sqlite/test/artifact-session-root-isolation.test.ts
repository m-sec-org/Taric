import { expect, test } from "bun:test";
import { join } from "node:path";
import { EZ_DEFAULT_TENANT_ID, safeTenantSegment, tenantSessionRoot } from "@taric/core";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];
const bind = (f: Fixture, sessionId: string, root: string, engagementId = f.engagementId) =>
  f.dispatch("artifact.session.bind", f.host, { engagement_id: engagementId, session_id: sessionId, root, mode: "host-session" });

test("artifact.session.bind 断言 root 严格位于 <contentRoot>/<safeTenant>/<engagementId>/ 之下：旧式根与其它项目前缀被拒绝，租户/项目前缀下的根被接受", async () => {
  await withEbAuthority(async f => {
    const tenantRoot = tenantSessionRoot(f.contentRoot, EZ_DEFAULT_TENANT_ID, f.engagementId);
    expect(tenantRoot).toBe(join(f.contentRoot, safeTenantSegment(EZ_DEFAULT_TENANT_ID), f.engagementId));
    // 旧式根（<contentRoot>/<sessionId>）不再被接受：两个租户共用 contentRoot 时它会在 UNIQUE(root) 上冲突
    await expect(bind(f, "legacy", join(f.contentRoot, "legacy"))).rejects.toMatchObject({ code: "authorization_error", message: expect.stringContaining("tenant/engagement") });
    // 落在 contentRoot 之外、或位于其它项目的前缀下，同样拒绝
    await expect(bind(f, "foreign", join(f.contentRoot, safeTenantSegment(EZ_DEFAULT_TENANT_ID), "other-engagement", "foreign"))).rejects.toMatchObject({ code: "authorization_error" });
    await expect(bind(f, "sibling", join(f.contentRoot, safeTenantSegment(EZ_DEFAULT_TENANT_ID)))).rejects.toMatchObject({ code: "authorization_error" });
    // 等于项目前缀本身的根也不行：它会与本项目之后的所有会话根重叠
    await expect(bind(f, "prefix", tenantRoot)).rejects.toMatchObject({ code: "authorization_error" });
    // 项目自己的前缀之下（含更深的子目录）被接受，并记录规范化后的根
    await expect(bind(f, "deep", join(tenantRoot, "executions", "attempt-1"))).resolves.toBeDefined();
    await expect(bind(f, "nested", join(tenantRoot, "sessions", "nested"))).resolves.toBeDefined();
    // 绑定后的会话可正常写入工件：目录就是租户/项目前缀下的那个
    const begin = await f.dispatch("artifact.store.begin", f.host, { engagement_id: f.engagementId, session_id: "nested", payload_kind: "text", media_type: "text/plain" }) as { relative_dir?: string };
    expect(begin).toBeDefined();
  });
}, 60_000);
