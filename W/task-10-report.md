# P0-10 Docker 启动归属与物理停止证明报告

## RED

先加入 `tests/integration/linux/physical-stop.test.ts` 与 `tests/integration/linux/launch-recovery.test.ts`，覆盖创建回执丢失、零/多 effect 候选、start 回执丢失、immutable ID 不匹配、绑定未持久化时禁止 start、错身份 stop、停止超时、SIGTERM 无效及成功退出证明。实现前测试因 `src/runtime/docker-runtime.ts` 与 `src/runtime/physical-reconcile.ts` 缺失而无法满足合同。

## GREEN

新增 `DockerClient`/`DockerContainer` 注入边界和持久 `RuntimeIdentityStore`。`DockerRuntime` 完成：

- create 使用固定 `engine/run/launch-effect/incarnation` 标签，创建回执异常时按 effect 查找唯一候选；零或多个候选拒绝重建。
- create 先完成持久绑定，start 只接受精确绑定身份并先记录持久 start-attempt；processStartIdentity 仅从 null 补齐一次。仅有 create、没有可信 start-attempt 的 Docker `created` 状态返回 `unknown`。
- 创建回执查回同时匹配 effect、run 和 incarnation；跨 run 或旧 incarnation 候选不会被绑定。
- Docker 请求固定 digest 镜像、非 root、只读根、no-new-privileges、drop ALL capability、workspace、pids/memory/cpu 限制和 `AutoRemove:false`。
- observe/stop 核对 immutable ID、Created、State 和归属标签；Docker 失联、超时、身份不符或启动身份不可证明均返回 `unknown`，不使用 CLI 进程退出作为容器退出证明。
- stop 只有 Docker 已退出且注入的私有执行树/通道/归属盘点全部完成时才产生 `exited`。

`physical-reconcile.ts` 复用既有 `RuntimeIdentity`/`PhysicalObservation` 严格 schema。`tests/helpers/container.ts` 提供 Worker 安全策略断言及真实 Docker 测试边界：非 Linux 或未设置 `EZ_BUDDY_DOCKER_TEST=1` 时保持 skipped/pending，不能把 fake client 结果算作 Linux 认证。`deploy/worker.Dockerfile` 使用固定格式的镜像 digest、非 root、workspace 入口，未授予 Docker socket 或宿主根目录；该 digest 尚未纳入批准构建产物，不能作为可部署认证依据。

## 验证命令

```text
bun test tests/integration/linux/physical-stop.test.ts tests/integration/linux/launch-recovery.test.ts
10 pass, 0 fail, 16 expect() calls

git diff --check
通过

npm run build
通过

npm run typecheck
通过

npm run verify:matrix
通过，输出 {"ok":true}
```

## 认证边界

本次运行宿主为 macOS；未执行真实 Linux Docker profile，未宣称 Linux Docker、容器退出、Docker daemon 失联恢复或宿主进程树认证通过。仓库未引入 `dockerode`，生产客户端必须由 Linux 部署注入 `DockerClient` 实现；当前提交只认证接口合同、严格身份核对和确定性 fake 测试。
