import { spawnLockedSupervisor, type LockedSupervisorOptions, type LockedSupervisorProcess } from "../../src/runtime/supervisor.js";

export type SupervisorProcess = LockedSupervisorProcess;

export async function startSupervisorProcess(options: LockedSupervisorOptions): Promise<SupervisorProcess> {
  if (process.platform !== "linux") throw new Error("Linux 监管测试在非 Linux 环境跳过");
  return spawnLockedSupervisor(options);
}
