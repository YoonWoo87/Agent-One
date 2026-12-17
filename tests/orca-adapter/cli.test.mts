// 설치판이 제공하는 명령 계약을 안전한 대체 호출로 연결하는지 확인한다.
import assert from "node:assert/strict";
import test from "node:test";
import { negotiateOrcaCommand, probeOrcaReportRoute, resolveOrcaCaller } from "../../packages/orca-adapter/cli.mts";

test("resolves a native caller only through its own current coordinator", async () => {
  const call=async (args:readonly string[])=>{
    assert.deepEqual(args,["orchestration","run-current","--environment","local","--full","--json"]);
    return {ok:true,result:{run:{coordinator_handle:"orca_session_id:native-secretary"}}};
  };
  assert.equal((await resolveOrcaCaller(call,{})).nativeSession,"native-secretary");
  const other=async()=>({ok:true,result:{run:{coordinator_handle:"term_reports"}}});
  assert.equal((await resolveOrcaCaller(other,{})).terminalHandle,undefined);
  assert.equal((await resolveOrcaCaller(async()=>({ok:false}),{})).nativeSession,undefined);
  // 조회가 끝나지 않아도 MCP 시작을 붙잡지 않는다.
  const started=Date.now();
  assert.equal((await resolveOrcaCaller(()=>new Promise(()=>{}),{},50)).nativeSession,undefined);
  assert.ok(Date.now()-started<2_000);
});

test("selects either documented argument form for the same Orca session", () => {
  const args = ["agent", "read", "orca_session_id:sample", "--limit", "100", "--environment", "local", "--json"];
  const positional = "orca agent read\nUsage: orca agent read <id> --environment <selector> --limit <n> --json";
  assert.deepEqual(negotiateOrcaCommand(args, positional), args);
  assert.deepEqual(negotiateOrcaCommand(args, positional + "\n--id <id>"),
    [...args.slice(0, 2), "--id", ...args.slice(2)]);
});

test("selects a supported route for the configured Run only and fences an incompatible sender", () => {
  const args = ["orchestration", "inbox", "--terminal", "run:run_sample", "--environment", "local", "--full", "--json"];
  const help = "orca orchestration inbox\nOptions: --run --environment --full --json";
  assert.deepEqual(negotiateOrcaCommand(args, help), ["orchestration", "inbox", "--run", "run_sample",
    "--environment", "local", "--full", "--json"]);
  assert.throws(() => negotiateOrcaCommand(args.map(arg => arg === "run:run_sample" ? "term_sample" : arg), help),
    /Unsupported local Orca contract.*--terminal/);
  assert.throws(() => negotiateOrcaCommand(["orchestration", "send", "--body-file", "-", "--environment", "local", "--json"],
    "orca orchestration send\nOptions: --body --environment --json"), /--body-file/);
});

test("uses actual structured status and inbox responses, with no version comparison", async () => {
  await probeOrcaReportRoute(async args => ({ ok: true, result: args[0] === "status"
    ? { runtime: { reachable: true, appVersion: "1.4.999" } } : { messages: [] } }), "run_sample");
  await assert.rejects(probeOrcaReportRoute(async () => ({ ok: true, result: { runtime: { reachable: false } } }),
    "run_sample"), /Local Orca runtime unavailable/);
});

test("requires the native Item compare-and-set and stdin note contract", () => {
  const args = ["bot", "item", "set", "fixture", "--expected-version", "2", "--status", "waiting",
    "--note-file", "-", "--environment", "local", "--json"];
  const help = "orca bot item set\nOptions: --expected-version --status --note-file --environment --json";
  assert.deepEqual(negotiateOrcaCommand(args, help), args);
  assert.throws(() => negotiateOrcaCommand(args, help.replace("--expected-version ", "")), /--expected-version/);
  assert.throws(() => negotiateOrcaCommand(args, help.replace("--note-file ", "")), /--note-file/);
  const withWake = [...args, "--wake-id", "registered-wake"];
  assert.deepEqual(negotiateOrcaCommand(withWake, help + " --wake-id"), withWake);
  assert.deepEqual(negotiateOrcaCommand(withWake, help), args);
});
