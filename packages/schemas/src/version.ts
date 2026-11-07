/** Phase 1 存储/API schema 版本。唯一来源，避免 index/registry 循环依赖。 */
export const SCHEMA_VERSION = "1.0.0" as const;

/** EZ-Buddy 生命周期扩展独立于上游 API 版本。 */
export const EZ_BUDDY_LIFECYCLE_VERSION = "ez-buddy-lifecycle/1" as const;
