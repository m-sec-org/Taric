/** 走正式分派（eb_assignments）的目标执行作业种类：Solver 与 Retester 共用分派校验、并发容量、Tier 1 证据门与物理停止收口。 */
export function isTargetAssignmentJobKind(kind: string): kind is "solver" | "retester" {
  return kind === "solver" || kind === "retester";
}
