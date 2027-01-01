/** 威胁假设状态机：Authority 是唯一事实源；状态只经 sync / 分派绑定 / 审结回写 / 非审终态释放迁移。 */
export type EbHypothesisStatus = "untested" | "verifying" | "confirmed" | "refuted_with_boundary" | "out_of_scope";

/** 单次 sync 的候选假设：由宿主威胁建模（STRIDE 攻击树）按当前表面信号实例化。 */
export type EbHypothesisCandidate = {
  nodeId: string;
  strideCategory: string;
  title: string;
};

export type EbHypothesisSyncRequest = {
  engagementId: string;
  requestId: string;
  /** 当前真实范围修订（宿主经 eb.scope.query 取得）；推进时重开 refuted_with_boundary。 */
  scopeRevision: string;
  /** 宿主对候选集的规范摘要，仅作审计关联，不参与状态判定。 */
  candidateDigest: string;
  candidates: EbHypothesisCandidate[];
};

export type EbHypothesisSyncResult = {
  engagementId: string;
  /** 仅当真实发生插入 / 更新 / 重开 / 自愈时为 true；false 时不写请求回执与审计事件。 */
  mutated: boolean;
  candidateDigest: string;
  scopeRevision: string;
  insertedNodeIds: string[];
  updatedNodeIds: string[];
  reopenedNodeIds: string[];
  /** 当前威胁模型候选集不再包含、且从未派发的假设：转为 out_of_scope（可选字段，旧回执没有）。 */
  descopedNodeIds?: string[];
  releasedNodeIds: string[];
};

/** 分派清单中冻结的假设验证简报：由 Authority 在 createAssignment 之前注入，验收项 id 指向追加的 criterion:N。 */
export type EbHypothesisBrief = { nodeId: string; strideCategory: string; title: string; criterionItemIds: string[] };

export type EbHypothesisItem = {
  nodeId: string;
  strideCategory: string;
  title: string;
  status: EbHypothesisStatus;
  revision: number;
  activeAssignmentIds: string[];
  evidenceRefs: string[];
  boundaryNote: string | null;
  lastScopeRevision: string;
  updatedAt: string;
};

export type EbHypothesisClosure = {
  untested: number;
  verifying: number;
  confirmed: number;
  refutedWithBoundary: number;
  outOfScope: number;
};

export type EbHypothesisQueryRequest = {
  engagementId: string;
  nodeId?: string;
  status?: EbHypothesisStatus;
  cursor?: string | null;
  limit?: number;
};

export type EbHypothesisQueryResult = {
  engagementId: string;
  readSeq: number;
  count: number;
  items: EbHypothesisItem[];
  nextCursor: string | null;
  /** 全项目按状态计数（不受筛选影响），供 Planner 判断假设收敛。 */
  closure: EbHypothesisClosure;
};
