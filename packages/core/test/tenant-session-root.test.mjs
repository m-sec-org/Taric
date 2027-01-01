import test from "node:test";
import assert from "node:assert/strict";
import { safeTenantSegment } from "../dist/index.js";

test("safeTenantSegment：租户 id 映射为确定、单射、不含路径分隔符与点段的目录名", () => {
  assert.equal(safeTenantSegment("tenant-a"), "tenant-a");
  assert.equal(safeTenantSegment("Acme_Corp.2026"), "Acme_Corp.2026");
  // 非法字符按 UTF-16 码元做百分号编码：映射可逆，因此不同租户不会落到同一目录
  assert.equal(safeTenantSegment("tenant/b"), "tenant%2fb");
  assert.equal(safeTenantSegment("tenant\\b"), "tenant%5cb");
  assert.equal(safeTenantSegment("租户"), "%79df%6237");
  // "." / ".." 不能保持原样，否则 <contentRoot>/<tenant>/ 会逃逸或折叠
  assert.equal(safeTenantSegment("."), "%2e");
  assert.equal(safeTenantSegment(".."), "%2e%2e");
  assert.equal(safeTenantSegment("a%2fb"), "a%252fb", "字面 % 会被再编码，因此编码是单射的：a/b 与 a%2fb 落到不同目录");
  // 十六进制必须补足两位：不补零时 "\n"(0x0a) 与 "ª"(0xaa) 都会编码成 %aa，映射不再单射
  assert.equal(safeTenantSegment("a\nb"), "a%0ab");
  assert.equal(safeTenantSegment("aªb"), "a%aab");
  assert.notEqual(safeTenantSegment("a\nb"), safeTenantSegment("aªb"));
  assert.equal(safeTenantSegment("t\u000e9"), "t%0e9");
  assert.notEqual(safeTenantSegment("t\u000e9"), safeTenantSegment("té"));
  for (const tenant of ["tenant-a", "tenant/b", ".", "..", "租户 x", "a%2fb"]) {
    const segment = safeTenantSegment(tenant);
    assert.ok(segment.length > 0 && !segment.includes("/") && !segment.includes("\\") && segment !== "." && segment !== "..", `${tenant} -> ${segment}`);
  }
  const tenants = ["tenant-a", "tenant/b", ".", "..", "租户 x", "a%2fb", "a/b", "Tenant-A"];
  assert.equal(new Set(tenants.map(safeTenantSegment)).size, tenants.length, "样本内映射单射");
  assert.throws(() => safeTenantSegment(""), /tenant/);
  assert.throws(() => safeTenantSegment("  "), /tenant/);
});
