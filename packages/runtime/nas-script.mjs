// 소유자가 승인했거나 되돌릴 수 있어 비서가 정한 해시 고정 NAS 관리 스크립트를 등록된 실행기로 한 번 실행한다.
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
// 자동 복귀 칸은 되돌린다고 긍정형으로 끝맺었을 때만 복귀 방법으로 친다. 생략·부정·수동·미정·빈 표시는 소유자에게 묻게 한다.
const recoveryStated=/(?:복귀|복원|롤백|되돌림|되돌린다|되돌립니다|되돌아간다|되돌아갑니다|되돌려\s*놓(?:는다|습니다|음))(?:한다|합니다|함|된다|됩니다|됨|시킨다|시킵니다|시킴)?[.!]?$|\b(?:restores?|reverts?|recovers?|rolls? ?back)\s+(?:to\s+)?(?:the\s+)?(?:previous|prior|old|last)\b/iu;
const recoveryDenied=[
  /(?:복귀|되돌|복원|롤백)[^.;\n]*?(?:않|없|못|불가|수동|미(?:지원|구현|정|제공)|필요|예정|어렵|어려|안\s*(?:함|됨|한|된|해|합|됩|하|되))/u,
  /(?:안|못)\s*(?:복귀|되돌|복원|롤백)|수동|직접|생략|미작성/u,
  /\b(?:no|not|never|cannot|without|none|manual(?:ly)?|unavailable|todo|tbd)\b|n't\b|\bn\/a\b/iu,
];
const recovers=text=>recoveryStated.test(text.trim()) && !recoveryDenied.some(pattern=>pattern.test(text));
const absoluteExecutable=path=>typeof path==="string" && isAbsolute(path) && (process.platform!=="win32" || parse(path).root.length>1);

// 비서가 정할 수 없는 일. 맞으면 되돌리기 스크립트가 있어도 소유자에게 묻는다(2026-12-22 사용자 결정).
const ownerOnly=[
  ["데이터 삭제",/\bdrop\s+(?:table|database|schema|column)\b|\btruncate\b|\bdelete\s+from\b|\brm\s+-\w*r|\brmtree\b|\bvolume\s+(?:rm|prune)\b|\bdropdb\b/iu],
  ["계정 권한 변경",/\b(?:create|alter|drop)\s+(?:role|user)\b|\bsuperuser\b|\bbypassrls\b|\b(?:useradd|usermod|userdel|passwd)\b|\bauthorized_keys\b/iu],
  ["외부 발송",/\bsmtp(?:lib)?\b|\bsendmail\b|\bsendgrid\b|\bmailgun\b|api\.telegram\.org|hooks\.slack\.com/iu],
];
// 파일을 지우는 명령. 대상이 모두 /tmp 아래로 글자 그대로 적힌 임시 파일 정리만 뺀다. 변수는 무엇인지 몰라 묻는다.
const removals=/(?<![-\w])rm[ \t]+(?:-[\w-]+[ \t]+)*(?:-[a-z]*f[a-z]*|--force)(?![\w-])([^\n;&|]*)|\bfind[ \t]+([^\n;|]*?)[ \t]-delete\b|\bos\.(?:remove|unlink)[ \t]*\(([^)\n]*)\)/giu;
const temporaryPath=word=>/^(["']?)\/tmp\/[^"'$`\\]+\1$/u.test(word) && !word.includes("..");
// 삭제 명령 뒤에서 대상이 아닌 것(버리는 출력, trap의 닫는 따옴표와 신호 이름)을 뗀다.
function targetsOnly(args,before) {
  const quote=/\btrap[ \t]+(["'])$/u.exec(before)?.[1];
  const rest=quote ? args.replace(new RegExp(`${quote}(?:[ \\t]+(?:EXIT|INT|TERM|HUP|ERR|QUIT|\\d+))+[ \\t]*(?=$|#)`,"u"),"") : args;
  return rest.replace(/(?:\d?>>?[ \t]*\/dev\/null(?![^\s#])|\d?>&\d|\d?>[ \t]*$)/gu," ");
}
function removesFiles(text) {
  return [...text.matchAll(removals)].some(({0:matched,1:rmArguments,2:findArguments,3:pyArgument,index})=>{
    // 다음 줄로 이은 명령은 이어 붙인 쪽에서 판단한다.
    if (/\\\r?$/u.test(rmArguments ?? "") && text[index+matched.length]==="\n") return false;
    const all=(rmArguments===undefined ? findArguments ?? pyArgument : targetsOnly(rmArguments,text.slice(0,index))).trim().split(/[ \t]+/u);
    const comment=all.findIndex(word=>word.startsWith("#")), words=comment<0 ? all : all.slice(0,comment);
    const paths=findArguments!==undefined ? words.slice(0,words.findIndex(word=>word.startsWith("-"))>>>0)
      : words.filter(word=>word && !word.startsWith("-") && !/^\d?>/u.test(word));
    return !paths.length || !paths.every(temporaryPath);
  });
}
// 소유자가 승인한 삭제·권한 문장과, 그 대상을 정하는 줄(값을 넣는 줄, 함수 선언과 부르는 줄)을 더 나올 것이 없을 때까지 모은다.
// 고친 판의 모음이 승인받은 판 안에 있어야 같은 범위다. 외부 발송이 있거나 셸 인자($1)로 대상을 받으면 undefined이고 다시 묻는다.
// 주석, 기다리는 시간(timeout), 바꾸지 않았다는 보고(production_unchanged)는 지우는 대상과 무관해 뺀다. 실행기는 스크립트에 인자를 주지 않으므로 파이썬의 argv는 대상을 바꾸지 못한다.
function ownerParts(source) {
  const text=source.replace(/\\\r?\n/gu," ").replace(/\r/gu,"").replace(/^[ \t]*(?:#.*|\w+\[["']production_unchanged["']\][ \t]*=.*)$/gmu,"")
    .replace(/\btimeout[ \t]*=[ \t]*[^,)\n]*/gu,"timeout="), parts=new Set(), names=new Set();
  if (ownerOnly.find(([name])=>name==="외부 발송")[1].test(text)) return;
  const add=(from,end)=>{
    const part=text.slice(from && text.lastIndexOf("\n",from-1)+1,end<0 ? undefined : end).trim();
    if (!part || parts.has(part)) return;
    parts.add(part);
    // 값이 끼어들 자리가 없는 글자열과 객체의 속성 이름은 대상을 정하는 이름이 아니다.
    for (const [word] of part.replace(/(?<![fF])(["'])[^"'${\n]*\1/gu,"''").matchAll(/(?<!\.)\b[A-Za-z_]\w*/gu)) names.add(word);
  };
  const lineEnd=at=>text.indexOf("\n",at);
  const patterns=[...ownerOnly.map(([,pattern])=>new RegExp(pattern.source,"giu")),removals];
  for (const {0:found,index} of patterns.flatMap(pattern=>[...text.matchAll(pattern)])) {
    // SQL 문장은 조건이 다음 줄에 이어지므로 세미콜론이나 빈 줄까지 본다.
    const rest=text.slice(index), length=/^(?:drop|truncate|delete|create|alter)/iu.test(found) ? rest.search(/;|\n[ \t]*\n/u) : rest.indexOf("\n");
    add(index,length<0 ? -1 : index+length);
  }
  if (!parts.size) return;
  for (const {index} of text.matchAll(/^.*(?:\bcd[ \t]|\bchdir\(|\bpsql\b|\bconnect\().*$/gmu)) add(index,lineEnd(index));
  // 값이 여러 줄이면 빈 줄까지 본다.
  const block=at=>{ const length=text.slice(at).search(/\n[ \t]*\n/u); return length<0 ? -1 : at+length; };
  // 줄마다 값이 바뀌는 이름을 한 번만 뽑아 둔다. 대입의 왼쪽, for의 변수, with·import의 as, 메서드를 부른 객체다.
  const sets=new Map(), words=part=>part.match(/[A-Za-z_]\w*/gu) ?? [];
  let at=0;
  for (const row of text.split("\n")) {
    const left=/^([^=(]*)(?<![!<>])=(?!=)/u.exec(row)?.[1] ?? "", loop=/\bfor\s+([^=]*?)\s+in\b/u.exec(row)?.[1] ?? "";
    for (const name of new Set([...words(left),...words(loop),...[...row.matchAll(/\bas[ \t]+(\w+)|\b(\w+)\.\w+\(/gu)].map(match=>match[1] ?? match[2])]))
      (sets.get(name) ?? sets.set(name,[]).get(name)).push([at,/[([{]\s*$/u.test(row)]);
    at+=row.length+1;
  }
  const functions=[...text.matchAll(/\bdef[ \t]+(\w+)\(([^)]*)\)/gu)].map(({1:called,2:args,index})=>({called,args:words(args),index}));
  for (const name of names) {
    for (const [index,open] of sets.get(name) ?? []) add(index,open ? block(index) : lineEnd(index));
    for (const {called,index} of functions.filter(({args})=>args.includes(name))) {
      add(index,lineEnd(index));
      for (const call of text.matchAll(new RegExp(`\\b${called}\\b`,"gu"))) add(call.index,lineEnd(call.index));
    }
  }
  return [...parts].some(part=>/\$[\d@*]|\$\{[\d@*]/u.test(part)) ? undefined : parts;
}
// 읽기만 한다고 회신했는데 이 표시가 있으면 쓰는 스크립트로 보고 되돌리기를 요구한다.
const writing=/\b(?:insert\s+into|update\s+["\w.]+\s+set|delete\s+from|alter\s+table|create\s+(?:table|index|schema)|drop\s+\w+|grant\s|revoke\s)|\bdocker\b[^\n]*\b(?:restart|stop|start|rm|run|up|down)\b/iu;
// 같은 값으로 다시 실행할 수 있는지는 끝난 상태의 이름이 아니라 운영에 남은 영향 하나로 정한다. 승인 방식과 등록 여부에 상관없이 같다.
// unchanged(바꾸지 않은 것이 확인됨)와 undone(되돌린 것이 확인됨)만 다시 실행한다. applied와 unknown은 막고, 모르는 상태는 모두 unknown이다.
const runLimit=3, runWindow=13*60_000;
const succeeded=result=>result?.state==="completed" && result.exit_code===0;
// 스크립트가 끝까지 돌고 마지막 출력 줄에 운영을 바꾸지 않았다고 스스로 알린 실행(쓰기 전 거절, 사본 연습).
function statedUnchanged(result) {
  if (result?.state!=="completed" || !Number.isInteger(result.exit_code)) return false;
  try {
    const last=JSON.parse(String(result.output).trim().split(/\r?\n/u).at(-1));
    return last?.production_unchanged===true || last?.state==="refused" && last.production_unchanged===undefined && result.exit_code!==0;
  } catch { return false; }
}
// 0이 아닌 코드로 끝나며 마지막 줄에 아직 도는 중이라고 알린 실행. NAS에서 따로 도는 긴 단계는 끝난 것도 실패한 것도 아니다.
function stillRunning(result) {
  if (result?.state!=="completed" || !Number.isInteger(result.exit_code) || result.exit_code===0) return false;
  try { return JSON.parse(String(result.output).trim().split(/\r?\n/u).at(-1))?.state==="running"; } catch { return false; }
}
const stillRunningNext="NAS에서 긴 단계가 아직 도는 중입니다. 실패가 아니므로 되돌리지 않았습니다. 예상 시간이 지난 뒤 같은 값으로 다시 부르면 적용은 건너뛰고 확인만 합니다. 횟수 제한은 없습니다.";
function runEffect({state,result,readOnly=false}) {
  if (readOnly) return "unchanged";
  if (state==="rolled_back") return "undone";
  if (state!=="completed") return "unknown";
  if (statedUnchanged(result)) return "unchanged";
  return succeeded(result) ? "applied" : "unknown";
}
// 기록된 실행을 다시 해도 되는지 판단한다. 막으면 이유와 다음 행동을 돌려준다.
// waiting은 확인만 다시 하는 경우다(도는 중이라고 알린 확인 스크립트, 도는 중으로 끝난 비서 결정 실행의 이어 보기).
function rerun(row,readOnly,at,fresh,waiting=false) {
  const result=row.result ? JSON.parse(row.result) : undefined;
  const effect=runEffect({state:row.state,result,readOnly});
  const running=row.state==="running" && row.started_at>at-runWindow;
  const allowed=!running && (readOnly || waiting || (effect==="unchanged" || effect==="undone") && row.attempts<runLimit);
  const next=running ? "아직 실행 중입니다. 끝난 뒤 결과를 확인하세요."
    : effect==="applied" ? "이미 적용됐으므로 다시 실행하지 않습니다. 바꿔야 하면 "+fresh
    : row.state==="still_running" ? "긴 단계가 아직 도는 중입니다. 시작한 Item에서 같은 값으로 다시 불러 확인하세요."
    : effect==="unknown" ? "운영이 바뀌었는지 확인되지 않아 다시 실행하지 않습니다. PM에게 실제 상태를 읽어 확인하게 하고, 다시 실행해야 하면 "+fresh
    : `운영은 바뀌지 않았지만 같은 스크립트를 ${runLimit}번 실행했습니다. PM에게 원인을 고치게 하고 `+fresh;
  return {allowed,stopped:{state:"already_run",runState:row.state,effect,attempts:row.attempts,...(result ? {result} : {}),next}};
}
const unchangedNext="운영을 바꾸지 않고 멈췄습니다. 결과의 이유를 해결한 뒤 같은 값으로 다시 부르세요. 소유자에게 다시 묻지 않습니다. 모두 "+runLimit+"번까지 실행합니다.";
const stoppedUnchanged=result=>!succeeded(result) && statedUnchanged(result);

// 실행기는 서명에 최대 20초, 전송에 timeout+40초를 쓴다. 그 전에 끊으면 요청 ID와 결과를 잃으므로 실행기의 제한보다 늦게 끊는다.
export const runnerDeadline=timeout=>(timeout+120)*1000;

// 등록된 실행기(pc-nas-admin.py run)를 부른다. 시험에서는 가짜를 넣는다.
export async function runRegisteredScript(runner,{script,purpose,timeout}) {
  const options={timeout:runnerDeadline(timeout),maxBuffer:1024*1024,windowsHide:true};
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

export function openNasScript({dir,db,scope,orca,nativeSession,runScript=runRegisteredScript,now=Date.now,queue,recordDecision=()=>{}}) {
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
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_nas_script_asked (
    scope TEXT NOT NULL, script_sha256 TEXT NOT NULL, script BLOB NOT NULL, PRIMARY KEY(scope,script_sha256)) STRICT`);
  // 비서와 호스트가 동시에 열어도 한 번만 더하도록 쓰기 잠금을 잡고 확인한다.
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const table of ["runtime_nas_script_run","runtime_nas_operation_run"])
      if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name='attempts'`).get())
        db.exec(`ALTER TABLE ${table} ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1`);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }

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
    // 여러 프로젝트의 비서가 같은 봇이라 봇 ID로는 갈리지 않는다. 등록된 비서 대화만 그 프로젝트의 스크립트를 실행한다.
    const chatsOf=name=>config[name]?.scriptRunner?.chats, listed=name=>Array.isArray(chatsOf(name)) && chatsOf(name).includes(nativeSession);
    if (chatsOf(project)===undefined ? Object.keys(config).some(listed) : !listed(project)) return {stop:{state:"chat_not_registered",
      next:"이 대화는 이 프로젝트의 NAS 스크립트를 실행하도록 등록되지 않았습니다. 이 대화의 프로젝트 이름으로 부르세요. 비서 대화가 바뀐 것이면 Agent-One 관리자에게 등록 변경을 요청하세요."}};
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

  // PM 회신에서 이 sha256으로 적힌 운영 항목을 찾는다. 비서가 혼자 만든 스크립트는 여기서 걸러진다.
  // 대화가 등록된 프로젝트는 그 대화로 온 회신만 근거로 삼아 다른 프로젝트의 스크립트를 쓰지 않는다.
  function reportedOperation(hash,chats) {
    const senders=chats?.map(chat=>"orca_session_id:"+chat);
    let replies=[];
    try { replies=db.prepare(`SELECT reply FROM runtime_assignment WHERE scope=? AND instr(lower(reply),?)>0
      ${senders ? `AND sender IN (${senders.map(()=>"?").join()})` : ""} ORDER BY rowid DESC LIMIT 5`).all(scope,hash,...(senders ?? [])); }
    catch { return undefined; }
    const find=(value,key)=>{
      if (!value || typeof value!=="object") return;
      if (!Array.isArray(value) && String(value.sha256).toLowerCase()===hash) return key==="checkScript" ? {...value,checks:true} : value;
      for (const [name,child] of Object.entries(value)) { const found=find(child,name); if (found) return found; }
    };
    for (const {reply} of replies) {
      try { const found=find(JSON.parse(reply)); if (found) return found; } catch { /* 구조가 없는 회신은 근거로 쓰지 않는다. */ }
    }
  }
  function ownerNeeded(bytes) {
    const text=bytes.toString("utf8");
    // 줄 끝 \로 이은 명령은 이어 붙여서도 본다. 주석 끝의 \는 잇지 않으므로 원문도 함께 본다.
    const forms=[text,text.replace(/\\\r?\n/gu," ")];
    const reasons=ownerOnly.filter(([name,pattern])=>forms.some(form=>pattern.test(form) || name==="데이터 삭제" && removesFiles(form))).map(([name])=>name);
    return reasons.length ? {state:"owner_approval_required",reasons,
      next:"비서가 정할 수 없는 작업입니다. advance_item의 approvalQuestion(approvalKind operation)으로 소유자에게 물으세요."} : undefined;
  }
  // PM 회신의 스크립트 가운데 소유자 승인이 필요한 것을 회신을 읽을 때 모두 알려, 승인을 나눠 묻지 않게 한다.
  function ownerScripts(reply) {
    let listed;
    try { const body=JSON.parse(reply); listed=(body.requiredOutputs ?? body).operationScripts; } catch { return []; }
    return (Array.isArray(listed) ? listed : []).flatMap(entry=>{
      const script=readHashed(entry?.path,entry?.sha256);
      const needed=script && ownerNeeded(script.bytes);
      return needed ? [{name:script.name,sha256:entry.sha256,reasons:needed.reasons}] : [];
    });
  }
  // 소유자에게 물을 스크립트의 바이트를 보관해, 승인 뒤 고친 판이 같은 범위인지 대조할 수 있게 한다.
  // 적힌 스크립트가 모두 비서가 정해 실행할 수 있는 것이면 묻지 않게 돌려보낸다.
  function reviewAsk(request) {
    const chats=nativeSession && Object.values(registration()).find(route=>route?.scriptRunner?.chats?.includes?.(nativeSession))?.scriptRunner.chats;
    const hashes=[...new Set(request.toLowerCase().match(/(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])/gu) ?? [])];
    const scripts=hashes.map(hash=>{ const reported=reportedOperation(hash,chats); return {hash,reported,file:reported && readHashed(reported.path,hash)}; });
    for (const {hash,file} of scripts) if (file) db.prepare("INSERT OR IGNORE INTO runtime_nas_script_asked VALUES(?,?,?)").run(scope,hash,file.bytes);
    // 되돌리기와 확인 스크립트는 본 스크립트에 딸린 것이라 따로 판단하지 않는다.
    const attached=new Set(scripts.flatMap(({reported})=>[reported?.rollbackScript?.sha256,reported?.checkScript?.sha256]));
    const main=scripts.filter(({hash})=>!attached.has(hash));
    if (main.length && main.every(({hash,reported,file})=>file && !ownPlan(reported,hash,file.bytes).stop)) return {reason:"decide_yourself",
      next:"적은 스크립트는 모두 되돌릴 수 있어 비서가 정하는 일입니다. 소유자에게 묻지 말고 nas_script_run에 ownDecision true로 실행하세요. 삭제, 외부 발송, 새 비용, 계정 권한처럼 따로 물을 것이 있으면 그 종류로 물으세요."};
  }
  // 승인받은 스크립트를 고친 판이면 그 승인으로 이어 실행한다. 삭제·권한·발송 부분과 거기에 쓰인 값이 승인받은 판에 그대로 있을 때만이다.
  function carriedApproval({around,approvalEventId,botId,bytes,key}) {
    const wanted=bytes && ownerParts(bytes.toString("utf8"));
    if (!wanted) return;
    for (const old of db.prepare("SELECT script_sha256 AS hash,script FROM runtime_nas_script_asked WHERE scope=?").all(scope)) {
      const approval=findOwnerApproval({events:around.events,approvalEventId,botId,mustInclude:[old.hash]});
      if (!approval.approved) continue;
      const approved=ownerParts(Buffer.from(old.script).toString("utf8"));
      if (!approved || ![...wanted].every(part=>approved.has(part))) continue;
      const run=db.prepare("SELECT state,result FROM runtime_nas_script_run WHERE scope=? AND project=? AND item_uid=? AND approval=? AND script_sha256=?").get(...key,old.hash);
      // 승인받은 판이 이미 적용됐거나 결과를 모르면 삭제가 두 번 될 수 있어 잇지 않는다.
      if (run && !["unchanged","undone"].includes(runEffect({state:run.state,result:run.result ? JSON.parse(run.result) : undefined}))) continue;
      return old.hash;
    }
  }
  const readHashed=(path,hash)=>{
    if (typeof path!=="string" || !isAbsolute(path) || !sha256.test(hash ?? "")) return;
    try { const bytes=readFileSync(path); return bytes.length<=maxScript && digest(bytes)===hash ? {name:basename(path),bytes} : undefined; } catch { return undefined; }
  };
  const readsOnly=(writes,bytes)=>writes===false && !writing.test(bytes.toString("utf8"));
  // 비서가 스스로 정해 실행할 조건. PM이 회신한 스크립트이고, 쓰는 일이면 되돌리기와 적용 뒤 확인 스크립트가 있어야 한다.
  function ownPlan(reported,scriptSha256,bytes,approved=false) {
    const refused=!approved && ownerNeeded(bytes);
    if (refused) return {stop:refused};
    if (!reported) return {stop:{state:"operation_not_reported",
      next:"PM 회신의 operationScripts에 이 sha256이 없습니다. PM에게 스크립트와 되돌리기·확인 스크립트를 맡기거나 소유자에게 물으세요."}};
    if (readsOnly(reported.writes,bytes)) return {};
    const rollback=readHashed(reported.rollbackScript?.path,reported.rollbackScript?.sha256);
    const check=readHashed(reported.checkScript?.path,reported.checkScript?.sha256);
    if (!rollback || !check || reported.rollbackScript.sha256===scriptSha256 || reported.checkScript.sha256===scriptSha256)
      return {stop:{state:"rollback_not_ready",
        next:"비서가 정해 실행하려면 PM 회신에 rollbackScript와 checkScript의 경로·sha256이 있고 파일이 그대로여야 합니다. PM에게 보완을 맡기거나 소유자에게 물으세요."}};
    return {rollback,check};
  }

  async function execute(input) {
    const {itemNumber,expectedVersion,project,scriptPath,scriptSha256,ownDecision,purpose,timeout}=input;
    const own=ownDecision===true;
    if (own===(input.approvalEventId!==undefined)) throw Error("Pass either approvalEventId or ownDecision true");
    const approvalEventId=own ? "secretary" : input.approvalEventId;
    if (!sha256.test(scriptSha256 ?? "") || !isAbsolute(scriptPath ?? "") || !own && !eventId.test(approvalEventId ?? "") ||
        typeof purpose!=="string" || !purpose.trim() || purpose.length>300 ||
        !Number.isSafeInteger(timeout) || timeout<1 || timeout>600) throw Error("Invalid NAS script request");
    const {stop,item,config,runner}=await context(itemNumber,expectedVersion,project);
    if (stop) return stop;

    // 승인은 사람의 답이다. 소유자가 이 비서의 요청 글(카드든 댓글이든)에 승인으로 답했고, 그 글에 이 스크립트의 sha256 전체가 적혀 있어야 한다.
    const around=own ? undefined : await readAround(show,itemNumber,approvalEventId).catch(()=>undefined);
    const approval=around && findOwnerApproval({events:around.events,approvalEventId,botId:item.owner.botId,mustInclude:[scriptSha256]});
    const carried=around && !approval.approved ? carriedApproval({around,approvalEventId,botId:item.owner.botId,
      bytes:readHashed(scriptPath,scriptSha256)?.bytes,key:[scope,project,item.uid,approvalEventId]}) : undefined;
    if (!own && !approval?.approved && !carried)
      return {state:"approval_not_found",reason:approval?.reason ?? "approval_event_unreadable",
        next:"advance_item의 approvalQuestion(approvalKind operation)으로 묻고, prerequisite에 스크립트마다 sha256 64자 전체와 효과·되돌리는 방법을 적으세요. 소유자가 그 질문 카드에 답하거나 Item 댓글로 \"승인\"이라고 답한 이벤트 ID를 approvalEventId로 넘기세요. 승인받은 스크립트를 고친 판은 PM 회신에 되돌리기·확인 스크립트가 있고 삭제·권한 부분이 그대로면 같은 승인 이벤트로 실행됩니다."};

    let bytes;
    try { bytes=readFileSync(scriptPath); } catch { return {state:"script_unreadable"}; }
    if (bytes.length>maxScript) return {state:"script_too_large"};
    if (digest(bytes)!==scriptSha256) return {state:"script_hash_mismatch",actualSha256:digest(bytes),
      next:own ? "스크립트가 PM 회신 뒤 바뀌었습니다. PM에게 바뀐 이유와 새 sha256을 받으세요." : "스크립트가 승인받은 뒤 바뀌었습니다. 같은 승인으로는 실행하지 않습니다. 바뀐 이유를 확인하고, 새 sha256과 바뀐 점을 prerequisite에 적어 advance_item의 approvalQuestion(approvalKind operation)으로 한 번 더 물으세요."};
    let runnerBytes;
    try { runnerBytes=readFileSync(runner.runner); } catch { return {state:"script_runner_not_registered"}; }
    if (digest(runnerBytes)!==runner.runnerSha256) return {state:"script_runner_changed"};
    const reported=reportedOperation(scriptSha256,runner.chats);
    const plan=own || carried ? ownPlan(reported,scriptSha256,bytes,Boolean(carried)) : undefined;
    if (plan?.stop) return plan.stop;
    const readOnly=readsOnly(reported?.writes,bytes);
    const checks=reported?.checks===true || reported?.writes===false;

    const key=[scope,project,item.uid,approvalEventId,scriptSha256];
    const stored=()=>db.prepare("SELECT * FROM runtime_nas_script_run WHERE scope=? AND project=? AND item_uid=? AND approval=? AND script_sha256=?").get(...key);
    let resumed;
    db.exec("BEGIN IMMEDIATE");
    try {
      const done=stored();
      if (plan?.rollback && done?.state==="still_running") resumed=JSON.parse(done.result).applied;
      const waiting=Boolean(resumed) || checks && Boolean(done?.result) && stillRunning(JSON.parse(done.result));
      const again=done && rerun(done,readOnly,now(),own ? "PM에게 새 스크립트를 받으세요." : "새 스크립트를 받거나 소유자에게 새로 승인받으세요.",waiting);
      if (again && !again.allowed) { db.exec("COMMIT"); return again.stopped; }
      // 비서가 정한 실행은 Item을 바꿔도 새로 세지 않는다. 이미 적용했거나 결과를 모르는 스크립트는 다시 실행하지 않는다.
      if (own) for (const row of db.prepare("SELECT * FROM runtime_nas_script_run WHERE scope=? AND project=? AND script_sha256=?").all(scope,project,scriptSha256)) {
        if (resumed && row.item_uid===item.uid && row.approval===approvalEventId) continue;
        const other=rerun(row,readOnly,now(),"PM에게 새 스크립트를 받거나 소유자에게 승인받으세요.");
        if (!other.allowed) { db.exec("COMMIT"); return {...other.stopped,item:row.item}; }
      }
      const busy=nasBusy(config,project);
      if (busy) {
        // NAS 차례 줄에 서서, 비면 Agent-One이 이 대화를 깨운다. 승인은 쓰지 않았으므로 같은 승인으로 다시 부를 수 있다.
        const position=queue?.queueScript(config,project,item,scriptSha256);
        db.exec("COMMIT");
        return {state:"nas_busy",blockingProject:busy.project,blockingItem:busy.item,
          ...(position ? {position,next:"다시 예약하지 마세요. NAS가 비면 Agent-One이 이 대화를 깨웁니다. 그때 "+(own ? "같은 값으로" : "같은 승인 이벤트로")+" 한 번만 다시 부르세요."} : {})};
      }
      queue?.leaveScriptQueue(project,item.uid,scriptSha256);
      db.prepare(`INSERT INTO runtime_nas_script_run(scope,project,item_uid,approval,script_sha256,item,purpose,state,started_at) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT DO UPDATE SET purpose=excluded.purpose,state=excluded.state,started_at=excluded.started_at,result=NULL,finished_at=NULL,attempts=attempts+?`)
        .run(...key,item.number,purpose,"running",now(),resumed ? 0 : 1);
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }

    const label=`Agent-One Item ${item.number} ${purpose.trim()}`;
    let result=resumed ?? await runCopy(runner,basename(scriptPath),bytes,label,timeout);
    // 확인·되돌리기도 각각 오래 걸릴 수 있어 단계마다 실행 중 표시의 시각을 새로 적는다. 마지막 단계 뒤 runWindow가 지나면 더 막지 않는다.
    if (plan) result=await settleOwn(plan,result,(script,step)=>{
      // 시각 기록에 실패해도 확인·되돌리기는 반드시 실행한다.
      try { db.prepare("UPDATE runtime_nas_script_run SET started_at=? WHERE scope=? AND project=? AND item_uid=? AND approval=? AND script_sha256=?").run(now(),...key); }
      catch { /* 표시가 오래돼 웹 배포가 일찍 풀릴 수 있을 뿐이다. */ }
      return runCopy(runner,script.name,script.bytes,`${label} (${step})`,timeout);
    },Boolean(resumed));
    db.prepare("UPDATE runtime_nas_script_run SET state=?, result=?, finished_at=? WHERE scope=? AND project=? AND item_uid=? AND approval=? AND script_sha256=?")
      .run(String(result?.state ?? "unknown"),JSON.stringify(result),now(),...key);
    // 실행은 이미 끝났으므로 요약 기록이 실패해도 결과는 그대로 돌려준다.
    // 도는 중인 단계를 이어 보기만 한 것은 하루 요약에 다시 싣지 않는다.
    if (own && !(resumed && result.state==="still_running")) try { recordDecision({item:item.number,kind:"decision",text:`운영 작업 실행 — ${purpose.trim()} (결과: ${stoppedUnchanged(result) ? "바꾸지 않고 멈춤" : ownOutcome[result.state] ?? "확인 필요"})`}); } catch { /* 요약에서만 빠진다. */ }
    return {...result,...(stoppedUnchanged(result) ? {next:unchangedNext} : checks && stillRunning(result) ? {next:stillRunningNext} : {}),scriptSha256,...(own ? {decidedBy:"secretary"} : {approvalEventId,...(carried ? {carriedFrom:carried} : {})})};
  }
  const ownOutcome={completed:"성공",rolled_back:"실패해 되돌림",rollback_failed:"되돌리기 실패",still_running:"아직 진행 중"};
  // 적용이 실패했거나 적용 뒤 확인이 실패하면 되돌린다. 실행 여부를 모르면 되돌리지 않고 실제 상태부터 보게 한다.
  async function settleOwn({rollback,check},applied,run,resumed) {
    if (applied?.state!=="completed") return {...applied,state:"apply_unconfirmed",
      next:"적용됐는지 확인되지 않았습니다. 다시 실행하지 말고 PM에게 실제 상태를 읽어 확인하게 하세요."};
    // 바꾸지 않고 멈췄으면 되돌릴 것이 없다. 되돌리기를 부르면 "되돌릴 것 없음" 거절이 되돌리기 실패로 남는다.
    if (stoppedUnchanged(applied)) return applied;
    if (!rollback) return succeeded(applied) ? applied : stillRunning(applied) ? {...applied,state:"still_running",next:stillRunningNext} : {...applied,state:"read_failed"};
    const checked=succeeded(applied) || stillRunning(applied) ? await run(check,"적용 뒤 확인") : undefined;
    // 도는 중인 단계를 되돌리면 작업 도중에 지우게 된다. 이어 보다가 확인 자체가 끝나지 못한 것도 단계의 실패가 아니다.
    if (stillRunning(checked) || resumed && checked?.state!=="completed") return {state:"still_running",applied,check:checked,next:stillRunningNext};
    if (succeeded(checked)) return {...applied,check:checked};
    const restored=await run(rollback,"되돌리기");
    return {state:succeeded(restored) ? "rolled_back" : "rollback_failed",applied,...(checked ? {check:checked} : {}),rollback:restored,
      next:succeeded(restored) ? "이전 상태로 되돌렸습니다. 결과에서 거절 이유를 확인하세요. 아직 갖춰지지 않은 조건 때문이면 그 조건을 먼저 해결한 뒤 같은 값으로 다시 부르고, 스크립트가 틀렸으면 PM에게 고친 새 스크립트를 맡기세요."
        : "되돌리기도 실패했습니다. 바로 PM에게 복구를 맡기고 소유자에게 알리세요."};
  }
  // 반복 운영(앱 서버 교체 등)의 템플릿을 소유자 승인 한 번으로 등록한다. 템플릿 바이트는 원장에 보관해 원본 파일이 바뀌어도 영향이 없다.
  async function registerOperation(input) {
    const {itemNumber,project,operation,templatePath,templateSha256,ownDecision,writes}=input;
    const own=ownDecision===true;
    if (own===(input.approvalEventId!==undefined)) throw Error("Pass either approvalEventId or ownDecision true");
    const approvalEventId=own ? "secretary" : input.approvalEventId;
    if (!operationName.test(operation ?? "") || !sha256.test(templateSha256 ?? "") || !isAbsolute(templatePath ?? "") ||
        !own && !eventId.test(approvalEventId ?? "") || typeof writes!=="boolean") throw Error("Invalid NAS operation registration");
    const {stop,item,runner}=await context(itemNumber,undefined,project);
    if (stop) return stop;
    const current=db.prepare("SELECT template_sha256,approval FROM runtime_nas_operation WHERE scope=? AND project=? AND operation=?").get(scope,project,operation);
    if (current?.template_sha256===templateSha256) return {state:"already_registered",operation,templateSha256};
    // 소유자가 승인해 등록한 템플릿은 소유자의 승인으로만 바꾼다.
    if (own && current && current.approval!=="secretary") return {state:"owner_approval_required",reasons:["소유자가 승인한 템플릿 교체"],
      next:"advance_item의 approvalQuestion(approvalKind operation)으로 작업 이름과 새 템플릿 sha256을 적어 물은 뒤 approvalEventId로 다시 등록하세요."};
    let bytes;
    try { bytes=readFileSync(templatePath); } catch { return {state:"template_unreadable"}; }
    if (bytes.length>maxScript) return {state:"script_too_large"};
    if (digest(bytes)!==templateSha256) return {state:"script_hash_mismatch",actualSha256:digest(bytes)};
    if (!bytes.toString("utf8").includes(candidatePlaceholder))
      return {state:"template_without_candidate",next:`템플릿에 ${candidatePlaceholder} 자리표시가 있어야 합니다. 배포한 판을 고정해 적은 스크립트는 등록하지 않습니다.`};
    // 비서가 정해 등록하려면 PM이 자동 복귀 방법과 함께 회신한 템플릿이어야 한다.
    if (own) {
      const refused=ownerNeeded(bytes);
      if (refused) return refused;
      const reported=reportedOperation(templateSha256,runner.chats);
      if (reported?.operation!==operation || !["effect","rollback"].every(name=>typeof reported[name]==="string" && reported[name].trim()) || !recovers(reported.rollback))
        return {state:"operation_not_reported",next:"PM 회신의 operationTemplates에 이 작업 이름과 sha256, 효과, 실패 시 자동 복귀가 있어야 합니다. PM에게 보완을 맡기거나 소유자에게 물으세요."};
    }
    // 등록 승인은 사람의 답이다. 비서의 요청 글에 작업 이름과 템플릿 sha256 전체가 있어야 한다.
    const around=own ? undefined : await readAround(show,itemNumber,approvalEventId).catch(()=>undefined);
    const approval=around && findOwnerApproval({events:around.events,approvalEventId,botId:item.owner.botId,mustInclude:[templateSha256,operation]});
    if (!own && !approval?.approved)
      return {state:"approval_not_found",reason:approval?.reason ?? "approval_event_unreadable",
        next:"advance_item의 approvalQuestion(approvalKind operation)으로 한 번 묻고, prerequisite에 작업 이름, 템플릿 sha256 64자 전체, 효과, 실패 시 자동 복귀와 되돌리는 방법을 적으세요. 등록한 뒤에는 배포마다 묻지 않습니다."};
    db.prepare(`INSERT INTO runtime_nas_operation(scope,project,operation,template_sha256,template,file_name,writes,item,item_uid,approval,registered_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope,project,operation) DO UPDATE SET template_sha256=excluded.template_sha256,
      template=excluded.template,file_name=excluded.file_name,writes=excluded.writes,item=excluded.item,item_uid=excluded.item_uid,
      approval=excluded.approval,registered_at=excluded.registered_at`)
      .run(scope,project,operation,templateSha256,bytes,basename(templatePath),writes ? 1 : 0,item.number,item.uid,approvalEventId,now());
    if (own) try { recordDecision({item:item.number,kind:"decision",text:`되풀이 운영 작업 등록 — ${operation}`}); } catch { /* 요약에서만 빠진다. */ }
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
      next:"PM이 만든 템플릿을 register_nas_operation으로 한 번 등록하세요. 그 전에는 nas_script_run을 씁니다."};
    // 같은 프로젝트에서 NAS 배포가 성공한 후보만 넣는다. 아무 판으로나 바꾸지 못하게 한다.
    const success=deploymentAdapters[project]?.success;
    let deployed;
    try { deployed=success && db.prepare("SELECT 1 FROM runtime_nas_request WHERE project=? AND candidate=? AND last_state=? LIMIT 1").get(project,candidate,success); }
    catch { deployed=undefined; }
    if (!deployed) return {state:"candidate_not_deployed",next:"이 후보는 이 프로젝트의 NAS 배포 성공 기록이 없습니다. 웹 배포가 성공한 뒤 부르세요."};
    // 마지막으로 성공한 배포의 후보만 넣는다. 옛 후보를 넣으면 운영이 조용히 이전 판으로 돌아간다.
    // "마지막"은 접수 순서로 정한다. 상태를 조회한 시각이나 뒤늦게 가져온 과거 기록(baseline '{}')은 순서를 바꾸지 않는다.
    // 마지막 접수 성공 뒤에 다른 후보의 과거 기록을 가져왔거나 과거 기록뿐이면 앞뒤를 알 수 없어 최신을 정하지 않는다.
    const rows=db.prepare("SELECT rowid AS position, candidate, baseline<>'{}' AS sent FROM runtime_nas_request WHERE project=? AND last_state=? ORDER BY sent DESC, rowid DESC").all(project,success);
    const [first]=rows;
    const unordered=rows.some(row=>row.candidate!==first.candidate && (!first.sent || !row.sent && row.position>first.position));
    const latest=unordered ? null : first.candidate;
    if (latest!==candidate) return {state:"candidate_superseded",latestCandidate:latest,
      next:"마지막으로 배포에 성공한 후보가 아닙니다. latestCandidate가 있으면 그 값으로 부르세요. 이 옛 판으로 되돌려야 하면 PM에게 템플릿에 이 커밋을 넣은 스크립트를 만들어 operationScripts로 받고, 소유자에게 승인받아 nas_script_run을 approvalEventId로 부르세요."};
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
      const again=done && rerun(done,readsOnly(registered.writes===1,bytes),now(),"PM이 고친 템플릿을 다시 등록하세요.");
      if (again && !again.allowed) { db.exec("COMMIT"); return again.stopped; }
      const busy=nasBusy(config,project);
      if (busy) {
        const position=queue?.queueScript(config,project,item,renderedSha256);
        db.exec("COMMIT");
        return {state:"nas_busy",blockingProject:busy.project,blockingItem:busy.item,
          ...(position ? {position,next:"다시 예약하지 마세요. NAS가 비면 Agent-One이 이 대화를 깨웁니다. 그때 nas_operation_run을 같은 값으로 한 번 다시 부르세요."} : {})};
      }
      queue?.leaveScriptQueue(project,item.uid,renderedSha256);
      db.prepare(`INSERT INTO runtime_nas_operation_run(scope,project,operation,template_sha256,candidate,item_uid,item,state,started_at) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT DO UPDATE SET state=excluded.state,started_at=excluded.started_at,result=NULL,finished_at=NULL,attempts=attempts+1`)
        .run(...key,item.number,"running",now());
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    const result=await runCopy(runner,registered.file_name,bytes,`Agent-One Item ${item.number} ${operation} ${candidate.slice(0,8)}`,timeout);
    db.prepare("UPDATE runtime_nas_operation_run SET state=?, result=?, finished_at=? WHERE scope=? AND project=? AND operation=? AND template_sha256=? AND candidate=? AND item_uid=?")
      .run(String(result?.state ?? "unknown"),JSON.stringify(result),now(),...key);
    return {...result,...(stoppedUnchanged(result) ? {next:unchangedNext} : {}),operation,candidate,templateSha256:registered.template_sha256,renderedSha256,writes:registered.writes===1};
  }

  function listOperations(project) {
    return {operations:db.prepare("SELECT operation,template_sha256 AS templateSha256,writes,item,approval,registered_at AS registeredAt FROM runtime_nas_operation WHERE scope=? AND project=? ORDER BY operation")
      .all(scope,project).map(row=>({...row,writes:row.writes===1}))};
  }
  return {reviewAsk,execute,registerOperation,runOperation,listOperations,ownerScripts};
}
