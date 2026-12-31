// 기존 프로젝트별 NAS 직접 배포 명령과 원본 요청 검증을 제공한다.
import {execFile} from "node:child_process";
import {createHash,createPublicKey,randomUUID,verify} from "node:crypto";
import {createReadStream} from "node:fs";
import {readFile} from "node:fs/promises";
import {isAbsolute, join, parse} from "node:path";
import {pipeline} from "node:stream/promises";
import {promisify} from "node:util";

import {readTrialTurns} from "./trial-turns.mjs";
import {isPaused} from "./item-wait.mjs";
import {findOwnerApproval,readAround} from "./owner-approval.mjs";
import {wakeChat} from "./work-capacity.mjs";

const matchesPattern=(pattern,value)=>typeof value==="string" && pattern.test(value);
const run = promisify(execFile);
const requestPattern = /^[a-f0-9]{32}$/u;
const shaPattern = /^[a-f0-9]{40}$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;
const routeId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const local = ["--environment","local","--json"];
// One NAS takes one deployment at a time, whichever project or Item sends it.
const submittingWindow = 15*60_000;
// 이미지 파일은 1GB를 넘을 수 있어 보내는 시간을 더 준다. 끊긴 접수로 보는 시간(submittingWindow)보다는 짧아야 한다.
const imageSubmitTimeout = 14*60_000;
const staleRunningWindow = 2*60*60_000;
const queueTurnWindow = 30*60_000;
// 관리 스크립트 실행 기록이 running이어도 이 시간이 지나면 끊긴 것으로 본다(nas-script.mjs의 runWindow와 같은 값).
const scriptRunWindow = 13*60_000;
const queueForgetWindow = 24*60*60_000;
export const trialSource="travel-signed-admin";
const trialOperation="travel-item129-test-controller";
const trialDomain="agent-one-travel-protected-reply.v1\0";
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const exactKeys=(value,keys)=>value && Object.keys(value).length===keys.length &&
  keys.every(key=>Object.hasOwn(value,key));
const sortedJson=value=>JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0)));

function trialBinding(route) {
  return {operation:trialOperation,project:"travel",request_id:route.requestId,review_parent:route.reviewParent,
    controller:route.controller,phase:route.phase,item_number:route.item,item_uid:route.itemUid,bot_id:route.botId,
    chat:route.chat,candidate:route.candidate,image_digest:route.imageDigest,input_sha256:route.inputSha256};
}

export function validateTrialRoute(route) {
  if (route?.source!==trialSource || route.project!=="travel" ||
      !matchesPattern(requestPattern,route.requestId) || !matchesPattern(requestPattern,route.reviewParent) ||
      route.requestId===route.reviewParent || !matchesPattern(shaPattern,route.candidate) ||
      !matchesPattern(/^sha256:[a-f0-9]{64}$/u,route.imageDigest) || !matchesPattern(sha256Pattern,route.inputSha256) ||
      !["install","prepare-web","execute"].includes(route.phase) || route.item!==129 ||
      ![route.controller,route.issuer,route.itemUid,route.botId,route.chat].every(value=>typeof value==="string" && routeId.test(value)) ||
      !absoluteExecutable(route.reader) || !matchesPattern(sha256Pattern,route.readerSha256) ||
      !matchesPattern(sha256Pattern,route.publicKeySha256) || typeof route.publicKey!=="string" ||
      !route.publicKey.startsWith("-----BEGIN PUBLIC KEY-----"))
    throw Error("Invalid protected trial registration");
  const key=createPublicKey(route.publicKey);
  if (key.asymmetricKeyType!=="ed25519" || digest(key.export({type:"spki",format:"der"}))!==route.publicKeySha256)
    throw Error("Protected trial issuer key does not match its registration");
  return key;
}

function decodeBase64(value,maxBytes) {
  if (typeof value!=="string" || !value.length || value.length>4*Math.ceil(maxBytes/3)) throw Error("Invalid protected reply bytes");
  const bytes=Buffer.from(value,"base64");
  if (bytes.length>maxBytes || bytes.toString("base64")!==value) throw Error("Invalid protected reply bytes");
  return bytes;
}

export function parseTrialReplies(route,raw) {
  const key=validateTrialRoute(route);
  if (!exactKeys(raw,["receipts"]) || !Array.isArray(raw.receipts) || raw.receipts.length>4)
    throw Error("Invalid protected trial status");
  const binding=trialBinding(route), ids=new Set();
  const bindingKeys=Object.keys(binding);
  const claimKeys=[...bindingKeys,"receipt_id","state","original_sha256","previous_sha256"];
  const next={
    start:["registered","rejected"],registered:["running","succeeded","rejected","failed","recovery_required"],
    running:["succeeded","failed","recovery_required"],failed:["recovered"],recovery_required:["recovered"],
  };
  let previous="start", previousSha=null;
  return raw.receipts.map(packet=>{
    if (!exactKeys(packet,["envelope","original"]) || !exactKeys(packet.envelope,["key_id","claims","signature"]))
      throw Error("Invalid protected trial receipt");
    const {key_id,claims,signature}=packet.envelope;
    if (key_id!==route.issuer || !exactKeys(claims,claimKeys) || bindingKeys.some(key=>claims[key]!==binding[key]) ||
        !matchesPattern(requestPattern,claims.receipt_id) || [route.requestId,route.reviewParent].includes(claims.receipt_id) ||
        ids.has(claims.receipt_id) || !Object.hasOwn(next,previous) || !next[previous].includes(claims.state) ||
        claims.previous_sha256!==previousSha)
      throw Error("Protected trial receipt does not match the registered request or its previous receipt");
    const original=decodeBase64(packet.original,128*1024);
    if (digest(original)!==claims.original_sha256) throw Error("Protected trial original hash mismatch");
    // The claim set is flat and uses ASCII identifiers. The signer commits to these exact canonical bytes.
    const message=Buffer.from(trialDomain+'{"claims":'+sortedJson(claims)+',"key_id":'+JSON.stringify(key_id)+'}');
    const sig=decodeBase64(signature,64);
    if (sig.length!==64 || !verify(null,message,key,sig)) throw Error("Protected trial signature rejected");
    previous=claims.state;
    previousSha=digest(message);
    ids.add(claims.receipt_id);
    return {state:previous,reference:claims.receipt_id,sha256:previousSha,packet,
      terminal:!["registered","running"].includes(previous)};
  });
}

export class TrialTransportUnavailable extends Error {}

export async function runTrialStatus(route) {
  validateTrialRoute(route);
  let bytes;
  try { bytes=await readFile(route.reader); }
  catch (error) {
    if (error.code==="ENOENT") throw new TrialTransportUnavailable("Registered trial reader unavailable");
    throw error;
  }
  if (digest(bytes)!==route.readerSha256) throw Error("Protected trial reader hash mismatch");
  let stdout;
  try { ({stdout}=await run(route.reader,["status","--request",route.requestId],{timeout:45000,maxBuffer:1024*1024,windowsHide:true})); }
  catch (error) {
    if ((error.killed || error.code==="ENOENT" || error.code===75) && !error.stdout)
      throw new TrialTransportUnavailable("Registered trial reader unavailable");
    throw Error("Protected trial reader failed");
  }
  return JSON.parse(stdout.trim().split(/\r?\n/u).at(-1));
}
const trustedCli = "import runpy,sys; module, root = sys.argv[1:3]; sys.path.insert(0,root); sys.argv = [module,*sys.argv[3:]]; runpy.run_module(module,run_name='__main__',alter_sys=True)";
const travelBaseline = 'import json; from operations.pc_delivery.local_direct_cli import rpc; print(json.dumps(rpc("baseline")))';
const v3Baseline = 'import json,sys; from pathlib import Path; from scripts.nas.direct_delivery import remote; print(json.dumps(remote(json.loads(Path(sys.argv[1]).read_bytes()),"baseline",{})))';

export const deploymentAdapters = Object.freeze({
  v2:Object.freeze({source:"v2-local-direct", module:"tools.v2_local_direct.cli", success:"succeeded",
    pending:["queued","building"],
    terminal:["succeeded","failed","needs_rebase","active_changed","rolled_back","recovery_required","rejected"]}),
  v3:Object.freeze({source:"v3-local-direct", module:"scripts.nas.direct_delivery", success:"succeeded",
    pending:["accepted","publishing","building","deploying"],
    terminal:["succeeded","failed","rolled_back","recovery_required","needs_rebase"]}),
  travel:Object.freeze({source:"travel-local-direct", module:"operations.pc_delivery.local_direct_cli", success:"deployed",
    pending:["pending","running"],
    terminal:["deployed","prepared","needs_rebase","failed","recovery_required"],
    // 여행 NAS는 이전 판 복귀를 확인했을 때만 failed로 끝내고, 그 뒤 같은 커밋의 새 요청을 받는다. 복귀를 확인하지 못하면 recovery_required다.
    // V2와 V3 NAS는 같은 커밋이면 원래 요청을 돌려주므로 다시 접수할 수 없다.
    retryable:["failed"]}),
});

function adapterFor(project) {
  return Object.hasOwn(deploymentAdapters,project) ? deploymentAdapters[project] : undefined;
}

function absoluteExecutable(path) {
  return typeof path==="string" && isAbsolute(path) &&
    (process.platform!=="win32" || parse(path).root.length>1);
}

export function validateRegisteredReplyRoute(route) {
  const {source,project,requestId,candidate,item,itemUid,chat,botId,readerRoot}=route;
  const adapter=adapterFor(project);
  if (!adapter || source!==adapter.source || !matchesPattern(requestPattern,requestId) ||
      !matchesPattern(shaPattern,candidate) || !Number.isSafeInteger(item) || item<1 ||
      ![itemUid,chat,botId].every(value=>matchesPattern(routeId,value)) ||
      typeof readerRoot!=="string" || !isAbsolute(readerRoot)) throw Error("Invalid registered item reply route");
}

export async function readLegacyReplyRoutes(directory) {
  try {
    const routes=JSON.parse(await readFile(join(directory,"registered-item-replies.json"),"utf8"));
    if (!Array.isArray(routes)) throw Error("Expected registered Item reply routes");
    return routes;
  } catch (error) {
    if (error.code==="ENOENT") return [];
    throw error;
  }
}

export function parseDeploymentReply(route, raw) {
  const adapter = adapterFor(route.project);
  if (!adapter || raw?.request_id !== route.requestId ||
      (route.project === "travel" && (raw.kind !== "travel-delivery" || !matchesPattern(requestPattern,raw.nonce))))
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

async function cliOutput(executable, argv, cwd, timeout, maxBuffer=262144) {
  const options = {cwd,timeout,maxBuffer,windowsHide:true};
  let stdout;
  try { ({stdout} = await run(executable,argv,options)); }
  catch (error) {
    if (!Number.isInteger(error.code) || !error.stdout)
      throw Object.assign(Error("Registered deployment command unavailable"),
        {exitCode:error.code,stdout:String(error.stdout ?? ""),stderr:String(error.stderr ?? "")});
    ({stdout} = error);
  }
  const rows = stdout.trim().split(/\r?\n/u);
  try { return JSON.parse(rows.at(-1)); }
  catch { throw Error("Registered deployment command returned no structured receipt"); }
}

// 접수 거절 이유에 섞일 수 있는 SSH 접속 정보(키 파일 경로, IP 주소, 포트)를 가린다. 오류 이름과 설명은 그대로 둔다.
// 키 경로 값: 따옴표로 묶인 값, 공백이 든 Windows 경로(다음 옵션이나 user@host 앞까지), 슬래시가 든 토큰. 슬래시 없는 낱말은 경로로 보지 않는다.
const keyValue=String.raw`(?:"[^"]*"|'[^']*'|[A-Za-z]:[\\/][^'",\]\r\n]*?(?=\s+-[A-Za-z]|\s+[\w.-]+@|['",\]]|$)|[^\s'",\]]*[\\/][^\s'",\]]*)`;
const octet=String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const connectionDetails=[
  [new RegExp(String.raw`((?<![\w-])-i['"]?[\s,]+['"]?)(?=${keyValue})${keyValue}`,"giu"),"$1<key>"],
  [new RegExp(String.raw`(\bIdentityFile\s*[= ]\s*)(?:${keyValue}|[^\s'",\]]+)`,"giu"),"$1<key>"],
  [/[A-Za-z]:[\\/](?:[^\\/'",\]\r\n:]+[\\/])*?\.ssh[\\/][^\s'",\]]*?(?=[:;.,]?(?:\s|$|['",\]]))/gu,"<key>"],
  [/(?<![^\s'",=(\[])(?:~|\/)[^\s'",\]]*?[\\/]\.ssh[\\/][^\s'",\]]*?(?=[:;.,]?(?:\s|$|['",\]]))/gu,"<key>"],
  [new RegExp(String.raw`(?<![\w.])${octet}(?:\.${octet}){3}(?::\d{1,5})?(?!\.?\d)`,"gu"),"<ip>"],
  [/((?<![\w-])(?:-p|Port)['"]?[\s,:=]*['"]?)\d{1,5}\b/giu,"$1<port>"],
  [/(@[\w.-]+):\d{1,5}\b/gu,"$1:<port>"],
  [/\bport\s+\d{1,5}\b/giu,"port <port>"],
];
// 입력 길이를 먼저 제한해, 정규식이 긴 줄에서 오래 걸리지 않게 한다. 가린 뒤 결과는 300자로 자르므로 이 한도는 넉넉하다.
const redactConnection=text=>connectionDetails.reduce((value,[pattern,mask])=>value.replace(pattern,mask),text.slice(0,2000));

// 여행 접수 명령은 NAS로 보내기 직전에 request_id= 줄을 찍는다. 그 줄 없이 오류로 끝났으면 요청은 PC를 떠나지 않았다.
export function presendRejection(project, error) {
  if (project!=="travel" || !Number.isInteger(error?.exitCode) || typeof error.stdout!=="string" ||
      /^request_id=/mu.test(error.stdout)) return undefined;
  const line=String(error.stderr ?? "").trim().split(/\r?\n/u).map(value=>value.trim()).filter(Boolean).at(-1);
  // 가린 뒤에 자른다. 먼저 자르면 잘린 경로 조각이 가려지지 않은 채 남을 수 있다.
  return redactConnection(line ?? "exit "+error.exitCode).slice(0,300).toWellFormed();
}

export function submitArguments({project}, input) {
  const args = ["submit","--sha",input.candidate,"--request",input.requestId,"--local-report",input.localReport,
    "--expect-main",input.main,"--expect-active",input.active];
  if (project === "travel") args.push("--bundle",input.bundle);
  if (project === "travel" && input.artifact) args.push("--artifact",input.artifact.path,"--artifact-sha256",input.artifact.sha256);
  if (input.image) args.push("--image",input.image.path,"--image-sha256",input.image.sha256);
  return args;
}

export async function runDeploymentCommand(route, action, input={}) {
  const adapter = adapterFor(route.project);
  if (!adapter || !isAbsolute(route.readerRoot)) throw Error("Invalid deployment adapter binding");
  if ((action === "submit" || route.python !== undefined) && !absoluteExecutable(route.python))
    throw Error("A registered absolute Python executable is required");
  const {python="python",readerRoot,clientConfig} = route;
  const safe = ["-E","-s","-B"];
  const command = [...safe,"-m",adapter.module,...(route.project === "v3" && clientConfig ? ["--config",clientConfig] : [])];
  if (action === "baseline") {
    const args = route.project === "travel" ? [...safe,"-c",travelBaseline] :
      route.project === "v3" ? [...safe,"-c",v3Baseline,clientConfig ?? "C:/ProgramData/OptlevCI/private/direct-v3/client.json"] :
        [...command,"baseline"];
    return cliOutput(python,args,readerRoot,45000);
  }
  if (!matchesPattern(requestPattern,input.requestId)) throw Error("Invalid NAS request ID");
  if (action === "status") return cliOutput(python,[...command,"status","--request",input.requestId],readerRoot,45000);
  if (action !== "submit" || !matchesPattern(shaPattern,input.candidate)) throw Error("Unsupported deployment action");
  if (![input.main,input.active].every(value => matchesPattern(shaPattern,value))) throw Error("Both expected NAS baseline SHAs are required");
  const args = [...command,...submitArguments(route,input)];
  if (!isAbsolute(input.checkout ?? "")) throw Error("An exact registered candidate checkout is required");
  return cliOutput(python,["-I","-B","-c",trustedCli,adapter.module,readerRoot,...args.slice(safe.length+2)],
    input.checkout,input.image ? imageSubmitTimeout : 360000);
}

async function artifactMatches(artifact) {
  if (!isAbsolute(artifact?.path ?? "") || !matchesPattern(sha256Pattern,artifact.sha256)) return false;
  // 이미지 파일은 1GB를 넘을 수 있으므로 메모리에 한꺼번에 올리지 않는다.
  const hash=createHash("sha256");
  try { await pipeline(createReadStream(artifact.path),hash); return hash.digest("hex")===artifact.sha256; }
  catch { return false; }
}

export function openNasDeployment({dir, db, scope, orca, nativeSession, command=runDeploymentCommand,
  trialStatus=runTrialStatus, makeId=()=>randomUUID().replaceAll("-",""), failureLimit=2, send, now=Date.now}) {
  if (!Number.isSafeInteger(failureLimit) || failureLimit<1) throw Error("Invalid deployment failure limit");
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
  const byItem = db.prepare("SELECT * FROM runtime_nas_request WHERE scope=? AND project=? AND item_uid=? ORDER BY rowid ASC");
  const bindId = db.prepare("UPDATE runtime_nas_request SET nas_request_id=? WHERE scope=? AND project=? AND request_id=? AND nas_request_id IS NULL");
  const updateState = db.prepare("UPDATE runtime_nas_request SET last_state=?, last_reason=?, updated_at=? WHERE scope=? AND project=? AND request_id=? AND (last_state IS ? OR ?='recovery_required')");
  const list = db.prepare("SELECT * FROM runtime_nas_request WHERE scope=?");
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_nas_queue (
    scope TEXT NOT NULL, project TEXT NOT NULL, item INTEGER NOT NULL, item_uid TEXT NOT NULL, chat TEXT NOT NULL,
    candidate TEXT NOT NULL, nas TEXT NOT NULL, queued_at INTEGER NOT NULL, woken_at INTEGER, wakes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(project,item_uid,candidate)) STRICT`);
  // 보내기 전에 거절돼 지운 요청의 ID. 같은 후보를 다시 접수할 때 같은 ID를 써서, 판정이 틀렸더라도 NAS가 두 번 배포하지 않게 한다.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_nas_rejected (
    scope TEXT NOT NULL, project TEXT NOT NULL, item_uid TEXT NOT NULL, candidate TEXT NOT NULL, request_id TEXT NOT NULL,
    PRIMARY KEY(scope,project,item_uid,candidate)) STRICT`);
  // 실패하고 이전 판으로 돌아온 뒤 같은 후보로 다시 접수해 자리를 내준 요청.
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_nas_superseded (
    scope TEXT NOT NULL, project TEXT NOT NULL, item_uid TEXT NOT NULL, candidate TEXT NOT NULL, request_id TEXT NOT NULL,
    nas_request_id TEXT, last_state TEXT NOT NULL, last_reason TEXT,
    PRIMARY KEY(scope,project,request_id)) STRICT`);
  const supersededRows = db.prepare("SELECT * FROM runtime_nas_superseded WHERE scope=? AND project=? AND item_uid=? ORDER BY rowid");
  const supersededBy = (project,itemUid,requestId) => supersededRows.all(scope,project,itemUid)
    .find(old=>[old.request_id,old.nas_request_id].includes(requestId));
  const rejectedId = db.prepare("SELECT request_id FROM runtime_nas_rejected WHERE scope=? AND project=? AND item_uid=? AND candidate=?");
  const markSubmitting = db.prepare("UPDATE runtime_nas_request SET updated_at=? WHERE scope=? AND project=? AND request_id=? AND last_state IS NULL");
  const nasOf = (config,project) => typeof config[project]?.nas === "string" && config[project].nas ? config[project].nas : "nas";

  // Every project's open request on the same NAS, other than this Item's own. Reads only stored states.
  function storedBusy(config,route,item) {
    const at=now();
    for (const row of db.prepare("SELECT rowid,* FROM runtime_nas_request ORDER BY rowid").all()) {
      if ((row.project===route.project && row.item_uid===item.uid) || nasOf(config,row.project)!==nasOf(config,route.project)) continue;
      const adapter=adapterFor(row.project);
      const running=adapter?.pending.includes(row.last_state) && (row.updated_at ?? 0)>at-staleRunningWindow;
      const submitting=row.last_state===null && (row.updated_at ?? 0)>at-submittingWindow;
      if (running || submitting) return row;
    }
    // 같은 NAS에서 실행 중인 관리 스크립트(nas_script_run, nas_operation_run)와도 겹치지 않는다.
    // still_running은 NAS에서 긴 단계가 따로 도는 중이므로 진행 중인 배포와 같은 시간 동안 점유로 본다.
    for (const table of ["runtime_nas_script_run","runtime_nas_operation_run"]) {
      let rows=[];
      try { rows=db.prepare(`SELECT project,item FROM ${table} WHERE (state='running' AND started_at>?) OR (state='still_running' AND started_at>?)`)
        .all(at-scriptRunWindow,at-staleRunningWindow); }
      catch { /* 스크립트 기록 표가 아직 없으면 실행 중인 것이 없다. */ }
      const script=rows.find(row=>nasOf(config,row.project)===nasOf(config,route.project));
      if (script) return {...script,script:true};
    }
  }
  // Refreshes another request's state through its own registered route before trusting a stored one.
  async function busyElsewhere(config,route,item) {
    for (let row=storedBusy(config,route,item), seen=new Set(); row && !seen.has(row.rowid); row=storedBusy(config,route,item)) {
      if (row.script) return row;
      seen.add(row.rowid);
      const other=Object.hasOwn(config,row.project) && config[row.project];
      if (!other || !isAbsolute(other.readerRoot ?? "")) return row;
      try {
        const requestId=row.nas_request_id ?? row.request_id;
        const result=parseDeploymentReply({...other,project:row.project,requestId,candidate:row.candidate},
          await command({...other,project:row.project},"status",{requestId}));
        if (!adapterFor(row.project).pending.includes(result.state) && result.state!=="absent") {
          db.prepare("UPDATE runtime_nas_request SET last_state=?, last_reason=?, updated_at=? WHERE rowid=? AND last_state IS NOT 'recovery_required'")
            .run(result.state,result.reason ?? null,now(),row.rowid);
          continue;
        }
        // Only a confirmed running request extends its hold; an absent one expires with its window.
        if (result.state!=="absent") db.prepare("UPDATE runtime_nas_request SET updated_at=? WHERE rowid=?").run(now(),row.rowid);
      } catch { /* An unreadable request keeps its stored state. */ }
      return row;
    }
  }
  // Earlier waiters on the same NAS go first while their turn is still open.
  function aheadInQueue(config,route,item,candidate) {
    const at=now();
    db.prepare("DELETE FROM runtime_nas_queue WHERE queued_at<?").run(at-queueForgetWindow);
    const own=db.prepare("SELECT queued_at FROM runtime_nas_queue WHERE project=? AND item_uid=? AND candidate=?").get(route.project,item.uid,candidate);
    return db.prepare("SELECT * FROM runtime_nas_queue WHERE nas=? ORDER BY queued_at,rowid").all(nasOf(config,route.project))
      .find(row=>!(row.project===route.project && row.item_uid===item.uid) && (!own || row.queued_at<own.queued_at) &&
        (row.woken_at===null || row.woken_at>at-queueTurnWindow));
  }
  function enqueue(config,route,item,candidate,queuedAt=now()) {
    db.prepare(`INSERT INTO runtime_nas_queue(scope,project,item,item_uid,chat,candidate,nas,queued_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(scope,route.project,item.number,item.uid,item.chat.id,candidate,nasOf(config,route.project),queuedAt);
    const nas=nasOf(config,route.project);
    const own=db.prepare("SELECT rowid,queued_at FROM runtime_nas_queue WHERE project=? AND item_uid=? AND candidate=?").get(route.project,item.uid,candidate);
    return db.prepare("SELECT count(*) AS n FROM runtime_nas_queue WHERE nas=? AND (queued_at<? OR queued_at=? AND rowid<?)")
      .get(nas,own.queued_at,own.queued_at,own.rowid).n+1;
  }
  // 해시 고정 관리 스크립트(nas_script_run)도 NAS가 바쁘면 같은 줄에 선다. 후보 자리에는 "script:<sha256>"을 둔다.
  const scriptSlot=scriptSha256=>"script:"+scriptSha256;
  function queueScript(config,project,item,scriptSha256) { return enqueue(config,{project},item,scriptSlot(scriptSha256)); }
  function leaveScriptQueue(project,itemUid,scriptSha256) {
    db.prepare("DELETE FROM runtime_nas_queue WHERE project=? AND item_uid=? AND candidate=?").run(project,itemUid,scriptSlot(scriptSha256));
  }
  // NAS 차례를 기다리는 Item은 막힘이 아니다. 차례를 두 번 넘기지 않은 줄만 센다.
  function queuedFor(item) {
    return db.prepare("SELECT project,candidate,queued_at FROM runtime_nas_queue WHERE item_uid=? AND queued_at>=? AND wakes<2 ORDER BY queued_at LIMIT 1")
      .get(item.uid,now()-queueForgetWindow);
  }
  const busyState=(row,position)=>({state:"nas_busy",blockingProject:row.project,blockingItem:row.item,
    blockingRequestId:row.nas_request_id ?? row.request_id,position,
    next:"같은 NAS에서 다른 배포가 진행 중입니다. 다시 예약하지 마세요. 끝나면 Agent-One이 이 대화를 깨웁니다."});
  const queuedState=(row,position)=>({state:"nas_queued",aheadProject:row.project,aheadItem:row.item,position,
    next:"먼저 기다린 배포가 있습니다. 다시 예약하지 마세요. 차례가 오면 Agent-One이 이 대화를 깨웁니다."});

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
    if (item && item.number === input.itemNumber && item.chat?.id && item.chat.id !== nativeSession)
      throw Error("Use the original authenticated Orca secretary chat. Item "+item.number+" belongs to another chat, and its deployment requests stay with it. Continue the work in a new Item from this chat.");
    if (!item || item.number !== input.itemNumber || item.chat?.id !== nativeSession || item.chat.gone ||
        !item.owner?.botId || item.assignee?.botId !== item.owner.botId) throw Error("Use the original authenticated Orca secretary chat");
    const config = await registration();
    const route = adapterFor(input.project) && Object.hasOwn(config,input.project) ? config[input.project] : undefined;
    // The secretary's own project chat can change with its provider. The approved candidate stays bound to its Item.
    if (!route || route.bot !== item.owner.botId || !isAbsolute(route.readerRoot ?? "") ||
        (route.python !== undefined && !absoluteExecutable(route.python)) ||
        (route.clientConfig !== undefined && (input.project !== "v3" || !isAbsolute(route.clientConfig))))
      return {item,reason:"deployment_not_registered"};
    return {item,route:{...route,project:input.project}};
  }

  async function baseline(route) {
    const raw = await command(route,"baseline");
    const main = route.project === "travel" ? raw?.main_sha : raw?.main;
    const active = route.project === "travel" ? raw?.active_release : raw?.active;
    if (![main,active].every(value => matchesPattern(shaPattern,value))) throw Error("NAS baseline is unverified");
    return {main,active};
  }

  function matches(row, item) {
    return row?.item === item.number && row.chat === item.chat.id && row.bot === item.owner.botId;
  }

  function recordState(route, row, result) {
    // A transient observation cannot settle a recorded recovery requirement.
    if ((row.last_state==="recovery_required" && !result.terminal) ||
        (row.last_state===result.state && (result.reason===undefined || row.last_reason===result.reason))) return;
    // A verified recovery requirement also wins over a competing refresh of the same row.
    updateState.run(result.state,result.reason ?? null,now(),scope,route.project,row.request_id,row.last_state,result.state);
  }

  async function inspect(route, row) {
    const requestId = row.nas_request_id ?? row.request_id;
    try {
      const raw = await command(route,"status",{requestId});
      const result = parseDeploymentReply({...route,requestId,candidate:row.candidate},raw);
      recordState(route,row,result);
      return {...result,requestId,originalClientRequestId:row.request_id,candidate:row.candidate};
    } catch {
      return {state:"submission_unconfirmed",requestId,originalClientRequestId:row.request_id,candidate:row.candidate};
    }
  }

  function itemRows(route,item) {
    const rows=byItem.all(scope,route.project,item.uid);
    if (rows.some(row=>!matches(row,item))) throw Error("Existing request belongs to a different deployment binding");
    return rows;
  }

  function storedGuard(route,item,resending) {
    const updatedRows=itemRows(route,item).filter(row=>row.request_id!==resending);
    const adapter=adapterFor(route.project);
    for (const row of updatedRows) {
      if (row.last_state==="recovery_required" || !adapter.terminal.includes(row.last_state))
        return {state:row.last_state==="recovery_required" ? "recovery_required_blocked" : "prior_request_unsettled",
          blockingRequestId:row.nas_request_id ?? row.request_id,blockingCandidate:row.candidate,
          ...(row.last_reason ? {reason:row.last_reason} : {})};
    }
    const streaks = new Map();
    for (const row of [...supersededRows.all(scope,route.project,item.uid),...updatedRows]) {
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
        return breaker({repeatedReason, failureCount: requestIds.length, requestIds});
      }
    }
    return undefined;
  }

  // 되풀이된 실패로 막힌 접수는 원인을 고쳤다는 PM 회신이나 소유자 승인으로 한 번 연다. 같은 목적의 재시도는 소유자에게 다시 묻지 않는다(2026-12-27). 그 회신이나 승인 요청 글에 후보와 마지막 실패 요청 ID가
  // 있어야 하므로, 다시 실패하면 마지막 ID가 바뀌어 같은 근거로는 열리지 않는다.
  const breaker=guard=>({state:"circuit_breaker_open",...guard,
    next:"같은 실패가 되풀이돼 접수를 막았습니다. 새 Item으로 우회하지 마세요. 소유자에게 묻지 않습니다. PM에게 원인을 고치고 확인하게 한 뒤, "+
      "회신에 접수할 후보 커밋 40자 전체와 마지막 실패 요청 ID "+guard.requestIds.at(-1)+", 고친 원인을 적게 하세요. 그 배정 ID를 fixAssignmentId로 넣어 접수하면 한 번 접수합니다."});
  async function releasedFailure(item,input,guard) {
    if (guard?.state!=="circuit_breaker_open") return undefined;
    if (input.fixAssignmentId!==undefined) {
      const failure=guard.requestIds.at(-1);
      try {
        const row=db.prepare("SELECT reply FROM runtime_assignment WHERE scope=? AND assignment=? AND reply IS NOT NULL AND instr(reply,?)>0 AND instr(reply,?)>0")
          .get(scope,input.fixAssignmentId,input.candidate,failure);
        return row && JSON.parse(row.reply).disposition==="ready" ? failure : undefined;
      } catch { return undefined; }
    }
    if (input.approvalEventId===undefined) return undefined;
    const show=async(number,after)=>{
      const response=await orca(["bot","item","show",String(number),...(after ? ["--after",after] : []),...local]);
      if (!response?.ok || response.result?.item?.number!==number) throw Error("Orca Item is unreadable");
      return response.result;
    };
    const failure=guard.requestIds.at(-1);
    const around=await readAround(show,item.number,input.approvalEventId).catch(()=>undefined);
    return around && findOwnerApproval({events:around.events,approvalEventId:input.approvalEventId,botId:item.owner.botId,
      mustInclude:[input.candidate,failure]}).approved ? failure : undefined;
  }

  // 이유를 모르는 실패도 같은 후보로 끝없이 다시 접수하지 않게 횟수로 막는다.
  function retryGuard(route,item,row) {
    const requestIds=[...supersededRows.all(scope,route.project,item.uid).filter(old=>old.candidate===row.candidate),row]
      .map(old=>old.nas_request_id ?? old.request_id);
    if (requestIds.length>=failureLimit)
      return breaker({repeatedReason:row.last_reason ?? "same_candidate_failed",failureCount:requestIds.length,requestIds});
  }

  async function evaluateGuards(route,item,resending) {
    const adapter=adapterFor(route.project);
    for (const [id,history] of Object.entries(route.history ?? {})) {
      if (history?.itemUid!==item.uid) continue;
      if (!requestPattern.test(id) || !matchesPattern(shaPattern,history.candidate)) throw Error("Invalid registered deployment history");
      if (supersededBy(route.project,item.uid,id)?.candidate===history.candidate) continue;
      const known=byId.get(scope,route.project,item.uid,id,id);
      if (!known) insert.run(scope,route.project,item.number,item.uid,item.chat.id,item.owner.botId,history.candidate,id,"{}");
      const row=known ?? byCandidate.get(scope,route.project,item.uid,history.candidate);
      if (!matches(row,item) || row.candidate!==history.candidate || ![row.request_id,row.nas_request_id].includes(id))
        throw Error("Conflicting registered deployment history");
    }
    for (const row of itemRows(route,item)) {
      if (row.request_id!==resending && (row.last_state==="recovery_required" || !adapter.terminal.includes(row.last_state)))
        await inspect(route,row);
    }
    return storedGuard(route,item,resending);
  }

  async function preflight(input) {
    const {item,route,reason} = await binding(input);
    if (reason) return {state:reason,project:input.project,version:item.version};
    try {
      const base = await baseline(route);
      const config = await registration();
      const busy = await busyElsewhere(config,route,item);
      const guard = await evaluateGuards(route, item) ?? (busy && busyState(busy));
      return {state:"connected",project:route.project,version:item.version,
        submissionEnabled:!guard && !item.question?.decisions?.length && route.anchoredSubmit === true && absoluteExecutable(route.python) &&
          (route.project !== "v3" || route.fixedRequestId === true),
        ...base,
        ...(guard ? {guard} : {})};
    }
    catch { return {state:"deployment_connection_unverified",project:route.project,version:item.version}; }
  }

  async function submit(input) {
    const {item,route,reason} = await binding(input);
    if (reason) return {state:reason};
    if (item.version !== input.expectedVersion) return {state:"item_changed",version:item.version};
    if (!["in_progress","working"].includes(item.status) && !isPaused(item) || !matchesPattern(shaPattern,input.candidate))
      throw Error("An active Item and an exact candidate are required");
    let row = byCandidate.get(scope,route.project,item.uid,input.candidate);
    let resending, retrying, released;
    // 소유자가 승인한 실패까지만 연다. 그 뒤에 또 실패했으면 막힌 채로 둔다.
    const held=guard=>guard?.state==="circuit_breaker_open" && guard.requestIds.at(-1)===released ? undefined : guard;
    if (input.retryOf!==undefined && !matchesPattern(requestPattern,input.retryOf)) throw Error("Invalid NAS request ID");
    if (input.retryOf!==undefined && !row && supersededBy(route.project,item.uid,input.retryOf)?.candidate!==input.candidate)
      return {state:"request_not_registered"};
    if (row) {
      if (!matches(row,item)) throw Error("Existing request belongs to a different deployment binding");
      const seen=await inspect(route,row);
      if (adapterFor(route.project).retryable?.includes(seen.state)) {
        row=byCandidate.get(scope,route.project,item.uid,input.candidate);
        const blocked=retryGuard(route,item,row);
        // retryOf가 지금 기록된 실패 요청일 때만 새로 접수한다. 같은 호출이 반복되거나 겹쳐도 한 번만 배포된다.
        if (![row.request_id,row.nas_request_id].includes(input.retryOf)) return blocked ? seen : {...seen,
          next:"배포가 실패했고 이전 판으로 돌아온 것이 확인됐습니다. 실패 원인을 해소한 뒤 같은 후보에 retryOf로 이 requestId를 넣어 다시 접수하세요. 새 커밋은 필요 없습니다."};
        released=await releasedFailure(item,input,blocked);
        if (held(blocked)) return blocked;
        retrying=row.request_id;
      } else {
        // 제출 호출이 끝나지 않은 채 끊겨 NAS가 이 요청을 받지 못한 경우(absent)다. 기다린 뒤에도 없으면 같은 요청 ID로 다시 보낸다.
        // 같은 ID라 NAS가 이미 받았더라도 두 번째 배포가 되지 않는다.
        if (seen.state!=="absent" || row.nas_request_id || (row.updated_at ?? 0)>now()-submittingWindow) return seen;
        resending=row.request_id;
      }
    }
    if (item.question?.decisions?.length) return {state:"decision_pending",version:item.version};
    const guard = await evaluateGuards(route, item, resending);
    released ??= await releasedFailure(item,input,guard);
    if (held(guard)) {
      if (retrying) return guard;
      row=byCandidate.get(scope,route.project,item.uid,input.candidate);
      if (row && matches(row,item)) return inspect(route,row);
      return guard;
    }
    const proof = route.approved && Object.hasOwn(route.approved,input.candidate) && route.approved[input.candidate];
    if (route.anchoredSubmit !== true || !absoluteExecutable(route.python)) return {state:"submission_not_enabled"};
    if (!proof || proof.itemUid !== item.uid || !isAbsolute(proof.localReport ?? "") || !isAbsolute(proof.checkout ?? "") ||
        (route.project === "travel" && !isAbsolute(proof.bundle ?? "")) ||
        (route.project === "v3" && route.fixedRequestId !== true)) return {state:"candidate_not_registered"};
    // PC에서 빌드한 결과물이 등록돼 있으면 NAS는 빌드하지 않고 받은 것을 쓴다. 등록한 뒤 바뀐 파일은 줄을 세우지도 보내지도 않는다.
    if (proof.artifact !== undefined && (route.project !== "travel" || !await artifactMatches(proof.artifact)))
      return {state:"artifact_mismatch",candidate:input.candidate,
        next:"등록한 PC 빌드 결과물이 없거나 해시가 다릅니다. 같은 커밋을 PC에서 다시 빌드하고 새 경로와 SHA-256을 등록한 뒤 접수하세요."};
    if (proof.image !== undefined && !await artifactMatches(proof.image))
      return {state:"artifact_mismatch",file:"image",candidate:input.candidate,
        next:"등록한 PC 이미지 파일이 없거나 해시가 다릅니다. 이미지를 PC에서 다시 파일로 저장하고 새 경로와 SHA-256을 등록한 뒤 접수하세요."};
    // Only a registered candidate takes a place in line. Its turn is used up by this attempt, whatever its result.
    const config = await registration();
    const busy = await busyElsewhere(config,route,item);
    if (busy) return busyState(busy,enqueue(config,route,item,input.candidate));
    const ahead = aheadInQueue(config,route,item,input.candidate);
    if (ahead) return queuedState(ahead,enqueue(config,route,item,input.candidate));
    // Keeps the original place if another chat takes the NAS before this one reserves it.
    const queuedAt = db.prepare("SELECT queued_at FROM runtime_nas_queue WHERE project=? AND item_uid=? AND candidate=?")
      .get(route.project,item.uid,input.candidate)?.queued_at;
    db.prepare("DELETE FROM runtime_nas_queue WHERE project=? AND item_uid=? AND candidate=?").run(route.project,item.uid,input.candidate);
    const current = await baseline(route);
    // 실패한 배포는 NAS main을 이 후보까지 옮긴 뒤 멈췄을 수 있다. 운영 판은 승인한 기준과 같아야 한다.
    const mainMatches = proof.main === current.main || (current.main === input.candidate &&
      (retrying || supersededRows.all(scope,route.project,item.uid).some(old=>old.candidate===input.candidate)));
    if (!mainMatches || proof.active !== current.active) return {state:"baseline_changed",...current};
    const latest = await binding(input);
    if (latest.reason || latest.item.uid !== item.uid || latest.item.version !== item.version || latest.item.status !== item.status ||
        JSON.stringify(latest.route) !== JSON.stringify(route)) return {state:"item_changed",version:latest.item.version};
    if (latest.item.question?.decisions?.length) return {state:"decision_pending",version:latest.item.version};
    // 다시 접수는 항상 새 ID를 쓴다. 실패한 요청의 ID를 쓰면 NAS가 옛 결과를 돌려준다.
    const requestId = resending ?? (retrying && makeId()) ?? rejectedId.get(scope,route.project,item.uid,input.candidate)?.request_id ?? makeId();
    // Recheck and reserve under a database write lock, including across runtime processes.
    let existing;
    db.exec("BEGIN IMMEDIATE");
    try {
      existing=byCandidate.get(scope,route.project,item.uid,input.candidate);
      if (existing && !matches(existing,item)) throw Error("Existing request belongs to a different deployment binding");
      const resend=resending!==undefined && existing?.request_id===resending && existing.last_state==="absent" && !existing.nas_request_id &&
        (existing.updated_at ?? 0)<=now()-submittingWindow;
      const retry=retrying!==undefined && existing?.request_id===retrying && adapterFor(route.project).retryable.includes(existing.last_state);
      if (!existing || resend || retry) {
        const currentGuard=held(retry && retryGuard(route,item,existing)) || held(storedGuard(route,item,resend ? resending : undefined));
        if (currentGuard) { db.exec("COMMIT"); return currentGuard; }
        // Another chat may have reserved the NAS while this one read the baseline.
        const busy=storedBusy(config,route,item);
        if (busy) {
          const position=enqueue(config,route,item,input.candidate,queuedAt);
          db.exec("COMMIT");
          return busyState(busy,position);
        }
        if (retry) {
          db.prepare("INSERT INTO runtime_nas_superseded(scope,project,item_uid,candidate,request_id,nas_request_id,last_state,last_reason) VALUES(?,?,?,?,?,?,?,?)")
            .run(scope,route.project,item.uid,input.candidate,existing.request_id,existing.nas_request_id,existing.last_state,existing.last_reason);
          db.prepare("DELETE FROM runtime_nas_request WHERE scope=? AND project=? AND request_id=?").run(scope,route.project,existing.request_id);
          db.prepare("DELETE FROM runtime_nas_rejected WHERE scope=? AND project=? AND item_uid=? AND candidate=?").run(scope,route.project,item.uid,input.candidate);
          existing=undefined;
        }
        if (resend) {
          // byCandidate는 rowid를 돌려주지 않으므로 고유 키(request_id 포함)로 지정한다. 갱신된 행이 하나가 아니면 다시 보내지 않는다.
          const claimed=db.prepare("UPDATE runtime_nas_request SET rowid=(SELECT max(rowid)+1 FROM runtime_nas_request), last_state=NULL, baseline=?, updated_at=? WHERE scope=? AND project=? AND request_id=? AND last_state='absent' AND nas_request_id IS NULL")
            .run(JSON.stringify(current),now(),scope,route.project,resending);
          if (claimed.changes===1) existing=undefined;
        } else {
          insert.run(scope,route.project,item.number,item.uid,item.chat.id,item.owner.botId,input.candidate,requestId,JSON.stringify(current));
          markSubmitting.run(now(),scope,route.project,requestId);
        }
        db.prepare("DELETE FROM runtime_nas_queue WHERE project=? AND item_uid=? AND candidate=?").run(route.project,item.uid,input.candidate);
      }
      row=existing ?? byCandidate.get(scope,route.project,item.uid,input.candidate);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    if (existing) return inspect(route,row);
    try {
      const raw = await command(route,"submit",{requestId,candidate:input.candidate,localReport:proof.localReport,bundle:proof.bundle,artifact:proof.artifact,image:proof.image,checkout:proof.checkout,...current});
      const official = raw?.request_id;
      if (route.project === "v3" && official !== requestId && matchesPattern(requestPattern,official) && raw.sha === input.candidate) {
        parseDeploymentReply({...route,requestId:official,candidate:input.candidate},raw);
        bindId.run(official,scope,route.project,requestId);
        row = byCandidate.get(scope,route.project,item.uid,input.candidate);
      }
      const parsed = parseDeploymentReply({...route,requestId:row.nas_request_id ?? requestId,candidate:input.candidate},raw);
      recordState(route,row,parsed);
      return { ...parsed, requestId:row.nas_request_id ?? requestId,originalClientRequestId:requestId,candidate:input.candidate };
    } catch (error) {
      const reason=presendRejection(route.project,error);
      if (reason) {
        // NAS에 닿지 않은 요청은 열린 요청으로 남기지 않는다. 그래야 원인을 고친 뒤 같은 후보로 다시 접수할 수 있다.
        const seen=await inspect(route,row);
        if (seen.state==="absent") {
          let removed;
          db.exec("BEGIN IMMEDIATE");
          try {
            removed=db.prepare("DELETE FROM runtime_nas_request WHERE scope=? AND project=? AND request_id=? AND (last_state IS NULL OR last_state='absent') AND nas_request_id IS NULL")
              .run(scope,route.project,requestId).changes===1;
            if (removed) db.prepare("INSERT OR REPLACE INTO runtime_nas_rejected(scope,project,item_uid,candidate,request_id) VALUES(?,?,?,?,?)")
              .run(scope,route.project,item.uid,input.candidate,requestId);
            db.exec("COMMIT");
          } catch (failure) { db.exec("ROLLBACK"); throw failure; }
          if (removed) return {state:"submission_rejected",reason,requestId,candidate:input.candidate,
            next:"NAS로 보내기 전에 이 PC에서 접수 명령이 거절됐습니다. NAS에는 아무 요청도 가지 않았습니다. reason의 원인을 고친 뒤 같은 후보로 다시 접수하세요."};
        }
        // NAS에 없다는 확인을 받지 못했어도 접수 명령이 남긴 오류는 돌려준다. 요청은 그대로 남는다.
        return {...seen,commandError:reason};
      }
      return inspect(route,row);
    }
  }

  async function status(input) {
    const {item,route,reason} = await binding(input);
    if (!matchesPattern(requestPattern,input.requestId)) throw Error("Invalid NAS request ID");
    if (input.project==="travel") {
      const trials=(await registration()).travelTrial;
      const entries=Array.isArray(trials) ? trials.filter(entry=>entry?.requestId===input.requestId) : [];
      if (entries.length>1) return {state:"submission_unconfirmed",requestId:input.requestId};
      const trial=entries.length && {...entries[0],source:trialSource,project:"travel"};
      if (trial) {
        if (trial.item!==item.number || trial.itemUid!==item.uid || trial.chat!==item.chat.id || trial.botId!==item.owner.botId)
          return {state:"request_not_registered"};
        try {
          let proofs;
          try { proofs=readTrialOriginals(db,trial,await trialStatus(trial)); }
          catch (error) {
            if (!(error instanceof TrialTransportUnavailable)) throw error;
            proofs=readStoredTrialOriginals(db,trial);
            if (!proofs.at(-1)?.terminal) throw error;
          }
          const proof=proofs.at(-1);
          if (proof) return {state:proof.state,terminal:proof.terminal,reference:proof.reference,
            sha256:proof.sha256,source:trial.source,requestId:trial.requestId,phase:trial.phase,candidate:trial.candidate,
            imageDigest:trial.imageDigest,turns:readTrialTurns(db,trial,proofs)};
        } catch { /* Exact admission or outcome remains unconfirmed. */ }
        return {state:"submission_unconfirmed",source:trial.source,requestId:trial.requestId};
      }
    }
    if (reason) return {state:reason};
    const row = byId.get(scope,route.project,item.uid,input.requestId,input.requestId);
    if (matches(row,item)) return inspect(route,row);
    const old = supersededBy(route.project,item.uid,input.requestId);
    if (old) {
      const latest = byCandidate.get(scope,route.project,item.uid,old.candidate);
      return {state:old.last_state,terminal:true,...(old.last_reason ? {reason:old.last_reason} : {}),requestId:input.requestId,
        originalClientRequestId:old.request_id,candidate:old.candidate,...(latest ? {retriedAs:latest.nas_request_id ?? latest.request_id} : {})};
    }
    const history = route.history && Object.hasOwn(route.history,input.requestId) && route.history[input.requestId];
    if (history?.itemUid !== item.uid || !matchesPattern(shaPattern,history?.candidate)) return {state:"request_not_registered"};
    insert.run(scope,route.project,item.number,item.uid,item.chat.id,item.owner.botId,history.candidate,input.requestId,"{}");
    const synced = byId.get(scope,route.project,item.uid,input.requestId,input.requestId);
    if (!matches(synced,item) || synced.candidate!==history.candidate) throw Error("Conflicting registered deployment history");
    return inspect(route,synced);
  }

  async function replyRoutes() {
    const config = await registration();
    return list.all(scope).flatMap(row => {
      const adapter = adapterFor(row.project);
      const route = Object.hasOwn(config,row.project) && config[row.project];
      if (!adapter || !route || route.bot !== row.bot || !isAbsolute(route.readerRoot ?? "") ||
            (route.python !== undefined && !absoluteExecutable(route.python))) return [];
      return [{...route,source:adapter.source,project:row.project,item:row.item,itemUid:row.item_uid,chat:row.chat,botId:row.bot,
        requestId:row.nas_request_id ?? row.request_id,candidate:row.candidate}];
    });
  }
  async function observeWait(item) {
    const groups=await Promise.allSettled([replyRoutes(),readLegacyReplyRoutes(dir)]);
    const checked=new Set();
    for (const route of groups.flatMap(group=>group.status==="fulfilled" ? group.value : [])) {
      if (route?.itemUid!==item.uid || route.item!==item.number ||
          route.chat!==item.chat.id || route.botId!==item.owner.botId) continue;
      try {
        validateRegisteredReplyRoute(route);
        const key=`${route.source}:${route.requestId}`;
        if (checked.has(key)) continue;
        const result=parseDeploymentReply(route,await command(route,"status",{requestId:route.requestId}));
        checked.add(key);
        if (adapterFor(route.project).pending.includes(result.state))
          return {note:`Agent-One [${key}] 원래 NAS 요청 회신`};
      } catch { /* Pending status must be read from the original protected route. */ }
    }
    for (const route of await trialRoutes().catch(()=>[])) {
      if (route.itemUid!==item.uid || route.item!==item.number || route.chat!==item.chat.id || route.botId!==item.owner.botId) continue;
      try {
        const last=readTrialOriginals(db,route,await trialStatus(route)).at(-1);
        if (last && !last.terminal)
          return {note:`Agent-One [${trialSource}:${route.requestId}] 원래 보호 시험 요청 회신`};
      } catch { /* Without a verified provider and original, the Item cannot wait for this request. */ }
    }
  }
  async function trialRoutes() {
    const config=await registration();
    if (!Object.hasOwn(config,"travelTrial")) return [];
    if (!Array.isArray(config.travelTrial)) throw Error("Invalid private Travel trial registrations");
    const ids=new Set();
    return config.travelTrial.map(input=>{
      const route={...input,source:trialSource,project:"travel"};
      validateTrialRoute(route);
      if (ids.has(route.requestId)) throw Error("Duplicate protected trial registration");
      ids.add(route.requestId);
      return route;
    });
  }
  // Wakes the first waiter on each free NAS once, and again if it has not submitted after its turn window.
  async function reconcileQueue() {
    const at=now();
    db.prepare("DELETE FROM runtime_nas_queue WHERE queued_at<?").run(at-queueForgetWindow);
    const waiting=db.prepare("SELECT * FROM runtime_nas_queue ORDER BY queued_at,rowid").all();
    if (!waiting.length) return;
    const config=await registration();
    const handled=new Set();
    for (const row of waiting) {
      if (handled.has(row.nas)) continue;
      if (row.woken_at!==null && row.woken_at>at-queueTurnWindow) { handled.add(row.nas); continue; }
      // A waiter that let two turns pass, or whose chat could not be reached twice, leaves the line.
      if (row.wakes>=2) {
        db.prepare("DELETE FROM runtime_nas_queue WHERE project=? AND item_uid=? AND candidate=? AND wakes=?")
          .run(row.project,row.item_uid,row.candidate,row.wakes);
        continue;
      }
      handled.add(row.nas);
      if (await busyElsewhere(config,{project:row.project},{uid:row.item_uid})) continue;
      const script=row.candidate.startsWith("script:") ? row.candidate.slice(7) : undefined;
      const text=script ? ["Agent-One: NAS가 비었습니다. 이 Item의 관리 스크립트 차례입니다.",
        `프로젝트 ${row.project}, Item ${row.item}, 스크립트 sha256 ${script}.`,
        "nas_busy로 멈췄던 nas_script_run(같은 승인 이벤트) 또는 nas_operation_run(같은 값)을 한 번만 다시 부르세요. 이 알림은 새 승인이 아닙니다."].join("\n") :
        ["Agent-One: NAS가 비었습니다. 이 Item의 배포 차례입니다.",
        `프로젝트 ${row.project}, Item ${row.item}, 후보 ${row.candidate}.`,
        "nas_deploy_preflight로 기준을 다시 읽고 nas_deploy_submit을 한 번만 보내세요. 이 알림은 새 승인이 아닙니다."].join("\n");
      const claim=()=>db.prepare("UPDATE runtime_nas_queue SET woken_at=?, wakes=wakes+1 WHERE project=? AND item_uid=? AND candidate=? AND woken_at IS ?")
        .run(at,row.project,row.item_uid,row.candidate,row.woken_at).changes===1;
      try { await wakeChat({orca,send},{chat:row.chat,text,begin:claim}); }
      catch { /* The waiter is woken again after its turn window. */ }
    }
  }
  return {preflight,submit,status,replyRoutes,observeWait,trialRoutes,trialStatus,reconcileQueue,queueScript,leaveScriptQueue,queuedFor};
}

function initTrialOriginals(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS registered_trial_original (
    request_id TEXT NOT NULL, position INTEGER NOT NULL, fingerprint TEXT NOT NULL, packet TEXT NOT NULL,
    PRIMARY KEY(request_id,position), UNIQUE(fingerprint)
  ) STRICT`);
}

export function readStoredTrialOriginals(db,route) {
  validateTrialRoute(route);
  initTrialOriginals(db);
  const rows=db.prepare("SELECT position,fingerprint,packet FROM registered_trial_original WHERE request_id=? ORDER BY position LIMIT 5").all(route.requestId);
  const proofs=parseTrialReplies(route,{receipts:rows.map(row=>JSON.parse(row.packet))});
  if (rows.some((row,index)=>row.position!==index || row.fingerprint!==proofs[index].sha256))
    throw Error("Protected trial receipt history changed");
  return proofs;
}

export function readTrialOriginals(db,route,raw) {
  const replies=parseTrialReplies(route,raw);
  initTrialOriginals(db);
  const select=db.prepare("SELECT fingerprint FROM registered_trial_original WHERE request_id=? ORDER BY position");
  const insert=db.prepare("INSERT INTO registered_trial_original VALUES(?,?,?,?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    const saved=select.all(route.requestId);
    if (saved.length>replies.length || saved.some((row,index)=>row.fingerprint!==replies[index].sha256))
      throw Error("Protected trial receipt history changed");
    for (const [index,result] of replies.entries()) {
      if (index>=saved.length) insert.run(route.requestId,index,result.sha256,JSON.stringify(result.packet));
    }
    db.exec("COMMIT");
    return replies;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
