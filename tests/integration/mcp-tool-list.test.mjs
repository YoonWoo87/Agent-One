// 역할별 MCP tools/list가 비서 Item 도구(transfer_item_chat 포함)를 정확히 내보내는지 검증한다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const moduleUrl = new URL("../../packages/runtime/mcp.mjs", import.meta.url).href;

function listTools(role) {
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval",
    `import { serveTools } from ${JSON.stringify(moduleUrl)}; await serveTools({ hasLibrarian: false, checkpointCapture: false }, ${JSON.stringify(role)});`], {
    input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n',
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  const [, listing] = child.stdout.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  return listing.result.tools;
}

test("producer tools/list carries the Item close and chat transfer tools with their input schemas", () => {
  const tools = new Map(listTools("producer").map((tool) => [tool.name, tool]));
  for (const name of ["item_progress", "complete_existing_item", "transfer_item_chat"]) {
    assert.ok(tools.has(name), name + " is missing from the producer tool list");
  }
  const transfer = tools.get("transfer_item_chat");
  assert.deepEqual(Object.keys(transfer.inputSchema.properties), ["itemNumber", "expectedVersion"]);
  assert.deepEqual(transfer.inputSchema.required, ["itemNumber", "expectedVersion"]);
});

test("evaluator tools/list never carries the secretary's Item chat transfer", () => {
  const names = listTools("evaluator").map((tool) => tool.name);
  assert.ok(!names.includes("transfer_item_chat"));
  assert.ok(!names.includes("complete_existing_item"));
});
