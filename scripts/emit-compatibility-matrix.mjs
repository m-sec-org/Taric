#!/usr/bin/env node
/**
 * 聚合既有来源生成可机读兼容矩阵，供宿主 CI 校验版本配对（宿主运行时 /
 * 宿主二进制 / Taric）。矩阵只做聚合，不引入第二事实源：core 版本取
 * packages/core/package.json，API 契约与 schema 版本取 @taric/schemas，
 * 存储契约与认证宿主集合取 @taric/core。
 *
 * 用法：
 *   node scripts/emit-compatibility-matrix.mjs           # 生成/刷新根目录 compatibility-matrix.json
 *   node scripts/emit-compatibility-matrix --check       # 校验已发布矩阵与来源一致（漂移即失败）
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTER_CONTRACT_VERSION, API_CONTRACT_VERSION, SCHEMA_VERSION, EZ_BUDDY_LIFECYCLE_VERSION, EZ_BUDDY_WORKBENCH_VERSION, contractNames, operationContracts } from "../packages/schemas/dist/src/index.js";
import { AUTHORITY_STORAGE_CONTRACT_VERSION, AUTHORITY_SQL_SCHEMA_VERSION, EZ_BUDDY_LIFECYCLE_CONFORMANCE_VERSION, EZ_BUDDY_LIFECYCLE_CONFORMANCE_SCENARIO, runtimeImplementationDigest, TARIC_COMPATIBILITY_MANIFEST } from "../packages/core/dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piEvidence = JSON.parse(readFileSync(join(root, "docs/benchmarks/pi-1.5.0-live.json"), "utf8"));
const piHostCommit = "f9a26365568127461c47a07a37dcb42c140a3ac5";
const piRequiredChecks = ["real_pi_rpc_process_starts", "taric_extension_loaded_by_real_pi_extension_api", "pi_1_5_schema_coercion_and_diagnostics", "real_pi_rpc_command_surface_available", "current_taric_adapter_matches_live_pi_version"];
if (piEvidence.version !== "taric-third-party-host-live-verification/2" ||
    piEvidence.host?.package !== "@earendil-works/pi-coding-agent" || piEvidence.host?.version !== "1.5.0" || piEvidence.host?.commit !== piHostCommit ||
    piEvidence.evidence?.upstream_tag !== "v1.5.0" || piEvidence.evidence?.upstream_commit !== piHostCommit ||
    piEvidence.schema?.package !== "@earendil-works/pi-schema" || piEvidence.schema?.version !== "1.5.0" ||
    piEvidence.release_review?.extension_api !== "ExtensionAPI.on/registerTool" || !piEvidence.release_review?.tool_validation?.includes("pi-schema") ||
    !Array.isArray(piEvidence.checks) || piRequiredChecks.some((id) => !piEvidence.checks.some((check) => check.id === id && check.passed === true)) ||
    !Array.isArray(piEvidence.limitations) || piEvidence.limitations.length === 0 || "package_root" in (piEvidence.evidence ?? {})) {
  throw new Error("Pi 1.5.0 certification requires a passing, path-scrubbed live report at docs/benchmarks/pi-1.5.0-live.json");
}
const readPackage = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const corePackage = readPackage("packages/core/package.json");
const schemasPackage = readPackage("packages/schemas/package.json");
const drivers = ["packages/driver-bun-sqlite/package.json"].map((path) => {
  const manifest = readPackage(path);
  if (!manifest.taric?.runtime) throw new Error(`${manifest.name} package.json must declare taric.runtime`);
  return {
    name: manifest.name,
    version: manifest.version,
    runtime: manifest.taric.runtime,
    exports: Object.keys(manifest.exports ?? {}),
    peer_dependencies: manifest.peerDependencies ?? {},
    runtime_dependencies: manifest.dependencies ?? {},
  };
});
const knownSchemas = new Set(contractNames);
for (const contract of operationContracts) {
  for (const field of ["request", "response"]) {
    if (!knownSchemas.has(contract[field])) throw new Error(`${contract.operation} references unknown ${field} contract ${contract[field]}`);
  }
}

const matrix = {
  extensions: [{ version: EZ_BUDDY_LIFECYCLE_VERSION, implementation_digest: runtimeImplementationDigest(), sql_schema_version: AUTHORITY_SQL_SCHEMA_VERSION, runtime_conformance_version: EZ_BUDDY_LIFECYCLE_CONFORMANCE_VERSION, runtime_scenario: EZ_BUDDY_LIFECYCLE_CONFORMANCE_SCENARIO, operations: operationContracts.filter(({ operation }) => operation.startsWith("eb.")).map(({ operation }) => operation), evidence: ["packages/driver-bun-sqlite/test/ez-buddy-activation.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-jobs.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-report.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-review.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-reviewer.test.ts"], certification_scope: "仅当前元组下已执行的扩展用例；运行时探针仅覆盖激活与签名盘点，报告原子性由独立 SQLite 用例验证；审核来源冻结、Reviewer 执行 CAS 与决策映射由真实 Bun SQLite 用例验证；上游宿主认证不包含此扩展" }, { version: EZ_BUDDY_WORKBENCH_VERSION, storage_contract_version: AUTHORITY_STORAGE_CONTRACT_VERSION, sql_schema_version: AUTHORITY_SQL_SCHEMA_VERSION, contracts: contractNames.filter(name => /^(?:planner|eb(?:Engagement|Bootstrap|Asset|TestItem|Scope|Plan|TestPlan|Coverage|Transport|ToolEffect|Action|Board|Candidate|Collab|Roster|Reviewer|ReviewAuditSummary|RecordObservation|DisposeObservation|QueryObservations|Observation|EvidencePosition|FrozenAuditSource|AuditSource|AuditSummary|Assignment|Finalization|Source|Residual|Checkpoint|RunReclaim|RunRelay))/.test(name)), operations: operationContracts.filter(({ operation }) => /^eb\.(engagement|asset|test-item|scope|plan|planner|coverage|action|board|candidate|collab|roster|review|assignment|finalization|source|residual|checkpoint|run)\./.test(operation)).map(({ operation }) => operation), evidence: ["packages/driver-bun-sqlite/test/ez-buddy-workbench-contracts.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-engagement-control.test.ts", "packages/core/test/postgres.test.mjs", "packages/core/test/postgres-runtime-readiness.test.mjs", "packages/driver-bun-sqlite/test/ez-buddy-planner-decision.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-planner-snapshot.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-engagement-bootstrap.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-engagement-coverage.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-engagement-archive.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-engagement-lifecycle.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-tool-contract.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-tool-effects.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-scope-admission.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-board.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-candidate-barrier.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-candidate-consumer.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-reviewer.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-review-audit-summary.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-review-observations.test.ts", "packages/driver-bun-sqlite/test/ez-buddy-finalization.test.ts"], certification_scope: "真实 Bun SQLite 验证工作台项目槽位、原生资源、真实范围正文、不可变计划、原生覆盖单元、授权选择、Board CAS/ACL、Candidate intake/consumer/barrier、Planner 快照、Reviewer/Assignment 决策、操作员冻结审计摘要、签名来源分页、人工观察修订与并发 CAS、审阅正文 UTF-8 预算、封板/来源冻结/残余处置合同；PostgreSQL 授权选择布局门和只读就绪检查使用本地夹具验证；宿主认证另行执行" }],
  schema_version: SCHEMA_VERSION,
  core_version: corePackage.version,
  api_contract_version: API_CONTRACT_VERSION,
  adapter_contract_version: ADAPTER_CONTRACT_VERSION,
  storage_contract_version: AUTHORITY_STORAGE_CONTRACT_VERSION,
  runtime_dependency_closure: {
    "@taric/schemas": { version: schemasPackage.version, exports: Object.keys(schemasPackage.exports ?? {}), runtime_dependencies: schemasPackage.dependencies ?? {} },
    "@taric/core": { version: corePackage.version, exports: Object.keys(corePackage.exports ?? {}), runtime_dependencies: corePackage.dependencies ?? {} },
  },
  drivers,
  operations: operationContracts.map(({ operation, roles, request, response, errors, idempotent, mutates_authority, engagement_scoped, capability }) => ({
    operation, roles, request_schema: request, response_schema: response, errors, idempotent, mutates_authority, engagement_scoped,
    ...(capability ? { capability } : {}),
  })),
  certified_hosts: Object.fromEntries(Object.entries(TARIC_COMPATIBILITY_MANIFEST.hosts).map(([id, host]) => [id, {
    state: host.state,
    package: host.package ?? null,
    version: host.version ?? null,
    commit: host.commit ?? null,
    certified_versions: host.certified_versions ?? (host.version ? [host.version] : []),
    contract: host.contract ?? null,
  }])),
};
const serialized = `${JSON.stringify(matrix, null, 2)}\n`;
const outputIndex = process.argv.indexOf("--output");
const target = outputIndex === -1 ? join(root, "compatibility-matrix.json") : resolve(process.cwd(), process.argv[outputIndex + 1] ?? "");

if (process.argv.includes("--check")) {
  const published = readFileSync(target, "utf8");
  if (published !== serialized) {
    process.stderr.write("compatibility matrix is stale; regenerate with: node scripts/emit-compatibility-matrix.mjs\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ ok: true, matrix }));
} else {
  writeFileSync(target, serialized);
  process.stdout.write(serialized);
}
