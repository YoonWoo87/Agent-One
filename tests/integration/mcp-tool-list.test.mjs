// 역할별 MCP tools/list가 비서 Item 도구(transfer_item_chat 포함)를 정확히 내보내는지 검증한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const moduleUrl = new URL("../../packages/runtime/mcp.mjs", import.meta.url).href;

function listTools(role, checkpointCapture = false) {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval",
    `import { serveTools } from ${JSON.stringify(moduleUrl)}; await serveTools({ hasLibrarian: false, checkpointCapture: ${checkpointCapture} }, ${JSON.stringify(role)});`], {
    input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  const [, listing] = child.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  return listing.result.tools;
}

test("producer and evaluator evidence tools list an optional independent UNPROVEN or NOT_RUN follow-up link", () => {
  const requiredEvidenceFields = ["goalId", "revision", "candidateSha256", "id", "testId", "expected", "observed", "sourceRef", "verdict"];
  for (const role of ["producer", "evaluator"]) {
    const tool = listTools(role).find(({name}) => name === "evidence");
    assert.ok(tool, role + " evidence tool is missing");
    assert.equal(tool.inputSchema.properties.supersedesEvidenceId.type, "string");
    assert.match(tool.description, /documented PASS from a different submitter.*UNPROVEN or NOT_RUN/);
    assert.match(tool.inputSchema.properties.supersedesEvidenceId.description, /UNPROVEN or NOT_RUN.*different submitter/);
    assert.deepEqual(tool.inputSchema.required, requiredEvidenceFields);
    assert.ok(!tool.inputSchema.required.includes("supersedesEvidenceId"));
  }
});

test("producer tools/list carries the Item close and chat transfer tools with their input schemas", () => {
  const tools = new Map(listTools("producer").map((tool) => [tool.name, tool]));
  for (const name of ["item_progress", "complete_existing_item", "transfer_item_chat"]) {
    assert.ok(tools.has(name), name + " is missing from the producer tool list");
  }
  const transfer = tools.get("transfer_item_chat");
  assert.deepEqual(Object.keys(transfer.inputSchema.properties), ["itemNumber", "expectedVersion", "basis"]);
  assert.deepEqual(transfer.inputSchema.required, ["itemNumber", "expectedVersion"]);
  const stuck = tools.get("list_stuck_item_chats");
  assert.ok(stuck, "list_stuck_item_chats is missing from the producer tool list");
  assert.deepEqual(stuck.inputSchema.required, []);
  assert.match(stuck.description, /Read-only/);
  // 비서가 확인한 완료 근거로 닫을 수 있도록 basis는 선택 입력이다.
  const close = tools.get("complete_existing_item");
  assert.deepEqual(Object.keys(close.inputSchema.properties), ["itemNumber", "expectedVersion", "basis", "evidence"]);
  assert.deepEqual(close.inputSchema.required, ["itemNumber", "expectedVersion"]);
});

test("evaluator tools/list never carries the secretary's Item chat transfer", () => {
  const names = listTools("evaluator").map((tool) => tool.name);
  assert.ok(!names.includes("transfer_item_chat"));
  assert.ok(!names.includes("complete_existing_item"));
  assert.ok(!names.includes("list_stuck_item_chats"));
});

// 설치 점검(platform/windows/setup.ps1)의 기대 목록은 판본의 mcp.mjs에서 나온다. 그래서 도구가 실수로 빠져도 기대 목록이 함께 줄어 점검이 알아채지 못한다.
// 아래 고정 목록이 그 구멍을 막는다. 도구를 일부러 더하거나 빼면 이 목록도 같은 PR에서 함께 고친다(PR 183 검수 권고).
const producerTools = ["advance_item", "assign_rework", "assign_role", "bind_formal_item", "collect_role", "complete_existing_item", "complete_formal_item",
  "evidence", "finish", "goal_status", "item_progress", "link_followup", "list_experiences", "list_stuck_item_chats", "nas_deploy_preflight", "nas_deploy_status", "nas_deploy_submit", "nas_operation_list", "nas_operation_run", "nas_script_run",
  "propose_experience", "read_project_progress", "reassign_role", "record_decision", "record_project_progress", "register_chat_goal", "register_goal", "register_nas_operation", "replace_candidate",
  "replay_archive", "resume_item_wait", "search", "submit", "transfer_item_chat", "wait_role", "withdraw_experience"];
const evaluatorTools = ["evidence", "inspect", "ot", "read_project_progress", "verify_experience"];
const names = (role, checkpointCapture) => listTools(role, checkpointCapture).map((tool) => tool.name).sort();

test("the producer tool list is exactly the fixed list, so a dropped tool fails here", () => {
  assert.deepEqual(names("producer", false), producerTools);
});

test("the producer adds only the two checkpoint tools when checkpoint capture is on", () => {
  assert.deepEqual(names("producer", true), [...producerTools, "checkpoint", "replay_checkpoint"].sort());
});

test("the evaluator tool list is exactly the fixed list", () => {
  assert.deepEqual(names("evaluator", false), evaluatorTools);
});
