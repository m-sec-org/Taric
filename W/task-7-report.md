# Task 7：Supervisor 独占归属、IPC 与物理身份

## 实现范围

- `src/types/runtime.ts` 建立公开恢复合同的 `RuntimeIdentity` 两态、`PhysicalObservation` 五种结果、逐字段身份比较、观察语义校验和 `SupervisorClient` 接口。
- `src/runtime/incarnation.ts` 提供严格 Linux UUID 形态的 `boot_id` 读取、固定 inode 锁文件句柄（拒绝符号链接）、持久 incarnation 的临时文件写入、`sync`、原子替换和目录同步。
- `src/runtime/supervisor.ts` 提供本地 Supervisor 门、失败可重试且并发共享的停止操作、观察校验以及 Linux `flock --exclusive --nonblock` 监管进程入口；父进程打开并把同一锁 fd 传给 `flock`，不启动第二个 Manager。
- `src/runtime/supervisor-ipc.ts` 提供版本化、有 requestId、UTF-8 字节消息上限、单调时钟绝对 deadline、逐 run 能力绑定的单请求 UDS 协议。服务端必须持有 owner lock handle，活跃 socket 拒绝覆盖、stale socket 可清理；未使用 Bun 私有 socket 句柄或虚构 peer credentials。
- 合同测试覆盖容器/boot/未绑定身份复用拒绝、`never_started`/`running`/`absent` 语义、旧 incarnation、旧协议、错误 peer、错误能力、慢速分片/额外帧、活跃/stale UDS 和真实 UDS 负例。Linux 双 Supervisor helper 与测试已准备。

## 实际验证

- `bun test tests/contract/intake/identity.test.ts`：退出码 0，5 pass。
- `bun test tests/contract/intake/identity.test.ts tests/contract/runtime tests/integration/linux/supervisor-owner.test.ts`：退出码 0，21 pass，4 skip，35 assertions；4 个 skip 均因当前宿主 `Darwin 22.6.0 x86_64` 不是 Linux。
- `./node_modules/.bin/tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --types node src/types/runtime.ts src/runtime/incarnation.ts src/runtime/supervisor.ts src/runtime/supervisor-ipc.ts`：退出码 0。
- `npm run build`：退出码 0。
- `npm run typecheck`：退出码 0（现有 workspace）。
- `npm run verify:matrix`：退出码 0，输出 `{"ok":true,...}`。
- `npm test`：退出码 1。基线 `@taric/schemas` 和 `@taric/mcp` 既有测试要求生命周期扩展 schema 顶层 `type: object` 与 `additionalProperties/unevaluatedProperties: false`，当前批准包输出不满足；该失败不涉及本任务新增文件。

## Profile 与未认证项

当前只有 macOS 开发环境。Darwin 上的 UDS 文件权限、协议分片/绝对 deadline、错误 peer 回调和能力拒绝已实测；不能据此宣称 Linux `SO_PEERCRED`、`flock` 双真实进程、旧 incarnation/写失败、systemd 单元或独立故障域通过。Linux owner 测试保持 4 个 skip，准确原因是 `process.platform !== "linux"`。批准 Bun 1.3.13 Linux 镜像、Linux 原生 peer helper、systemd 默认 profile 和 Docker 独立资源域均保持 pending；未使用普通容器或宿主 daemon 观测冒充认证。

## 边界

Supervisor 只管理自身 gate/观察/停止合同，未创建 Manager、Docker 或 spool 权威；P0-05 的 effect/recovery schema 未修改。生产入口先以 `O_NOFOLLOW` 打开固定锁句柄，再将同一 fd 交给 Linux `flock`；内部 owner 函数不导出，boot_id/持久 incarnation 任一失败都不会公布 ready。

## 提交

提交：`监管：修复锁、身份与进程通道边界`。
