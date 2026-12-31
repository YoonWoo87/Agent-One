// Agent-One 비서가 셸에서 직접 Orca 대기 상태를 쓰는 호출을 차단한다.
import {lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,writeFileSync} from "node:fs";
import {dirname,isAbsolute,join,relative,resolve} from "node:path";
import {homedir,tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";

const commandHead = /(?:^|[\s&|;('"])(?:"[^"\r\n]*?[\\/]orca(?:-dev)?(?:\.exe|\.cmd|\.ps1)?"|'[^'\r\n]*?[\\/]orca(?:-dev)?(?:\.exe|\.cmd|\.ps1)?'|(?:[^\s"';|&()]+[\\/])?orca(?:-dev)?(?:\.exe|\.cmd|\.ps1)?)\s+["']?bot["']?\s+["']?item["']?\s+["']?set["']?(?=\s|$)/giu;
const shellWords = /(?:"[^"]*"|'[^']*'|[^\s"';&|\r\n])+|[;&|\r\n]/gu;

export function deniesDirectItemWait(command) {
  if (typeof command !== "string") return false;
  return [...command.matchAll(commandHead)].some(match => {
    const args=[];
    for(const word of command.slice(match.index + match[0].length).matchAll(shellWords)){
      if(/^[;&|\r\n]$/u.test(word[0]))break;
      args.push(word[0].replace(/["']/gu,"").toLowerCase());
    }
    return args.some((arg,index)=>arg==="--status=waiting"||(arg==="--status"&&args[index+1]==="waiting"));
  });
}

// 셸에서 직접 Needs you 질문을 올리면 질문 종류 확인과 중복 질문 거부를 건너뛴다.
export function deniesDirectItemQuestion(command) {
  if (typeof command !== "string") return false;
  return [...command.matchAll(commandHead)].some(match => {
    const args=[];
    for(const word of command.slice(match.index + match[0].length).matchAll(shellWords)){
      if(/^[;&|\r\n]$/u.test(word[0]))break;
      args.push(word[0].replace(/["']/gu,"").toLowerCase());
    }
    return args.some((arg,index)=>arg==="--ask"||arg.startsWith("--ask=")||arg==="--status=needs-you"||(arg==="--status"&&args[index+1]==="needs-you"));
  });
}

// Claude Code adds agent_id to a tool call made inside a sub-agent. The helpers are installed for the secretary only.
const helpers=["biseo-lookup","biseo-helper"];
const inside=(folder,path)=>{
  const route=relative(folder,path);
  return route!=="" && !isAbsolute(route) && !/^\.\.(?:[\\/]|$)/u.test(route);
};
// Follow links of the nearest existing folder, so a junction in the bot home cannot reach a project.
function real(path) {
  try { return realpathSync.native(path); } catch {
    const parent=dirname(path);
    return parent===path ? path : join(real(parent),path.slice(parent.length).replace(/^[\\/]+/u,""));
  }
}
function helperPolicy(input,tool,home) {
  if(!home || !lstatSync(join(home,".claude","agents",helpers[0]+".md"),{throwIfNoEntry:false})?.isFile())return undefined;
  if(/^(?:Agent|Task)$/u.test(tool) && !input.agent_id && helpers.includes(input.tool_input?.subagent_type))return null;
  if(!/^(?:Edit|MultiEdit|Write|NotebookEdit)$/u.test(tool) || input.agent_id)return undefined;
  const path=input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  const target=typeof path==="string" && real(resolve(input.cwd ?? home,path));
  const own=real(home);
  // The bot's own settings and hooks stay outside what its main chat may rewrite.
  if(target && !/^\.(?:claude|codex|agents)$/iu.test(relative(own,target).split(/[\\/]/u)[0]) &&
    [own,real(tmpdir()),join(real(homedir()),".claude","projects")].some(folder=>inside(folder,target)))return null;
  return "비서의 본 대화는 프로젝트 파일을 직접 고치지 않습니다. 단순 작업은 biseo-helper에게, 제품 업무는 assign_role로 담당 PM에게 맡기세요.";
}

// PM replies and NAS results already wake the chat from Agent-One, so a model check-in is only a safety net.
export const maxCheckInMs=2*60*60*1000;
function lateCheckIn(command,now) {
  if(!/(?:^|[\s/\\])orca(?:-dev)?(?:\.exe|\.cmd|\.ps1)?\s+automations\s+(?:create|edit)\b/iu.test(command))return null;
  const by=command.match(/(?:^|\s)--by(?:=|\s+)(.+?)(?=\s+--|[;&|\r\n]|$)/iu)?.[1]?.trim();
  const at=by===undefined ? NaN : Date.parse(by);
  if(!Number.isFinite(at) || at-now<=maxCheckInMs)return null;
  return "확인 예약은 지금부터 2시간 안으로 잡으세요. PM 회신과 NAS 배포 결과는 Agent-One이 확인해 이 대화를 깨웁니다. "+
    "사용자 결정을 기다릴 때는 예약하지 말고, 외부 일정이나 소유자가 편한 때까지 더 기다려야 하면 advance_item의 waitUntil에 다시 볼 시각과 이유를 적으세요.";
}

// 검수·도서관·조사 봇만 회신을 마친 자기 Item을 직접 닫는다. 비서와 목록에 없는 역할은 정식 완료 경로를 쓴다.
// PM 역할(software_pm 등)은 이 훅이 설치되는 봇이 아니므로 목록에 넣지 않는다.
const closerRoles=new Set(["ot","wiki","technical_research"]);
function roleOf(home) {
  try { return readFileSync(join(home,"SOUL.md"),"utf8").match(/^Agent-One 역할 ID: ([a-z_]+)/mu)?.[1]; }
  catch { return undefined; }
}

// Install in managed non-PM workspaces. PMs can delegate from their own workspaces.
export function secretaryPolicy(input,home,now=Date.now()) {
  // Antigravity names the same event and tool input differently from Codex and Claude Code.
  const event=input?.hook_event_name ?? input?.hookEventName;
  if(event!=="PreToolUse")return null;
  const tool=String(input.tool_name ?? input.toolCall?.name ?? "");
  const helper=helperPolicy(input,tool,home);
  if(helper!==undefined)return helper;
  if(/(?:^|[._/])(?:spawn_agent|invoke_subagent)$|^(?:Agent|Task|Workflow)$/iu.test(tool))
    return "정식 업무는 운영비서가 assign_role로 등록된 PM에게 배정합니다. 보조 워커는 담당 PM에게 요청하세요.";
  // Codex has no matcher, and an apply_patch body is file content, not a shell command.
  if(/(?:^|[._/])apply_patch$/u.test(tool))return null;
  const command=input.tool_input?.command ?? input.tool_input?.cmd ?? input.toolCall?.args?.CommandLine;
  if(typeof command!=="string")return null;
  if(deniesDirectItemWait(command))return "Agent-One handles Item waiting through advance_item after checking a registered wake event.";
  if(deniesDirectItemQuestion(command))
    return "소유자에게 묻는 질문은 advance_item의 approvalQuestion과 approvalKind로만 올립니다. 배포, Item 닫기, 계속 기다릴지, 진행 방법은 묻지 말고 비서가 정한 뒤 이유를 Item에 남기세요. Item 닫기는 complete_existing_item에 basis와 evidence를 넣어 하세요.";
  // Recognize direct Orca, the published named-worker wrapper and the configured CLI spelling.
  const normalized=command.replace(/\$\{ORCA_CLI_COMMAND:-orca\}|\$ORCA_CLI_COMMAND\b|\$env:ORCA_CLI_COMMAND\b/giu,"orca")
    .replace(/["']/gu,"");
  const checkIn=lateCheckIn(normalized,now);
  if(checkIn)return checkIn;
  for(const segment of normalized.split(/[;&|\r\n]+/u)){
    if(/(?:^|\s)--help(?:\s|$)/u.test(segment))continue;
    const native=segment.match(/(?:^|[\s/\\])orca(?:-dev)?(?:\.exe|\.cmd|\.ps1)?\s+(.*)/iu)?.[1] ?? "";
    const directHelper=/^(?:orchestration\s+worker-start|agent\s+launch)(?:\s|$)/iu.test(native)
      || /^worktree\s+create\b/iu.test(native) && /(?:^|\s)--agent(?:=|\s)/iu.test(native)
      || /^orchestration\s+dispatch\b/iu.test(native) && /(?:^|\s)--inject(?:=|\s|$)/iu.test(native);
    // --workspaces는 읽기 전용 미리보기라 워커를 시작하지 않는다.
    if(/(?:^|[\s/\\])named-worker(?:\.mjs)?(?!\s+--workspaces(?:\s|$))(?:\s|$)/iu.test(segment)
      || directHelper)
      return "정식 업무는 등록된 PM에게 assign_role로 맡기고 원래 배정의 회신을 확인하세요.";
    const item=segment.match(/(?:^|[\s/\\])orca(?:-dev)?(?:\.exe|\.cmd|\.ps1)?\s+bot\s+item\s+(done|set)\b(.*)/iu);
    if(item && (item[1].toLowerCase()==="done" || /(?:^|\s)--status(?:=|\s+)done(?:\s|$)/iu.test(item[2]))) {
      // 허용 목록에 없는 역할(비서, 알 수 없는 값, 읽지 못한 역할)은 모두 정식 완료 경로로 보낸다.
      if(home===undefined || !closerRoles.has(roleOf(home)))
        return "정식 Item은 complete_formal_item으로 모든 프로젝트의 공식 보고를 확인하세요. 고친 것을 배포 묶음에 실을 때는 정식 Item도 complete_existing_item에 release를 넣어 닫습니다. 정식 업무가 아닌 Item은 완료 근거를 basis와 evidence에 넣어 complete_existing_item으로 닫으세요.";
      if(/(?:^|\s)--force(?:=|\s|$)/iu.test(item[2]))
        return "열린 PR·실행 중 워커·활성 대기가 연결된 Item은 --force로 닫지 않습니다. 연결된 일을 마치거나 정리한 뒤 닫고, 정리할 수 없으면 담당 PM이나 비서에게 회신으로 넘기세요.";
    }
  }
  return null;
}

// Each provider reads project hooks from its own file and starts the command in its own way.
const windows=process.platform==="win32";
// Options stay unquoted to match the Stop command that releases through v1.1.14 registered.
const quote=arg=>/^--[a-z-]+$/u.test(arg) ? arg : "'"+arg.replaceAll("'",windows?"''":"'\\''")+"'";
const shellCommand=args=>({command:(windows?"& ":"")+args.map(quote).join(" ")});
function cmdCommand(args) {
  // cmd.exe expands percent signs even inside quotes.
  if(args.some(arg=>/["%\r\n]/u.test(arg)))throw Error("Unsupported character in an Antigravity hook path");
  return {command:args.map(arg=>'"'+arg+'"').join(" ")};
}
const providers={
  codex:{folder:".codex",file:"hooks.json",policy:"agent-one-item-policy.mjs",launch:shellCommand},
  claude:{folder:".claude",file:"settings.json",policy:"agent-one-item-policy.mjs",
    launch:([command,...args])=>({command,args})},
  antigravity:{folder:".agents",file:"hooks.json",policy:"agent-one-role-policy.mjs",section:"agent-one-role-policy",
    matcher:"run_command|invoke_subagent",launch:windows?cmdCommand:shellCommand},
};

// gate를 주면 이 파일 대신 그 훅 파일을 별도 항목으로 등록한다.
function install(workspace,stopArgs,provider,gate) {
  if(!Object.hasOwn(providers,provider))throw Error("Agent-One hooks support codex, claude and antigravity");
  const {folder,file,launch,...own}=providers[provider];
  const policy=gate?.policy ?? own.policy;
  const section=own.section && (gate?.section ?? own.section);
  const matcher=gate ? gate.matchers[provider] : own.matcher;
  if(!isAbsolute(workspace??"")||!lstatSync(workspace).isDirectory())throw Error("Use the real Agent-One secretary workspace path");
  const dir=join(workspace,folder);
  mkdirSync(dir,{recursive:true});
  if(!lstatSync(dir).isDirectory())throw Error("Hook settings must be in a local directory");
  const configPath=join(dir,file);
  const policyPath=join(dir,policy);
  const readLocal=path=>{
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat)return null;
    if(!stat.isFile())throw Error("Hook settings and policy must be ordinary files");
    return readFileSync(path,"utf8");
  };
  const existing=readLocal(configPath);
  const config=existing?JSON.parse(existing.replace(/^\uFEFF/u,"")):{};
  const isObject=value=>value&&typeof value==="object"&&!Array.isArray(value);
  if(!isObject(config))throw Error("Invalid hook settings");
  const hooks=config[section??"hooks"]??={};
  if(!isObject(hooks))throw Error("Invalid hook settings");
  const currentPolicy=readLocal(policyPath);
  const source=gate?.source ?? readFileSync(fileURLToPath(import.meta.url),"utf8");
  if(currentPolicy!==null&&!currentPolicy.startsWith(gate ? source.split("\n",1)[0] : "// Agent-One 비서가 셸에서 직접 Orca 대기 상태를 쓰는 호출을 차단한다."))
    throw Error("A different file is installed at the Agent-One policy path");
  const atomic=(path,bytes)=>{
    const temporary=path+"."+randomUUID();
    writeFileSync(temporary,bytes,{flag:"wx",mode:0o600});
    renameSync(temporary,path);
  };
  const base=[process.execPath,policyPath];
  const text=hook=>JSON.stringify([hook.command,...(hook.args??[])]);
  let changed=false;
  // Antigravity lists Stop handlers directly; the other events use matcher groups.
  function register(event,args,timeout) {
    const groups=hooks[event]??=[];
    if(!Array.isArray(groups))throw Error(`Invalid ${event} hook settings`);
    const flat=section&&event==="Stop";
    const next={type:"command",...launch([...base,...args]),timeout};
    const entries=(flat?groups:groups.flatMap(group=>group.hooks??[])).filter(hook=>text(hook).includes(policy));
    const prefix=text(launch([...base,...args.slice(0,1)])).replace(/"?\]$/u,"");
    if(entries.length>1||entries.some(hook=>hook.type!=="command"||!text(hook).startsWith(prefix)))
      throw Error(`An Agent-One ${event} hook was registered with a different command`);
    if(!entries.length)groups.push(flat?next:{...(matcher&&{matcher}),hooks:[next]});
    else if(text(entries[0])===text(next)) {
      // 새 판이 살필 도구를 바꾸면 이미 등록한 항목의 matcher도 맞춘다.
      const group=!flat&&groups.find(group=>group.hooks?.includes(entries[0]));
      if(!gate||!matcher||group.matcher===matcher||group.hooks.length>1)return;
      group.matcher=matcher;
    }
    else if(event==="Stop")Object.assign(entries[0],launch([...base,...args]));
    else throw Error(`An Agent-One ${event} hook was registered with a different command`);
    changed=true;
  }
  register("PreToolUse",[],gate?.timeout ?? 5);
  if(stopArgs.length) {
    validateStopArgs(stopArgs);
    register("Stop",["--turn-end",...stopArgs],60);
  }
  if(source!==currentPolicy)atomic(policyPath,source);
  if(changed)atomic(configPath,JSON.stringify(config,null,2)+"\n");
  return {state:"installed",provider,configPath,command:shellCommand(base).command};
}

// The manager verifies the selected release and pins that selection for this invocation.
function validateStopArgs(args) {
  const [digest,...paths]=args;
  if (!/^[a-f0-9]{64}$/u.test(digest ?? "") || paths.length!==(windows ? 5 : 3) ||
      !paths.every(isAbsolute)) throw Error("Use the registered digest, manager, installation root and private configuration");
}

// --provider=all prepares every provider, so changing a bot's agent in Orca needs no new setup.
// Settings that conflict for one provider do not stop the others.
export function installAll(workspace,stopArgs,gate) {
  const results=Object.keys(providers).map(provider=>{
    try { return install(workspace,stopArgs,provider,gate); }
    catch (error) { return {state:"conflict",provider,reason:error.message}; }
  });
  return {state:results.every(({state})=>state==="installed") ? "installed" : "conflict",providers:results};
}

if (import.meta.main && process.argv[2]==="--install") {
  const args=process.argv.slice(3);
  const provider=args[0]?.startsWith("--provider=") ? args.shift().slice("--provider=".length) : "codex";
  const result=provider==="all" ? installAll(args[0],args.slice(1)) : install(args[0],args.slice(1),provider);
  console.log(JSON.stringify(result));
  if(result.state!=="installed")process.exitCode=1;
} else if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0,"utf8"));
    if (process.argv[2]==="--turn-end" && (input.hook_event_name ?? input.hookEventName)==="Stop" && process.env.ORCA_AGENT_SESSION_ID) {
      const args=process.argv.slice(3);
      validateStopArgs(args);
      const [digest,manager,root,config,orca,pwsh]=args;
      const command=pwsh ?? process.execPath;
      const argv=pwsh ? ["-NoProfile","-NonInteractive","-File",manager,"-Action","Operate","-Root",root,
        "-ConfigPath",config,"-NodePath",process.execPath,"-OrcaPath",orca,"-Mode","item-turn-end","-ManifestSha256",digest] :
        [manager,"run",root,config,"item-turn-end",digest];
      // Claude Code는 아직 도는 배경 작업과 예약 깨움을 Stop 입력에 적는다. 둘 중 하나라도 있으면 이 대화는 저절로 이어진다.
      const background=[input.background_tasks,input.session_crons].some(list=>Array.isArray(list) && list.length>0);
      const result=spawnSync(command,argv,{windowsHide:true,timeout:55000,stdio:["ignore","ignore","inherit"],
        env:{...process.env,AGENT_ONE_BACKGROUND_WORK:background ? "1" : "0"}});
      if(result.status!==0) process.exitCode=1;
    }
    const reason=secretaryPolicy(input,dirname(import.meta.dirname));
    if (reason) {
      process.stdout.write(JSON.stringify(input.toolCall ? {decision:"deny",reason} :
        {hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:reason}}));
    }
  } catch {
    process.stderr.write("Agent-One could not read the tool policy input.\n");
    process.exitCode=2;
  }
}
