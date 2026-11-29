/** Phase 1 存储/API schema 版本。唯一来源，避免 index/registry 循环依赖。 */
export const SCHEMA_VERSION = "1.0.0" as const;

/** EZ-Buddy 生命周期扩展独立于上游 API 版本。 */
export const EZ_BUDDY_LIFECYCLE_VERSION = "ez-buddy-lifecycle/1" as const;

/** 授权渗透测试工作台合同，独立于既有生命周期与上游版本。 */
export const EZ_BUDDY_WORKBENCH_VERSION = "ez-buddy-workbench/25" as const;
