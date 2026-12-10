import test from "node:test";
import assert from "node:assert/strict";
import { SqliteAuthorityDriver } from "../dist/sql-driver.js";
import { countOccupiedSolverJobs } from "../dist/ez-buddy/planner-capacity.js";

const engagementId = "count-project";
const timestamp = "2026-11-18T00:00:00.000Z";

// 仅构造隔离SQLite的只读计数输入，不代表合法执行、成功结果或物理停止存证。
async function withCountInput(jobs, runs, verify) {
  const sql = new SqliteAuthorityDriver();
  try {
    await sql.ready;
    // P0-C：eb_ L2 插入受租户绑定触发器保护；只读计数夹具先为全部涉及项目补默认租户绑定。
    for (const id of new Set([engagementId, ...jobs.map(job => job.engagementId ?? engagementId)])) {
      await sql.run("INSERT OR IGNORE INTO eb_tenants(tenant_id,body,created_at) VALUES('local-single-tenant','{\"tenantId\":\"local-single-tenant\"}',?)", timestamp);
      await sql.run("INSERT OR IGNORE INTO eb_engagement_tenants(engagement_id,tenant_id) VALUES(?,'local-single-tenant')", id);
    }
    for (const job of jobs) await sql.run(
      "INSERT INTO eb_jobs(job_id,engagement_id,work_item_id,kind,input_digest,input_body,budget_body,status,active_run_ref) VALUES(?,?,?,?,?,?,?,?,?)",
      job.id, job.engagementId ?? engagementId, `work:${job.id}`, job.kind ?? "solver", "只读计数夹具", "{}", "{}", job.status, job.activeRunRef ?? null,
    );
    for (const run of runs) {
      const job = jobs.find(job => job.id === run.jobId);
      await sql.run(
        "INSERT INTO work_runs(run_id,work_item_id,engagement_id,status,generation,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
        run.id, `work:${run.jobId}`, job.engagementId ?? engagementId, run.status, 1, "{}", timestamp, timestamp,
      );
    }
    const before = await sql.all("SELECT * FROM eb_jobs ORDER BY job_id");
    const beforeRuns = await sql.all("SELECT * FROM work_runs ORDER BY run_id");
    const affected = sql.metrics().rows_affected;
    await sql.transaction("read", async () => {
      const current = await sql.all("SELECT * FROM eb_jobs WHERE engagement_id=?", engagementId);
      await verify(await countOccupiedSolverJobs(sql, engagementId, current));
    });
    assert.equal(sql.metrics().rows_affected, affected, "计数查询不得写入域行");
    assert.deepEqual(await sql.all("SELECT * FROM eb_jobs ORDER BY job_id"), before);
    assert.deepEqual(await sql.all("SELECT * FROM work_runs ORDER BY run_id"), beforeRuns);
  } finally {
    await sql.close();
  }
}

test("同Job多条非终态Run按Job去重且不依赖active_run_ref", async () => {
  await withCountInput(
    [{ id: "multi", status: "completed", activeRunRef: "terminal" }],
    [{ id: "first", jobId: "multi", status: "running" }, { id: "second", jobId: "multi", status: "claimed" }, { id: "terminal", jobId: "multi", status: "completed" }],
    count => assert.equal(count, 1),
  );
});

test("仅R中的Job在没有queued或running状态及active_run_ref时仍占一槽", async () => {
  await withCountInput(
    [{ id: "run-only", status: "blocked" }],
    [{ id: "run", jobId: "run-only", status: "checkpointed" }],
    count => assert.equal(count, 1),
  );
});

test("Q与R交集中的同一Solver Job只占一槽", async () => {
  await withCountInput(
    [{ id: "overlap", status: "running", activeRunRef: "run" }],
    [{ id: "run", jobId: "overlap", status: "running" }],
    count => assert.equal(count, 1),
  );
});

test("仅Q中的queued和running Job各占一槽", async () => {
  await withCountInput([{ id: "queued", status: "queued" }, { id: "running", status: "running" }], [], count => assert.equal(count, 2));
});

test("所有四种终态Run均不计入R且不覆盖独立Q占用", async () => {
  const statuses = ["completed", "failed", "cancelled", "lost"];
  const jobs = statuses.map(status => ({ id: status, status: "completed", activeRunRef: `run:${status}` }));
  const runs = statuses.map(status => ({ id: `run:${status}`, jobId: status, status }));
  await withCountInput(jobs, runs, count => assert.equal(count, 0));
  await withCountInput([...jobs, { id: "still-queued", status: "queued" }], runs, count => assert.equal(count, 1));
});

test("非Solver Job及其他项目的Job和Run均不占本项目Solver容量", async () => {
  const jobs = ["planner", "review", "board", "writer", "qa"].map(kind => ({ id: kind, kind, status: "running", activeRunRef: `run:${kind}` }));
  jobs.push({ id: "other-project", kind: "solver", status: "queued", engagementId: "another-project" });
  const runs = jobs.map(job => ({ id: `run:${job.id}`, jobId: job.id, status: "running" }));
  await withCountInput(jobs, runs, count => assert.equal(count, 0));
});

test("多Run与Q交集去重后精确容量边界为占用Job数加批次大小", async () => {
  await withCountInput(
    [{ id: "overlap", status: "running", activeRunRef: "current" }, { id: "queued", status: "queued" }],
    [{ id: "current", jobId: "overlap", status: "running" }, { id: "another", jobId: "overlap", status: "blocked" }],
    count => {
      assert.equal(count, 2);
      assert.equal(count + 2 <= 4, true, "恰好剩余两槽时允许两单元批次");
      assert.equal(count + 3 <= 4, false, "多一单元时拒绝整批");
      assert.equal(count >= 2, true, "调度器在没有空槽时不建立新任务");
    },
  );
});
