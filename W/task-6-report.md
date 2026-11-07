# P0-06 任务报告

## 实施范围

- `src/service/taric/authority.ts` 以 `BunSqliteAuthorityDriver` 注入真实 Core，固定 `contentRoot/.taric-context-cursor-key.v1`，强制可信 `reconciliationKey`，通过全局 operator 的真实 `engagement.init` 取得 ID，再形成 scoped identities。
- `src/service/taric/compatibility.ts` 从当前安装包导出的 registry/schema/版本及本仓三包完整字节重新计算 observed，逐项校验批准摘要、sha512 和 SRI；Core 错误保留为 `DomainError`。
- `src/service/lifecycle/jobs.ts` 固定批准 host，复用 `eb.job.enqueue/claim/commit`，不接受模型切换 owner。
- `tests/helpers` 提供真实 Authority、冷重开、批准身份、回环目标和正式 scope/coverage/activation/ready/assignment/job claim fixture。
- `scripts/build-taric-release.ts`、`scripts/import-taric-release.ts` 生成并校验 `vendor/taric` 三个固定 tgz；`patches/taric/p0-06-approved-extension.patch` 保存当前已审查 Taric 扩展补丁。

## 验证记录

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `bun run build:taric-release` | 0 | 生成 schemas/core/driver 三包、manifest、完整 SHA-512/SRI |
| `bun run import:taric-release` | 0 | 三包字节、长度、SRI 全部匹配 |
| `bun test tests/integration/authority/embedding.test.ts` | 0 | 6 pass；覆盖 registry 摘要拒绝、真实租约、双冷重开、越权身份、错误 cursor 路径、缺批准包 |
| `npm run build` | 0 | Taric workspace 五包构建通过 |
| `npm run typecheck` | 0 | Taric workspace 五包类型检查通过 |
| `bunx tsc --noEmit --types node,bun-types ...` | 0 | P0-06 宿主源码、fixture、脚本定向检查通过 |
| `npm run verify:matrix` | 0 | 当前扩展矩阵摘要一致 |
| `bun install` | 0 | 生成 `bun.lock`；当前 Taric workspace 保留 workspace 解析，固定 tgz 由导入脚本消费 |

## 噪声、跳过与边界

- 首次 RED 按要求在适配器/helper 缺失时失败；实现后同一用例转为 GREEN。
- `capture.observation` 的 fixture 使用 Taric 真实 schema；为避免伪造 ID，测试记录通过 Authority 的受信 fixture 构造入口创建，未直接写 SQL。
- 未运行网络下载或外部 registry 发布；包来自当前工作树实际 `dist`，没有复用旧 tarball。
- 当前测试使用 Bun SQLite 与本机临时目录；没有把 SQLite 结果冒充 Linux/Docker/多主机/PostgreSQL 生产认证。`verify:matrix` 仅说明当前扩展摘要和已执行范围，宿主 profile 仍未认证。
- 构建日志中的 npm/Bun 版本和既有矩阵 JSON 是工具链输出，不包含 reconciliation key；密钥不写入 manifest、请求或报告。

## 修复轮 1（FIX_BASE=`06ad48835e0fcde8337229fc7910d3c63d6a5db9`）

- C1：新增 `vendor/taric/consumer/package.json`、冻结 `vendor/taric/consumer/bun.lock` 和 `probe.mjs`。`bun run import:taric-release --verify-runtime` 在隔离目录执行 `bun install --frozen-lockfile`，解析路径实际为 `vendor/taric/consumer/node_modules/@taric/{schemas,core,driver-bun-sqlite}`；随后设置 `EZ_BUDDY_TARIC_RUNTIME_ROOT`，Authority 动态加载这三个已安装包并完成真实 Engagement bootstrap。脚本 finally 删除 `node_modules` 和 probe 数据，不提交运行时目录。
- I1：`observeCompatibility` 不再 spread expected；从 `release-metadata.json`、实际三包字节和实际安装 Core/schemas 导出常量显式构造 observed，并独立计算 `approvedBuildDigest`。测试覆盖 registry、upstream、patch、approval、toolchain、conformance 篡改拒绝及包闭包缺失拒绝。
- I2：`AuthorityPort.bootstrap` 移除 reconciliation key；生产 AuthorityPort 移除任意 `fixtureCreateRecord`。测试专用 `TestAuthorityContext` 在 helper 闭包中承载 key 和受信 fixture seed，不出现在生产端口对象或 `Object.keys`。
- M1：dispatch 直接执行 `requireJsonObject(response.data)`；Core `publicArtifactMetadata` 同时过滤未定义可选字段，保证真实 JSON 响应不需要宿主静默修剪。
- M2：JobService claim 对 null、顶层字段、fence 字段、generation/epoch、input 和额外字段执行严格 wire 校验；malformed claim 测试先 RED 后 GREEN。

修复轮命令与结果：

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `bun run build:taric-release` | 0 | 重建三包；Core tgz 447837 bytes，manifest approved digest=`sha256:1790e4ef0f32395a421280cceb884b7c0eb885ef2117e6b04d722ef085555468` |
| `bun run import:taric-release --verify-runtime` | 0 | frozen lock 安装 23 packages；隔离 consumer 实际运行包校验通过 |
| `bun test tests/integration/authority/embedding.test.ts tests/integration/authority/clean-consumer.test.ts tests/service/lifecycle/jobs.test.ts` | 0 | 10 pass，15 assertions |
| `npm run typecheck` | 0 | 五个 Taric workspace 类型检查通过 |
| `npm run verify:matrix` | 0 | 矩阵重新生成并校验通过；implementation digest=`sha256:089de901c82de3005dcaba530f162a78cabbc64c4a0623426f8206134ca89b1e` |

首次修复 RED 的精确失败包括：缺少 `release-metadata.json`、observed upstream 仍为篡改值、bootstrap 暴露 `reconciliationKey`、malformed claim 未拒绝、consumer probe 从 workspace 解析而非隔离 node_modules。上述失败均已由对应实现和 GREEN 命令闭合。
