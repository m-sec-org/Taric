import type { DockerContainerInfo } from "../../src/runtime/docker-runtime.js";

export function assertWorkerContainerPolicy(options: { AutoRemove?: boolean; User?: string; ReadonlyRootfs?: boolean; SecurityOpt?: string[]; CapDrop?: string[]; PidsLimit?: number; Memory?: number; NanoCpus?: number; Binds?: string[]; Image?: string; WorkingDir?: string }): void {
  if (options.AutoRemove !== false) throw new Error("Worker 容器必须关闭 AutoRemove");
  if (!options.User || options.User === "0" || options.User === "root" || options.User.startsWith("0:")) throw new Error("Worker 容器必须使用非 root 用户");
  if (options.ReadonlyRootfs !== true) throw new Error("Worker 根文件系统必须只读");
  if (!options.SecurityOpt?.includes("no-new-privileges:true")) throw new Error("Worker 必须启用 no-new-privileges");
  if (!options.CapDrop?.includes("ALL")) throw new Error("Worker 必须 drop 全部 capability");
  if (!options.PidsLimit || !options.Memory || !options.NanoCpus) throw new Error("Worker 必须具备资源上限");
  if (!options.WorkingDir || options.WorkingDir !== "/workspace") throw new Error("Worker 必须固定 workspace");
  if (options.Binds?.some((bind) => bind.includes("docker.sock") || bind === "/:/host")) throw new Error("Worker 不得挂载 Docker socket 或宿主根目录");
  if (!options.Image?.includes("@sha256:")) throw new Error("Worker 镜像必须固定 digest");
}

export async function withTestContainer(run: (info: DockerContainerInfo) => Promise<void>): Promise<void> {
  if (process.platform !== "linux") {
    console.warn("真实 Docker 容器验收仅支持 Linux，当前平台已跳过");
    return;
  }
  if (process.env.EZ_BUDDY_DOCKER_TEST !== "1") {
    console.warn("未设置 EZ_BUDDY_DOCKER_TEST=1，真实 Docker 容器验收保持 pending");
    return;
  }
  throw new Error("真实 Docker 客户端尚未由部署注入；不得以 fake 客户端冒充 Linux 认证");
}

export function runningInfo(id: string, labels: Record<string, string>): DockerContainerInfo {
  return { Id: id, Created: new Date().toISOString(), Config: { Labels: labels }, State: { Status: "running", Running: true, StartedAt: new Date().toISOString(), FinishedAt: "" } };
}

