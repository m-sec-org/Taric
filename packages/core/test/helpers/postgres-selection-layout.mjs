/** 独立目录夹具：主键只以 engagement_id 为键列，允许额外 INCLUDE 列。 */
export function selectionPrimaryKey(schema, overrides = {}) {
  return {
    table_schema: schema, table_name: "eb_planner_authorization_selections",
    contype: "p", condeferrable: false, condeferred: false, convalidated: true,
    indisprimary: true, indisunique: true, indisvalid: true, indisready: true,
    indislive: true, indimmediate: true, indnkeyatts: 1, key_column: "engagement_id",
    ...overrides,
  };
}

export const invalidSelectionPrimaryKeys = [
  ["缺少主键", null],
  ["仅有唯一约束", { contype: "u", indisprimary: false }],
  ["索引无效", { indisvalid: false }],
  ["索引未就绪", { indisready: false }],
  ["索引正在删除", { indislive: false }],
  ["可延迟但默认立即", { condeferrable: true, indimmediate: false }],
  ["默认延迟", { condeferrable: true, condeferred: true, indimmediate: false }],
  ["复合主键", { indnkeyatts: 2 }],
  ["错误键列", { key_column: "policy_digest" }],
  ["其他 schema 同名表", { table_schema: "another_authority" }],
  ["同 schema 其他表", { table_name: "another_selection" }],
  ["非主键索引", { indisprimary: false }],
  ["非唯一索引", { indisunique: false }],
  ["未验证约束", { convalidated: false }],
  ["非立即唯一性", { indimmediate: false }],
];
