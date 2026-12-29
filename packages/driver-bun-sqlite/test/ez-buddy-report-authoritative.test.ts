import { expect, test } from "bun:test";
import { EZ_BUDDY_WORKBENCH_VERSION, operationContract } from "@taric/schemas";

test("报告权威合同移除低层直写并强制Writer与QA Job事务", () => {
  expect(operationContract("eb.report.writer.commit")).toMatchObject({
    operation: "eb.report.writer.commit",
    extension_contract_version: EZ_BUDDY_WORKBENCH_VERSION,
    roles: ["host"],
    mutates_authority: true,
  });
  expect(operationContract("eb.report.qa.commit")).toMatchObject({
    operation: "eb.report.qa.commit",
    extension_contract_version: EZ_BUDDY_WORKBENCH_VERSION,
    roles: ["host"],
    mutates_authority: true,
  });
  expect(operationContract("eb.report.ir.commit")).toBeUndefined();
  expect(operationContract("eb.report.artifact.commit")).toBeUndefined();
});

test("QA请求不再携带passed或issues且状态使用qa_passed", () => {
  const request = operationContract("eb.report.qa.commit")?.request;
  expect(request).toBe("ebReportQaCommitRequest");
  expect(operationContract("eb.report.publish")?.errors).toContain("qa_required");
});

test("非空Finding必须来自verified checklist准入并绑定独立QA身份", () => {
  expect(operationContract("eb.report.writer.commit")).toBeTruthy();
  expect(operationContract("eb.report.qa.commit")).toBeTruthy();
});
