# P0-08 加密持久收件与独立 spool I/O

## 阶段

- `RED`：2026-11-07，`bun test tests/contract/intake/spool.test.ts tests/integration/authority/spool-reopen.test.ts`，退出码 `1`；实现缺失，`0 pass / 2 fail`，日志为两个测试无法导入 `src/runtime/spool.ts`。
- `IMPLEMENTED`：新增严格 DeliveryEnvelope、固定 spool policy、AES-256-GCM 加密记录、原子耐久提交、ACK receipt 和独立 worker 子进程；已确认交付的 ID 不能重新入队。
- `FIX-RED`：评审指出 worker 并发竞态、初始化按 chunk 解析、任意 JSON body、ACK/临时状态边界和无界 IPC；新增并发、拆分/合并 framing、合法/坏 EbReportContent、receipt 冲突、严格时间和 canonical round-trip 负例后先复现失败。
- `FIX-GREEN`：worker 改为有界串行队列，双端统一换行 framing 与 1 MiB UTF-8 frame、32 inflight/64 queued 限制；超时登记 unknown；正文严格 EbReportContent，ACK receipt 限 128 KiB 且计入 quota，冷重开核对所有状态、文件名和 ACK 残留。
- `FIX2-GREEN`：framing 按单个换行帧限制，合并多个合法小帧不再按 chunk 总长误杀；已有 receipt 仅对缺失正文幂等清理，损坏/坏 tag 残留返回 integrity；put 与 ack 均按 records+acks 总字节执行 quota。
- `FIX3-GREEN`：截断正文、无效头 JSON、坏头字段等所有结构损坏统一返回 `integrity_error`；仅缺失正文返回 `gap` 并允许 ACK 幂等清理，ACK 不再吞结构损坏。
- `VERIFIED`：指定 Bun 用例、模块 TypeScript 检查、全仓 build/typecheck/matrix 已执行。

## 实现边界

- DeliveryEnvelope 只允许六字段；body 严格符合公开 `EbReportContent` 字段、UUIDv7 fence、报告 base64、检查项、证据和历史水位，作为完整 JSON canonical UTF-8 保存，`payloadHash` 必须匹配明文 SHA-256。未知字段、非法 UTF-8、坏 tag、正文篡改、同 ID 异正文/异 hash、缺少旧密钥、半写临时文件均明确拒绝。
- 每条记录使用随机 12 字节 nonce、AES-256-GCM 16 字节 tag，AAD 为版本化 `ez-buddy-spool/1:<id>:<payloadHash>`。默认策略为总量 256 MiB、单 envelope 8 MiB、终态预留 32 MiB、待交付告警期 7 天；过期只告警，不删除未 ACK 正文。
- 密钥首次初始化以 0600 创建并同步；已有记录而密钥缺失时返回 `key_missing`。正文和 authority receipt 均使用临时文件写入、FileHandle `sync`、原子 rename 和目录 `sync`。
- `put` 只返回 `pending_commit`。`ack` 先持久化 authority receipt，再删除正文；冷重开扫描只返回未 ACK envelope，缺正文的 ACK 返回 `gap`。
- `spool-worker.ts` 由 `spool.ts` 通过 `spawn(process.execPath, [workerPath, "--worker"])` 启动为独立 Bun 子进程，worker 内串行处理有界队列；双端限制 1 MiB UTF-8 frame、32 inflight/64 queued，pending 响应也限 1 MiB。超时操作标记 unknown；主进程停止路径对 worker 请求设 500ms 上限，挂起后直接终止，不阻塞 Supervisor stop。P0-07 OwnerLock/UDS 合同未修改。

## 精确验证记录

| argv | 退出码 | 结果与噪声 |
| --- | ---: | --- |
| `bun test tests/contract/intake/spool.test.ts tests/integration/authority/spool-reopen.test.ts` | 0 | `11 pass / 0 fail / 25 expect`；覆盖合法/坏 EbReportContent、严格 UTC、并发同 ID、拆分初始化帧、合并响应帧、receipt 冲突、损坏 ACK 残留、ACK 占额 quota、冷重开、ACK 持久删除、ACK 落盘后删除中断恢复、已确认 ID 重入队、坏 tag、密钥缺失、半写、配额和终态预留。stderr 仅 worker 关闭期间无业务错误。 |
| `bun test tests/integration/authority/spool-reopen.test.ts` | 0 | `7 pass / 0 fail / 10 expect`；新增覆盖 ACK 残留截断、无效头 JSON、坏头字段的完整性错误映射。 |
| `bun test tests/contract/intake/spool.test.ts` | 0 | `5 pass / 0 fail / 8 expect`；契约与 worker framing/并发场景通过。 |
| `npx tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck src/types/delivery.ts src/config/spool-policy.ts src/runtime/spool.ts src/runtime/spool-worker.ts` | 0 | 新增模块类型检查通过。 |
| `npm run build` | 0 | 五个 workspace 构建通过。 |
| `npm run typecheck` | 0 | 五个 workspace 类型检查通过。 |
| `npm run verify:matrix` | 0 | 输出 `{"ok":true,...}`；该矩阵是既有 Authority 扩展矩阵，不冒充 spool 认证。 |
| `bun test` | 1 | 全仓 `320 pass / 5 skip / 155 fail / 58 errors`；失败噪声来自既有 Bun 环境缺少 `node:sqlite`，以及 Bun 对既有 `node:test` 嵌套/skip 用例的限制。P0-08 指定测试未失败。 |

## 未认证边界

当前宿主为 macOS。Linux `flock`、systemd 资源故障域、Linux peer credentials 和双独立 Supervisor 竞争仍沿用 P0-07 的 `pending/skip` 结论；不能把本地 Bun 子进程测试当作 Linux 生产认证。SpoolProof 仍是 P0-05 recovery 消费的独立签名材料，本任务不伪造 Authority accepted。
