// 소유자가 Item에서 승인한 해시 고정 NAS 관리 스크립트를 등록된 실행기로 한 번 실행한다.
import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename,isAbsolute,join,parse} from "node:path";
import {promisify} from "node:util";

import {deploymentAdapters} from "./nas-deployment.mjs";
import {findOwnerApproval,readAround} from "./owner-approval.mjs";

const run=promisify(execFile);
const sha256=/^[a-f0-9]{64}$/u, eventId=/^e(\d+)$/u;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const maxScript=65536, maxOutput=6000;
// 같은 NAS에서 접수 중이거나 진행 중인 웹 배포가 있으면 실행하지 않는다(nas-deployment.mjs와 같은 기준).
const submittingWindow=15*60_000, runningWindow=2*60*60_000;
const absoluteExecutable=path=>typeof path==="string" && isAbsolute(path) && (process.platform!=="win32" || parse(path).root.length>1);

// 등록된 실행기(pc-nas-admin.py run)를 부른다. 시험에서는 가짜를 넣는다.
export async function runRegisteredScript(runner,{script,purpose,timeout}) {
  const options={timeout:(timeout+60)*1000,maxBuffer:1024*1024,windowsHide:true};
  let stdout;
  try { ({stdout}=await run(runner.python,["-I","-B",runner.runner,"run","--script",script,"--purpose",purpose,"--timeout",String(timeout)],options)); }
  catch (error) {
    if (!error.stdout) throw Object.assign(Error("Registered NAS script runner failed before replying"),{exitCode:error.code});
    ({stdout}=error);
  }
  const summary=JSON.parse(String(stdout).trim().split(/\r?\n/u).at(-1));
  let output;
  try {
    const response=JSON.parse(readFileSync(join(summary.receipt_directory,"response.json"),"utf8"));
    if (typeof response.output==="string") output=response.output.slice(-maxOutput);
  } catch { /* 영수증에 출력이 없으면 요약만 돌려준다. */ }
  return {...summary,...(output!==undefined ? {output} : {})};
}

export function openNasScript({dir,db,scope,orca,nativeSession,runScript=runRegisteredScript,now=Date.now,queue}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_nas_script_run (
    scope TEXT NOT NULL, project TEXT NOT NULL, item_uid TEXT NOT NULL, approval TEXT NOT NULL, script_sha256 TEXT NOT NULL,
    item INTEGER NOT NULL, purpose TEXT NOT NULL, state TEXT NOT NULL, result TEXT, started_at INTEGER NOT NULL, finished_at INTEGER,
    PRIMARY KEY(scope,project,item_uid,approval,script_sha256)) STRICT`);

  const registration=()=>{
    try {
      const data=JSON.parse(readFileSync(join(dir,"nas-deployment.json"),"utf8"));
      return data && typeof data==="object" && !Array.isArray(data) ? data : {};
    } catch (error) { if (error.code==="ENOENT") return {}; throw error; }
  };
  const show=async(number,after)=>{
    const response=await orca(["bot","item","show",String(number),...(after ? ["--after",after] : []),"--environment","local","--json"]);
    if (!response?.ok || response.result?.item?.number!==number) throw Error("Orca Item is unreadable");
    return response.result;
  };

  // 같은 NAS의 웹 배포가 접수 중이거나 진행 중인지 저장된 상태로 본다.
  function nasBusy(config,project) {
    const nasOf=name=>typeof config[name]?.nas==="string" && config[name].nas ? config[name].nas : "nas";
    let rows=[];
    try { rows=db.prepare("SELECT project,item,last_state,updated_at FROM runtime_nas_request").all(); }
    catch { return undefined; }
    const at=now();
    return rows.find(row=>nasOf(row.project)===nasOf(project) && (
      row.last_state===null && (row.updated_at ?? 0)>at-submittingWindow ||
      deploymentAdapters[row.project]?.pending.includes(row.last_state) && (row.updated_at ?? 0)>at-runningWindow));
  }

  async function execute(input) {
    const {itemNumber,expectedVersion,project,scriptPath,scriptSha256,approvalEventId,purpose,timeout}=input;
    if (!nativeSession) throw Error("Use the original authenticated Orca secretary chat");
    if (!Number.isSafeInteger(itemNumber) || itemNumber<1) throw Error("Invalid Orca Item number");
    if (!sha256.test(scriptSha256 ?? "") || !isAbsolute(scriptPath ?? "") || !eventId.test(approvalEventId ?? "") ||
        typeof purpose!=="string" || !purpose.trim() || purpose.length>300 ||
        !Number.isSafeInteger(timeout) || timeout<1 || timeout>600) throw Error("Invalid NAS script request");
    const {item}=await show(itemNumber);
    if (item.chat?.id!==nativeSession || item.chat.gone || !item.owner?.botId || item.assignee?.botId!==item.owner.botId)
      throw Error("Use the original authenticated Orca secretary chat");
    if (item.version!==expectedVersion) return {state:"item_changed",version:item.version};
    // 대기(waiting)는 Agent-One이 걸어 둔 보류라 소유자 승인 뒤 바로 실행할 수 있다.
    if (!["in_progress","working","waiting"].includes(item.status)) return {state:"item_not_active",status:item.status};
    if (item.question?.decisions?.length) return {state:"decision_pending",version:item.version};
    const config=registration();
    const route=Object.hasOwn(config,project) ? config[project] : undefined;
    const runner=route?.scriptRunner;
    if (!route || route.bot!==item.owner.botId || !absoluteExecutable(runner?.python) || !isAbsolute(runner?.runner ?? "") ||
        !sha256.test(runner?.runnerSha256 ?? "")) return {state:"script_runner_not_registered"};

    // 승인은 사람의 답이다. 소유자가 이 비서의 요청 글(카드든 댓글이든)에 승인으로 답했고, 그 글에 이 스크립트의 sha256 전체가 적혀 있어야 한다.
    const around=await readAround(show,itemNumber,approvalEventId).catch(()=>undefined);
    const approval=around && findOwnerApproval({events:around.events,approvalEventId,botId:item.owner.botId,mustInclude:[scriptSha256]});
    if (!approval?.approved)
      return {state:"approval_not_found",reason:approval?.reason ?? "approval_event_unreadable",
        next:"advance_item의 approvalQuestion(approvalKind operation)으로 묻고, prerequisite에 스크립트마다 sha256 64자 전체와 효과·되돌리는 방법을 적으세요. 소유자가 그 질문 카드에 답하거나 Item 댓글로 \"승인\"이라고 답한 이벤트 ID를 approvalEventId로 넘기세요."};

    let bytes;
    try { bytes=readFileSync(scriptPath); } catch { return {state:"script_unreadable"}; }
    if (bytes.length>maxScript) return {state:"script_too_large"};
    if (digest(bytes)!==scriptSha256) return {state:"script_hash_mismatch",actualSha256:digest(bytes),
      next:"스크립트가 승인받은 뒤 바뀌었습니다. 같은 승인으로는 실행하지 않습니다. 바뀐 이유를 확인하고, 새 sha256과 바뀐 점을 prerequisite에 적어 advance_item의 approvalQuestion(approvalKind operation)으로 한 번 더 물으세요."};
    let runnerBytes;
    try { runnerBytes=readFileSync(runner.runner); } catch { return {state:"script_runner_not_registered"}; }
    if (digest(runnerBytes)!==runner.runnerSha256) return {state:"script_runner_changed"};

    const key=[scope,project,item.uid,approvalEventId,scriptSha256];
    const stored=()=>db.prepare("SELECT * FROM runtime_nas_script_run WHERE scope=? AND project=? AND item_uid=? AND approval=? AND script_sha256=?").get(...key);
    db.exec("BEGIN IMMEDIATE");
    try {
      const done=stored();
      if (done) {
        db.exec("COMMIT");
        return {state:"already_run",runState:done.state,...(done.result ? {result:JSON.parse(done.result)} : {}),
          next:"같은 승인으로 같은 스크립트는 한 번만 실행합니다. 다시 실행해야 하면 소유자에게 새로 승인받으세요."};
      }
      const busy=nasBusy(config,project);
      if (busy) {
        // NAS 차례 줄에 서서, 비면 Agent-One이 이 대화를 깨운다. 승인은 쓰지 않았으므로 같은 승인으로 다시 부를 수 있다.
        const position=queue?.queueScript(config,project,item,scriptSha256);
        db.exec("COMMIT");
        return {state:"nas_busy",blockingProject:busy.project,blockingItem:busy.item,
          ...(position ? {position,next:"다시 예약하지 마세요. NAS가 비면 Agent-One이 이 대화를 깨웁니다. 그때 같은 승인 이벤트로 한 번만 다시 부르세요."} : {})};
      }
      queue?.leaveScriptQueue(project,item.uid,scriptSha256);
      db.prepare("INSERT INTO runtime_nas_script_run(scope,project,item_uid,approval,script_sha256,item,purpose,state,started_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(...key,item.number,purpose,"running",now());
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }

    // 확인한 바이트를 Agent-One 임시 폴더에 복사해 그 사본을 실행한다. 확인 뒤 원본이 바뀌어도 영향이 없다.
    const temporary=mkdtempSync(join(tmpdir(),"agent-one-nas-script-"));
    const copy=join(temporary,basename(scriptPath));
    let result;
    try {
      writeFileSync(copy,bytes);
      result=await runScript(runner,{script:copy,purpose:`Agent-One Item ${item.number} ${purpose.trim()}`,timeout});
    } catch (error) {
      result={state:"runner_failed",reason:String(error.message).slice(0,300)};
    } finally { rmSync(temporary,{recursive:true,force:true}); }
    db.prepare("UPDATE runtime_nas_script_run SET state=?, result=?, finished_at=? WHERE scope=? AND project=? AND item_uid=? AND approval=? AND script_sha256=?")
      .run(String(result?.state ?? "unknown"),JSON.stringify(result),now(),...key);
    return {...result,scriptSha256,approvalEventId};
  }
  return {execute};
}
