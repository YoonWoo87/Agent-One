// 기존 프로젝트별 NAS 직접 배포 명령과 원본 요청 검증을 제공한다.
import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {isAbsolute, join} from "node:path";
import {promisify} from "node:util";

const run = promisify(execFile);
const requestPattern = /^[a-f0-9]{32}$/u;
const shaPattern = /^[a-f0-9]{40}$/u;
const local = ["--environment","local","--json"];
const trustedCli = "import runpy,sys; module, root = sys.argv[1:3]; sys.path.insert(0,root); sys.argv = [module,*sys.argv[3:]]; runpy.run_module(module,run_name='__main__',alter_sys=True)";
const travelBaseline = 'import json; from operations.pc_delivery.local_direct_cli import rpc; print(json.dumps(rpc("baseline")))';
const v3Baseline = 'import json,sys; from pathlib import Path; from scripts.nas.direct_delivery import remote; print(json.dumps(remote(json.loads(Path(sys.argv[1]).read_bytes()),"baseline",{})))';

export const deploymentAdapters = Object.freeze({
  v2:Object.freeze({source:"v2-local-direct", module:"tools.v2_local_direct.cli", success:"succeeded",
    terminal:["succeeded","failed","needs_rebase","active_changed","rolled_back","recovery_required","rejected"]}),
  v3:Object.freeze({source:"v3-local-direct", module:"scripts.nas.direct_delivery", success:"succeeded",
    terminal:["succeeded","failed","rolled_back","recovery_required","needs_rebase"]}),
  travel:Object.freeze({source:"travel-local-direct", module:"operations.pc_delivery.local_direct_cli", success:"deployed",
    terminal:["deployed","prepared","needs_rebase","failed","recovery_required"]}),
});

function adapterFor(project) {
  return Object.hasOwn(deploymentAdapters,project) ? deploymentAdapters[project] : undefined;
}

export function parseDeploymentReply(route, raw) {
  const adapter = adapterFor(route.project);
  if (!adapter || raw?.request_id !== route.requestId ||
      (route.project === "travel" && (raw.kind !== "travel-delivery" || !requestPattern.test(raw.nonce ?? ""))))
    throw Error("NAS reply does not match the registered request");
  const state = route.project === "v2" ? raw.status : raw.state;
  if (state === "absent") return {state,terminal:false};
  if (raw.sha !== route.candidate) throw Error("NAS reply does not match the registered candidate");
  if (typeof state !== "string" || !/^[a-z_]+$/u.test(state)) throw Error("Invalid NAS reply state");
  const reason = typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim() :
    typeof raw.error === "string" && raw.error.trim() ? raw.error.trim() :
    typeof raw.result?.reason === "string" && raw.result.reason.trim() ? raw.result.reason.trim() : undefined;
  return {state,terminal:adapter.terminal.includes(state),reference:route.project === "travel" ? raw.nonce : raw.request_id,
    ...(reason ? {reason} : {})};
}

async function cliOutput(executable, argv, cwd, timeout) {
  const options = {cwd,timeout,maxBuffer:262144,windowsHide:true};
  let stdout;
  try { ({stdout} = await run(executable,argv,options)); }
  catch (error) {
    if (!Number.isInteger(error.code) || !error.stdout) throw Error("Registered deployment command unavailable");
    ({stdout} = error);
  }
  const rows = stdout.trim().split(/\r?\n/u);
  try { return JSON.parse(rows.at(-1)); }
  catch { throw Error("Registered deployment command returned no structured receipt"); }
}

export async function runDeploymentCommand(route, action, input={}) {
  const adapter = adapterFor(route.project);
  if (!adapter || !isAbsolute(route.readerRoot)) throw Error("Invalid deployment adapter binding");
  const {python="python",readerRoot,clientConfig} = route;
  const safe = ["-E","-s","-B"];
  const command = [...safe,"-m",adapter.module,...(route.project === "v3" && clientConfig ? ["--config",clientConfig] : [])];
  if (action === "baseline") {
    const args = route.project === "travel" ? [...safe,"-c",travelBaseline] :
      route.project === "v3" ? [...safe,"-c",v3Baseline,clientConfig ?? "C:/ProgramData/OptlevCI/private/direct-v3/client.json"] :
        [...command,"baseline"];
    return cliOutput(python,args,readerRoot,45000);
  }
  if (!requestPattern.test(input.requestId ?? "")) throw Error("Invalid NAS request ID");
  if (action === "status") return cliOutput(python,[...command,"status","--request",input.requestId],readerRoot,45000);
  if (action !== "submit" || !shaPattern.test(input.candidate ?? "")) throw Error("Unsupported deployment action");
  if (![input.main,input.active].every(value => shaPattern.test(value ?? ""))) throw Error("Both expected NAS baseline SHAs are required");
  const args = [...command,"submit","--sha",input.candidate,"--request",input.requestId,"--local-report",input.localReport,
    "--expect-main",input.main,"--expect-active",input.active];
  if (route.project === "travel") args.push("--bundle",input.bundle);
  if (!isAbsolute(input.checkout ?? "")) throw Error("An exact registered candidate checkout is required");
  return cliOutput(python,["-I","-B","-c",trustedCli,adapter.module,readerRoot,...args.slice(safe.length+2)],
    input.checkout,360000);
}

export function openNasDeployment({dir, db, scope, orca, nativeSession, command=runDeploymentCommand, makeId=()=>randomUUID().replaceAll("-",""), failureLimit=2}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_nas_request (
    scope TEXT NOT NULL, project TEXT NOT NULL, item INTEGER NOT NULL, item_uid TEXT NOT NULL,
    chat TEXT NOT NULL, bot TEXT NOT NULL, candidate TEXT NOT NULL, request_id TEXT NOT NULL, nas_request_id TEXT,
    baseline TEXT NOT NULL, last_state TEXT, last_reason TEXT, updated_at INTEGER,
    PRIMARY KEY(scope,project,item_uid,candidate), UNIQUE(scope,project,request_id)
  ) STRICT`);
  const existingCols = new Set(db.prepare("PRAGMA table_info(runtime_nas_request)").all().map(c => c.name));
  if (!existingCols.has("last_state")) db.exec("ALTER TABLE runtime_nas_request ADD COLUMN last_state TEXT");
  if (!existingCols.has("last_reason")) db.exec("ALTER TABLE runtime_nas_request ADD COLUMN last_reason TEXT");
  if (!existingCols.has("updated_at")) db.exec("ALTER TABLE runtime_nas_request ADD COLUMN updated_at INTEGER");
  const insert = db.prepare(`INSERT INTO runtime_nas_request
    (scope,project,item,item_uid,chat,bot,candidate,request_id,baseline) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(scope,project,item_uid,candidate) DO NOTHING`);
  const byCandidate = db.prepare("SELECT * FROM runtime_nas_request WHERE scope=? AND project=? AND item_uid=? AND candidate=?");
  const byId = db.prepare("SELECT * FROM runtime_nas_request WHERE scope=? AND project=? AND item_uid=? AND (request_id=? OR nas_request_id=?)");
  const byItem = db.prepare("SELECT * FROM runtime_nas_request WHERE scope=? AND project=? AND item_uid=? ORDER BY COALESCE(updated_at, 0) ASC, rowid ASC");
  const bindId = db.prepare("UPDATE runtime_nas_request SET nas_request_id=? WHERE scope=? AND project=? AND request_id=? AND nas_request_id IS NULL");
  const updateState = db.prepare("UPDATE runtime_nas_request SET last_state=?, last_reason=?, updated_at=? WHERE scope=? AND project=? AND request_id=?");
  const list = db.prepare("SELECT * FROM runtime_nas_request WHERE scope=?");

  async function registration() {
    try {
      const data = JSON.parse(await readFile(join(dir,"nas-deployment.json"),"utf8"));
      if (!data || Array.isArray(data) || typeof data !== "object") throw Error("Invalid private NAS deployment registration");
      return data;
    } catch (error) { if (error.code === "ENOENT") return {}; throw error; }
  }

  async function binding(input) {
    if (!nativeSession) throw Error("Use the original authenticated Orca secretary chat");
    if (!Number.isSafeInteger(input.itemNumber) || input.itemNumber < 1) throw Error("Invalid Orca Item number");
    const response = await orca(["bot","item","show",String(input.itemNumber),...local]);
    const item = response?.ok && response.result?.item;
    if (!item || item.number !== input.itemNumber || item.chat?.id !== nativeSession || item.chat.gone ||
        !item.owner?.botId || item.assignee?.botId !== item.owner.botId) throw Error("Use the original authenticated Orca secretary chat");
    const config = await registration();
    const route = adapterFor(input.project) && Object.hasOwn(config,input.project) ? config[input.project] : undefined;
    if (!route || route.chat !== nativeSession || route.bot !== item.owner.botId || !isAbsolute(route.readerRoot ?? "") ||
        (route.python !== undefined && !isAbsolute(route.python)) ||
        (route.clientConfig !== undefined && (input.project !== "v3" || !isAbsolute(route.clientConfig))))
      return {item,reason:"deployment_not_registered"};
    return {item,route:{...route,project:input.project}};
  }

  async function baseline(route) {
    const raw = await command(route,"baseline");
    const main = route.project === "travel" ? raw?.main_sha : raw?.main;
    const active = route.project === "travel" ? raw?.active_release : raw?.active;
    if (![main,active].every(value => shaPattern.test(value ?? ""))) throw Error("NAS baseline is unverified");
    return {main,active};
  }

  function matches(row, item) {
    return row?.item === item.number && row.chat === item.chat.id && row.bot === item.owner.botId;
  }

  function recordState(project, requestId, state, reason) {
    updateState.run(state ?? null, reason ?? null, Date.now(), scope, project, requestId);
  }

  async function inspect(route, row) {
    const requestId = row.nas_request_id ?? row.request_id;
    try {
      const raw = await command(route,"status",{requestId});
      const result = parseDeploymentReply({...route,requestId,candidate:row.candidate},raw);
      recordState(route.project, row.request_id, result.state, result.reason);
      return {...result,requestId,originalClientRequestId:row.request_id,candidate:row.candidate};
    } catch {
      return {state:"submission_unconfirmed",requestId,originalClientRequestId:row.request_id,candidate:row.candidate};
    }
  }

  async function evaluateGuards(route, item) {
    const rows = byItem.all(scope, route.project, item.uid).filter(row => matches(row, item));
    const adapter = adapterFor(route.project);
    for (const row of rows) {
      if (row.last_state === "recovery_required") {
        const refreshed = await inspect(route, row);
        if (refreshed.state === "recovery_required") {
          return {
            state: "recovery_required_blocked",
            blockingRequestId: refreshed.requestId,
            blockingCandidate: row.candidate,
            ...(refreshed.reason ? {reason: refreshed.reason} : {})
          };
        }
      }
    }
    const updatedRows = byItem.all(scope, route.project, item.uid).filter(row => matches(row, item));
    const streaks = new Map();
    for (const row of updatedRows) {
      if (row.last_state === adapter?.success) {
        streaks.clear();
        continue;
      }
      if ((row.last_state === "failed" || row.last_state === "recovery_required") && row.last_reason) {
        const listForReason = streaks.get(row.last_reason) ?? [];
        listForReason.push(row.nas_request_id ?? row.request_id);
        streaks.set(row.last_reason, listForReason);
      }
    }
    for (const [repeatedReason, requestIds] of streaks.entries()) {
      if (requestIds.length >= failureLimit) {
        return {state: "circuit_breaker_open", repeatedReason, failureCount: requestIds.length, requestIds};
      }
    }
    return undefined;
  }

  async function preflight(input) {
    const {item,route,reason} = await binding(input);
    if (reason) return {state:reason,project:input.project,version:item.version};
    try {
      const base = await baseline(route);
      const guard = await evaluateGuards(route, item);
      return {state:"connected",project:route.project,version:item.version,
        submissionEnabled:route.anchoredSubmit === true && (route.project !== "v3" || route.fixedRequestId === true),
        ...base,
        ...(guard ? {guard} : {})};
    }
    catch { return {state:"deployment_connection_unverified",project:route.project,version:item.version}; }
  }

  async function submit(input) {
    const {item,route,reason} = await binding(input);
    if (reason) return {state:reason};
    if (item.version !== input.expectedVersion) return {state:"item_changed",version:item.version};
    if (!["in_progress","working"].includes(item.status) || !shaPattern.test(input.candidate ?? ""))
      throw Error("An active Item and an exact candidate are required");
    let row = byCandidate.get(scope,route.project,item.uid,input.candidate);
    if (row) {
      if (!matches(row,item)) throw Error("Existing request belongs to a different deployment binding");
      return inspect(route,row);
    }
    const guard = await evaluateGuards(route, item);
    if (guard) return guard;
    const proof = route.approved && Object.hasOwn(route.approved,input.candidate) && route.approved[input.candidate];
    if (route.anchoredSubmit !== true) return {state:"submission_not_enabled"};
    if (!proof || proof.itemUid !== item.uid || !isAbsolute(proof.localReport ?? "") || !isAbsolute(proof.checkout ?? "") ||
        (route.project === "travel" && !isAbsolute(proof.bundle ?? "")) ||
        (route.project === "v3" && route.fixedRequestId !== true)) return {state:"candidate_not_registered"};
    const current = await baseline(route);
    if (proof.main !== current.main || proof.active !== current.active) return {state:"baseline_changed",...current};
    const latest = await binding(input);
    if (latest.reason || latest.item.uid !== item.uid || latest.item.version !== item.version || latest.item.status !== item.status ||
        JSON.stringify(latest.route) !== JSON.stringify(route)) return {state:"item_changed",version:latest.item.version};
    const requestId = makeId();
    const added = insert.run(scope,route.project,item.number,item.uid,item.chat.id,item.owner.botId,input.candidate,requestId,JSON.stringify(current));
    row = byCandidate.get(scope,route.project,item.uid,input.candidate);
    if (!matches(row,item)) throw Error("Existing request belongs to a different deployment binding");
    if (!added.changes) return inspect(route,row);
    try {
      const raw = await command(route,"submit",{requestId,candidate:input.candidate,localReport:proof.localReport,bundle:proof.bundle,checkout:proof.checkout,...current});
      const official = raw?.request_id;
      if (route.project === "v3" && official !== requestId && requestPattern.test(official ?? "") && raw.sha === input.candidate) {
        parseDeploymentReply({...route,requestId:official,candidate:input.candidate},raw);
        bindId.run(official,scope,route.project,requestId);
        row = byCandidate.get(scope,route.project,item.uid,input.candidate);
      }
      const parsed = parseDeploymentReply({...route,requestId:row.nas_request_id ?? requestId,candidate:input.candidate},raw);
      recordState(route.project, requestId, parsed.state, parsed.reason);
      return { ...parsed, requestId:row.nas_request_id ?? requestId,originalClientRequestId:requestId,candidate:input.candidate };
    } catch {
      return inspect(route,row);
    }
  }

  async function status(input) {
    const {item,route,reason} = await binding(input);
    if (reason) return {state:reason};
    if (!requestPattern.test(input.requestId ?? "")) throw Error("Invalid NAS request ID");
    const row = byId.get(scope,route.project,item.uid,input.requestId,input.requestId);
    if (matches(row,item)) return inspect(route,row);
    const history = route.history && Object.hasOwn(route.history,input.requestId) && route.history[input.requestId];
    if (history?.itemUid !== item.uid || !shaPattern.test(history?.candidate ?? "")) return {state:"request_not_registered"};
    insert.run(scope,route.project,item.number,item.uid,item.chat.id,item.owner.botId,history.candidate,input.requestId,"{}");
    const synced = byId.get(scope,route.project,item.uid,input.requestId,input.requestId);
    return inspect(route, synced ?? {request_id:input.requestId,candidate:history.candidate});
  }

  async function replyRoutes() {
    const config = await registration();
    return list.all(scope).flatMap(row => {
      const adapter = adapterFor(row.project);
      const route = Object.hasOwn(config,row.project) && config[row.project];
      if (!adapter || !route || route.chat !== row.chat || route.bot !== row.bot || !isAbsolute(route.readerRoot ?? "")) return [];
      return [{...route,source:adapter.source,project:row.project,item:row.item,itemUid:row.item_uid,chat:row.chat,botId:row.bot,
        requestId:row.nas_request_id ?? row.request_id,candidate:row.candidate}];
    });
  }
  async function observeWait(item) {
    for (const route of await replyRoutes()) {
      if (route.project!=="travel" || route.itemUid!==item.uid || route.item!==item.number ||
          route.chat!==item.chat.id || route.botId!==item.owner.botId) continue;
      try {
        const result=parseDeploymentReply(route,await command(route,"status",{requestId:route.requestId}));
        if (["pending","running"].includes(result.state))
          return {note:`Agent-One [travel-local-direct:${route.requestId}] 원래 NAS 요청 회신`};
      } catch { /* Pending status must be read from the original protected route. */ }
    }
  }
  return {preflight,submit,status,replyRoutes,observeWait};
}
