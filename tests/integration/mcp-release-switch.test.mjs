// 새 판본이 설치되면 이미 열린 대화의 MCP 도구가 새 판본 프로세스로 넘어가는지 검증한다.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { releaseSwitch, serveTools } from "../../packages/runtime/mcp.mjs";

function installation(t) {
  const root = mkdtempSync(join(tmpdir(), "agent-one-switch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = (text) => {
    const hash = createHash("sha256").update(text).digest("hex");
    const dir = join(root, "releases", hash);
    mkdirSync(join(dir, "platform", "windows"), { recursive: true });
    writeFileSync(join(dir, "windows-release.json"), text);
    writeFileSync(join(dir, "platform", "windows", "operate.mjs"), "");
    return { hash, dir };
  };
  const activate = (hash) => writeFileSync(join(root, "installation.json"), "\uFEFF" + JSON.stringify({ active: hash }));
  return { root, release, activate };
}

test("releaseSwitch starts the newly installed release's entry with the same arguments", (t) => {
  const { root, release, activate } = installation(t);
  const old = release("old"), fresh = release("fresh");
  activate(old.hash);
  const started = [];
  const argv = ["node.exe", join(old.dir, "platform", "windows", "operate.mjs"), "C:\\config.json", "producer", "C:\\orca.exe"];
  const next = releaseSwitch({ packageRoot: old.dir, argv, execArgv: ["--experimental-sqlite"], platform: "win32",
    start: (...args) => (started.push(args), {}) });
  assert.equal(next(), undefined, "no switch while the running release is active");
  activate("f".repeat(64));
  assert.equal(next(), undefined, "an unverified release is never started");
  activate(fresh.hash);
  assert.ok(next());
  assert.deepEqual(started[0].slice(0, 2), ["node.exe",
    ["--experimental-sqlite", join(fresh.dir, "platform", "windows", "operate.mjs"), "C:\\config.json", "producer", "C:\\orca.exe"]]);
  // 설치 폴더 밖(개발 checkout)에서는 넘기지 않는다.
  assert.equal(releaseSwitch({ packageRoot: join(root, "checkout"), argv, platform: "win32" }), undefined);
});

test("serveTools hands the open conversation over to the new release and announces the changed tool list", async (t) => {
  // 새 판본 대신 tools/list에 새 도구 하나를 돌려주는 작은 MCP 프로세스를 띄운다.
  const fake = `import {createInterface} from "node:readline";
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line); if (!("id" in m)) continue;
  const result=m.method==="initialize" ? {protocolVersion:"2025-06-18",capabilities:{tools:{}},serverInfo:{name:"new"}}
    : m.method==="tools/list" ? {tools:[{name:"nas_script_run",inputSchema:{type:"object"}}]} : {};
  process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result})+"\\n");
}`;
  let ready = false, children = [];
  const nextRelease = () => {
    if (!ready) return;
    const child = spawn(process.execPath, ["--input-type=module", "--eval", fake], { stdio: ["pipe", "pipe", "inherit"] });
    children.push(child);
    return child;
  };
  t.after(() => children.forEach((child) => child.kill()));
  const input = new PassThrough(), output = new PassThrough();
  const lines = [];
  output.on("data", (chunk) => lines.push(...chunk.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line))));
  const serving = serveTools({ hasLibrarian: false }, "producer", { nextRelease, input, output, checkEvery: 0, childExited: () => {} });
  const request = (id, method) => input.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: { protocolVersion: "2025-06-18" } }) + "\n");
  const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(check()); };
  request(1, "initialize");
  await until(() => lines.some((line) => line.id === 1));
  assert.equal(lines.find((line) => line.id === 1).result.capabilities.tools.listChanged, true);
  request(2, "tools/list");
  await until(() => lines.some((line) => line.id === 2));
  assert.ok(!lines.find((line) => line.id === 2).result.tools.some((tool) => tool.name === "nas_script_run" && !tool.description));
  // 새 판본이 설치된 뒤의 요청은 새 프로세스가 답하고, 도구 목록이 바뀌었다는 알림이 먼저 간다.
  ready = true;
  request(3, "tools/list");
  await until(() => lines.some((line) => line.id === 3));
  assert.ok(lines.some((line) => line.method === "notifications/tools/list_changed"));
  assert.deepEqual(lines.find((line) => line.id === 3).result.tools.map((tool) => tool.name), ["nas_script_run"]);
  assert.ok(!lines.some((line) => line.id === "agent-one-release-switch"), "the handshake reply stays internal");
  assert.equal(children.length, 1);
  input.end();
  await serving;
});
