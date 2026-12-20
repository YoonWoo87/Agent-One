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
// 등록 운영 절차: 소유자가 한 번 승인한 템플릿에 이 자리표시를 배포에 성공한 후보 커밋으로 바꿔 실행한다.
export const candidatePlaceholder="{{AGENT_ONE_CANDIDATE}}";
const operationName=/^[a-z0-9][a-z0-9-]{0,39}$/u, commit=/^[a-f0-9]{40}$/u;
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
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_nas_operation (
    scope TEXT NOT NULL, project TEXT NOT NULL, operation TEXT NOT NULL, template_sha256 TEXT NOT NULL, template BLOB NOT NULL,
    file_name TEXT NOT NULL, writes INTEGER NOT NULL, item INTEGER NOT NULL, item_uid TEXT NOT NULL, approval TEXT NOT NULL,
    registered_at INTEGER NOT NULL, PRIMARY KEY(scope,project,operation)) STRICT`);
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_nas_operation_run (
    scope TEXT NOT NULL, project TEXT NOT NULL, operation TEXT NOT NULL, template_sha256 TEXT NOT NULL, candidate TEXT NOT NULL,
    item_uid TEXT NOT NULL, item INTEGER NOT NULL, state TEXT NOT NULL, result TEXT, started_at INTEGER NOT NULL, finished_at INTEGER,
    PRIMARY KEY(scope,project,operation,template_sha256,candidate,item_uid)) STRICT`);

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

  // 이 비서 대화의 활성 Item과 등록된 실행기를 확인한다. 문제가 있으면 {stop}으로 돌려준다.
  async function context(itemNumber,expectedVersion,project) {
    if (!nativeSession) throw Error("Use the original authenticated Orca secretary chat");
    if (!Number.isSafeInteger(itemNumber) || itemNumber<1) throw Error("Invalid Orca Item number");
    const {item}=await show(itemNumber);
    if (item.chat?.id!==nativeSession || item.chat.gone || !item.owner?.botId || item.assignee?.botId!==item.owner.botId)
      throw Error("Use the original authenticated Orca secretary chat");
    if (expectedVersion!==undefined && item.version!==expectedVersion) return {stop:{state:"item_changed",version:item.version}};
    // 대기(waiting)는 Agent-One이 걸어 둔 보류라 소유자 승인 뒤 바로 실행할 수 있다.
    if (!["in_progress","working","waiting"].includes(item.status)) return {stop:{state:"item_not_active",status:item.status}};
    if (item.question?.decisions?.length) return {stop:{state:"decision_pending",version:item.version}};
    const config=registration();
    const route=Object.hasOwn(config,project) ? config[project] : undefined;
    const runner=route?.scriptRunner;
    if (!route || route.bot!==item.owner.botId || !absoluteExecutable(runner?.python) || !isAbsolute(runner?.runner ?? "") ||
        !sha256.test(runner?.runnerSha256 ?? "")) return {stop:{state:"script_runner_not_registered"}};
    return {item,config,runner};
  }

  // 확인한 바이트의 사본을 Agent-One 임시 폴더에 두고 등록된 실행기로 실행한다. 확인 뒤 원본이 바뀌어도 영향이 없다.
  async function runCopy(runner,name,bytes,purpose,timeout) {
    const temporary=mkdtempSync(join(tmpdir(),"agent-one-nas-script-"));
    const copy=join(temporary,name);
    try {
      writeFileSync(copy,bytes);
      return await runScript(runner,{script:copy,purpose,timeout});
    } catch (error) {
      return {state:"runner_failed",reason:String(error.message).slice(0,300)};
    } finally { rmSync(temporary,{recursive:true,force:true}); }
  }

  async function execute(input) {
    const {itemNumber,expectedVersion,project,scriptPath,scriptSha256,approvalEventId,purpose,timeout}=input;
    if (!sha256.test(scriptSha256 ?? "") || !isAbsolute(scriptPath ?? "") || !eventId.test(approvalEventId ?? "") ||
        typeof purpose!=="string" || !purpose.trim() || purpose.length>300 ||
        !Number.isSafeInteger(timeout) || timeout<1 || timeout>600) throw Error("Invalid NAS script request");
    const {stop,item,config,runner}=await context(itemNumber,expectedVersion,project);
    if (stop) return stop;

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

    const result=await runCopy(runner,basename(scriptPath),bytes,`Agent-One Item ${item.number} ${purpose.trim()}`,timeout);
    db.prepare("UPDATE runtime_nas_script_run SET state=?, result=?, finished_at=? WHERE scope=? AND project=? AND item_uid=? AND approval=? AND script_sha256=?")
      .run(String(result?.state ?? "unknown"),JSON.stringify(result),now(),...key);
    return {...result,scriptSha256,approvalEventId};
  }
  // 반복 운영(앱 서버 교체 등)의 템플릿을 소유자 승인 한 번으로 등록한다. 템플릿 바이트는 원장에 보관해 원본 파일이 바뀌어도 영향이 없다.
  async function registerOperation(input) {
    const {itemNumber,project,operation,templatePath,templateSha256,approvalEventId,writes}=input;
    if (!operationName.test(operation ?? "") || !sha256.test(templateSha256 ?? "") || !isAbsolute(templatePath ?? "") ||
        !eventId.test(approvalEventId ?? "") || typeof writes!=="boolean") throw Error("Invalid NAS operation registration");
    const {stop,item}=await context(itemNumber,undefined,project);
    if (stop) return stop;
    const current=db.prepare("SELECT template_sha256 FROM runtime_nas_operation WHERE scope=? AND project=? AND operation=?").get(scope,project,operation);
    if (current?.template_sha256===templateSha256) return {state:"already_registered",operation,templateSha256};
    let bytes;
    try { bytes=readFileSync(templatePath); } catch { return {state:"template_unreadable"}; }
    if (bytes.length>maxScript) return {state:"script_too_large"};
    if (digest(bytes)!==templateSha256) return {state:"script_hash_mismatch",actualSha256:digest(bytes)};
    if (!bytes.toString("utf8").includes(candidatePlaceholder))
      return {state:"template_without_candidate",next:`템플릿에 ${candidatePlaceholder} 자리표시가 있어야 합니다. 배포한 판을 고정해 적은 스크립트는 등록하지 않습니다.`};
    // 등록 승인은 사람의 답이다. 비서의 요청 글에 작업 이름과 템플릿 sha256 전체가 있어야 한다.
    const around=await readAround(show,itemNumber,approvalEventId).catch(()=>undefined);
    const approval=around && findOwnerApproval({events:around.events,approvalEventId,botId:item.owner.botId,mustInclude:[templateSha256,operation]});
    if (!approval?.approved)
      return {state:"approval_not_found",reason:approval?.reason ?? "approval_event_unreadable",
        next:"advance_item의 approvalQuestion(approvalKind operation)으로 한 번 묻고, prerequisite에 작업 이름, 템플릿 sha256 64자 전체, 효과, 실패 시 자동 복귀와 되돌리는 방법을 적으세요. 등록한 뒤에는 배포마다 묻지 않습니다."};
    db.prepare(`INSERT INTO runtime_nas_operation(scope,project,operation,template_sha256,template,file_name,writes,item,item_uid,approval,registered_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope,project,operation) DO UPDATE SET template_sha256=excluded.template_sha256,
      template=excluded.template,file_name=excluded.file_name,writes=excluded.writes,item=excluded.item,item_uid=excluded.item_uid,
      approval=excluded.approval,registered_at=excluded.registered_at`)
      .run(scope,project,operation,templateSha256,bytes,basename(templatePath),writes ? 1 : 0,item.number,item.uid,approvalEventId,now());
    return {state:"registered",operation,templateSha256,previousSha256:current?.template_sha256 ?? null};
  }

  // 등록된 운영 절차를 NAS 배포에 성공한 후보 커밋으로 실행한다. 소유자에게 다시 묻지 않는다.
  async function runOperation(input) {
    const {itemNumber,expectedVersion,project,operation,candidate,timeout}=input;
    if (!operationName.test(operation ?? "") || !commit.test(candidate ?? "") ||
        !Number.isSafeInteger(timeout) || timeout<1 || timeout>600) throw Error("Invalid NAS operation request");
    const {stop,item,config,runner}=await context(itemNumber,expectedVersion,project);
    if (stop) return stop;
    const registered=db.prepare("SELECT * FROM runtime_nas_operation WHERE scope=? AND project=? AND operation=?").get(scope,project,operation);
    if (!registered) return {state:"operation_not_registered",
      next:"PM이 만든 템플릿을 register_nas_operation으로 한 번 등록하세요(소유자 승인 한 번). 그 전에는 nas_script_run을 씁니다."};
    // 같은 프로젝트에서 NAS 배포가 성공한 후보만 넣는다. 아무 판으로나 바꾸지 못하게 한다.
    const success=deploymentAdapters[project]?.success;
    let deployed;
    try { deployed=success && db.prepare("SELECT 1 FROM runtime_nas_request WHERE project=? AND candidate=? AND last_state=? LIMIT 1").get(project,candidate,success); }
    catch { deployed=undefined; }
    if (!deployed) return {state:"candidate_not_deployed",next:"이 후보는 이 프로젝트의 NAS 배포 성공 기록이 없습니다. 웹 배포가 성공한 뒤 부르세요."};
    let runnerBytes;
    try { runnerBytes=readFileSync(runner.runner); } catch { return {state:"script_runner_not_registered"}; }
    if (digest(runnerBytes)!==runner.runnerSha256) return {state:"script_runner_changed"};
    const template=Buffer.from(registered.template);
    if (digest(template)!==registered.template_sha256) return {state:"template_changed"};
    const bytes=Buffer.from(template.toString("utf8").replaceAll(candidatePlaceholder,candidate),"utf8");
    const renderedSha256=digest(bytes);

    const key=[scope,project,operation,registered.template_sha256,candidate,item.uid];
    db.exec("BEGIN IMMEDIATE");
    try {
      const done=db.prepare("SELECT * FROM runtime_nas_operation_run WHERE scope=? AND project=? AND operation=? AND template_sha256=? AND candidate=? AND item_uid=?").get(...key);
      if (done) {
        db.exec("COMMIT");
        return {state:"already_run",runState:done.state,...(done.result ? {result:JSON.parse(done.result)} : {}),
          next:"같은 템플릿·후보는 이 Item에서 한 번만 실행합니다. 실패를 고치려면 PM이 템플릿을 고치고 다시 등록하세요."};
      }
      const busy=nasBusy(config,project);
      if (busy) {
        const position=queue?.queueScript(config,project,item,renderedSha256);
        db.exec("COMMIT");
        return {state:"nas_busy",blockingProject:busy.project,blockingItem:busy.item,
          ...(position ? {position,next:"다시 예약하지 마세요. NAS가 비면 Agent-One이 이 대화를 깨웁니다. 그때 nas_operation_run을 같은 값으로 한 번 다시 부르세요."} : {})};
      }
      queue?.leaveScriptQueue(project,item.uid,renderedSha256);
      db.prepare("INSERT INTO runtime_nas_operation_run(scope,project,operation,template_sha256,candidate,item_uid,item,state,started_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(...key,item.number,"running",now());
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    const result=await runCopy(runner,registered.file_name,bytes,`Agent-One Item ${item.number} ${operation} ${candidate.slice(0,8)}`,timeout);
    db.prepare("UPDATE runtime_nas_operation_run SET state=?, result=?, finished_at=? WHERE scope=? AND project=? AND operation=? AND template_sha256=? AND candidate=? AND item_uid=?")
      .run(String(result?.state ?? "unknown"),JSON.stringify(result),now(),...key);
    return {...result,operation,candidate,templateSha256:registered.template_sha256,renderedSha256,writes:registered.writes===1};
  }

  function listOperations(project) {
    return {operations:db.prepare("SELECT operation,template_sha256 AS templateSha256,writes,item,approval,registered_at AS registeredAt FROM runtime_nas_operation WHERE scope=? AND project=? ORDER BY operation")
      .all(scope,project).map(row=>({...row,writes:row.writes===1}))};
  }
  return {execute,registerOperation,runOperation,listOperations};
}
