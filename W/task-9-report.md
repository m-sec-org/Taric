# Task 9：final 整批准入、Terminal Intake 与独立停止协调

## 阶段

- `RED`：首轮执行 `bun test tests/contract/intake/terminal-batch.test.ts tests/contract/intake/stop-coordinator.test.ts tests/contract/intake/permit-race.test.ts`，退出码 `1`；`0 pass / 3 fail / 3 errors`，噪声为三个测试均无法导入尚不存在的 `src/runtime/admission-gate.ts`。
- `IMPLEMENTED`：新增 `admission-gate.ts`、`terminal-intake.ts`、`stop-coordinator.ts` 和确定性 `FakeClock`；final 批次独占校验、同 hash 关门幂等、异 hash 冲突、permit 绑定和关门后拒绝新 permit 已实现。
- `GREEN`：Terminal Intake 在同步 close/request 后并行启动 spool 和 deliver；spool 只接受 `pending_commit` 回执路径，Authority 明确断连/超时返回 `PENDING_COMMIT`，业务拒绝原样抛出；spool 错误独立 gap 回调且不影响 stop。
- `VERIFIED`：grace 3 秒、hard 10 秒由单调 `FakeClock` 推进；挂起 grace 回调、挂起 spool 和重复 final 均不会重置 hard 期限或重开门。

## 精确验证

| argv | 退出码 | 结果与噪声 |
| --- | ---: | --- |
| `bun test tests/contract/intake/terminal-batch.test.ts tests/contract/intake/stop-coordinator.test.ts tests/contract/intake/permit-race.test.ts` | 0 | `10 pass / 0 fail / 21 expect`；无测试失败，无业务 stderr 噪声。 |
| `npx tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --types node src/runtime/admission-gate.ts src/runtime/stop-coordinator.ts src/runtime/terminal-intake.ts` | 0 | 新增运行时模块严格类型检查通过。 |
| `npm run build` | 0 | 五个 workspace 构建通过；无新增警告。 |
| `npm run typecheck` | 0 | 五个 workspace 类型检查通过。 |
| `npm run verify:matrix` | 0 | 输出 `{"ok":true,...}`；该矩阵为既有 Taric 扩展矩阵，不冒充 Linux 停止认证。 |

## 边界

当前宿主为 macOS Darwin；FakeClock/Promise 合同测试未认证 Linux 信号、systemd 故障域、Docker 物理退出、SO_PEERCRED 或 P0-17 真实期限矩阵。StopCoordinator 只记录本地 grace/hard 动作和可查询状态，物理 exited proof 仍由后续 P0-05/P0-07/P0-10 消费；本地 pending receipt 不冒 Authority `REPORT_ACCEPTED` 或物理 exited。

