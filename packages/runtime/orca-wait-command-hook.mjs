// Agent-One 비서가 셸에서 직접 Orca 대기 상태를 쓰는 호출을 차단한다.
import {lstatSync,mkdirSync,readFileSync,renameSync,writeFileSync} from "node:fs";
import {isAbsolute,join} from "node:path";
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

// Install in managed non-PM Codex workspaces. PMs can delegate from their own workspaces.
export function secretaryPolicy(input) {
  if(input?.hook_event_name!=="PreToolUse")return null;
  const tool=String(input.tool_name ?? "");
  if(/(?:^|[._/])spawn_agent$/iu.test(tool))
    return "정식 업무는 운영비서가 assign_role로 등록된 PM에게 배정합니다. 보조 워커는 담당 PM에게 요청하세요.";
  const command=input.tool_input?.command ?? input.tool_input?.cmd;
  if(typeof command!=="string")return null;
  if(deniesDirectItemWait(command))return "Agent-One handles Item waiting through advance_item after checking a registered wake event.";
  // Recognize direct Orca, the published named-worker wrapper and the configured CLI spelling.
  const normalized=command.replace(/\$\{ORCA_CLI_COMMAND:-orca\}|\$ORCA_CLI_COMMAND\b|\$env:ORCA_CLI_COMMAND\b/giu,"orca")
    .replace(/["']/gu,"");
  for(const segment of normalized.split(/[;&|\r\n]+/u)){
    if(/(?:^|\s)--help(?:\s|$)/u.test(segment))continue;
    const native=segment.match(/(?:^|[\s/\\])orca(?:-dev)?(?:\.exe|\.cmd|\.ps1)?\s+(.*)/iu)?.[1] ?? "";
    const directHelper=/^(?:orchestration\s+worker-start|agent\s+launch)(?:\s|$)/iu.test(native)
      || /^worktree\s+create\b/iu.test(native) && /(?:^|\s)--agent(?:=|\s)/iu.test(native)
      || /^orchestration\s+dispatch\b/iu.test(native) && /(?:^|\s)--inject(?:=|\s|$)/iu.test(native);
    if(/(?:^|[\s/\\])named-worker(?:\.mjs)?(?:\s|$)/iu.test(segment)
      || directHelper)
      return "정식 업무는 등록된 PM에게 assign_role로 맡기고 원래 배정의 회신을 확인하세요.";
    const item=segment.match(/(?:^|[\s/\\])orca(?:-dev)?(?:\.exe|\.cmd|\.ps1)?\s+bot\s+item\s+(done|set)\b(.*)/iu);
    if(item && (item[1].toLowerCase()==="done" || /(?:^|\s)--status(?:=|\s+)done(?:\s|$)/iu.test(item[2])))
      return "정식 Item은 complete_formal_item으로 모든 프로젝트의 공식 보고를 확인하세요. 운영자가 정확한 기존 Item을 승인한 경우 complete_existing_item을 사용하세요.";
  }
  return null;
}

function install(workspace,stopArgs) {
  if(!isAbsolute(workspace??"")||!lstatSync(workspace).isDirectory())throw Error("Use the real Agent-One secretary workspace path");
  const dir=join(workspace,".codex");
  mkdirSync(dir,{recursive:true});
  if(!lstatSync(dir).isDirectory())throw Error("Codex settings must be a local directory");
  const configPath=join(dir,"hooks.json");
  const policyPath=join(dir,"agent-one-item-policy.mjs");
  const readLocal=path=>{
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat)return null;
    if(!stat.isFile())throw Error("Codex hook settings and policy must be ordinary files");
    return readFileSync(path,"utf8");
  };
  const existing=readLocal(configPath);
  const config=existing?JSON.parse(existing):{hooks:{}};
  if(!config.hooks||Array.isArray(config.hooks)||typeof config.hooks!=="object")throw Error("Invalid Codex hook settings");
  const groups=config.hooks.PreToolUse??=[];
  if(!Array.isArray(groups))throw Error("Invalid Codex PreToolUse settings");
  const marker="agent-one-item-policy.mjs";
  const currentPolicy=readLocal(policyPath);
  const source=readFileSync(fileURLToPath(import.meta.url),"utf8");
  if(currentPolicy!==null&&!currentPolicy.startsWith("// Agent-One 비서가 셸에서 직접 Orca 대기 상태를 쓰는 호출을 차단한다."))
    throw Error("A different file is installed at the Agent-One policy path");
  const quote=arg=>"'"+arg.replaceAll("'",process.platform==="win32"?"''":"'\\''")+"'";
  const command=(process.platform==="win32"?"& ":"")+quote(process.execPath)+" "+quote(policyPath);
  const managed=groups.flatMap(group=>group.hooks??[]).filter(hook=>hook.command?.includes(marker));
  if(managed.length>1||managed.some(hook=>hook.command!==command||hook.type!=="command"))
    throw Error("An Agent-One hook was registered with a different command");
  const atomic=(path,bytes)=>{
    const temporary=path+"."+randomUUID();
    writeFileSync(temporary,bytes,{flag:"wx",mode:0o600});
    renameSync(temporary,path);
  };
  let changed=false;
  if(!managed.length){
    groups.push({hooks:[{type:"command",command,timeout:5}]});
    changed=true;
  }
  if(stopArgs.length) {
    validateStopArgs(stopArgs);
    const stop=config.hooks.Stop??=[];
    if(!Array.isArray(stop)) throw Error("Invalid Codex Stop settings");
    const stopCommand=command+" --turn-end "+stopArgs.map(quote).join(" ");
    const entries=stop.flatMap(group=>group.hooks??[]).filter(hook=>hook.command?.includes(marker));
    if(entries.length>1 || entries.some(hook=>hook.type!=="command" || !hook.command.startsWith(command+" --turn-end ")))
      throw Error("An Agent-One Stop hook was registered with a different command");
    if(!entries.length) {
      stop.push({hooks:[{type:"command",command:stopCommand,timeout:60}]});
      changed=true;
    } else if(entries[0].command!==stopCommand) {
      entries[0].command=stopCommand;
      changed=true;
    }
  }
  if(source!==currentPolicy)atomic(policyPath,source);
  if(changed)atomic(configPath,JSON.stringify(config,null,2)+"\n");
  return {state:"installed",configPath,command};
}

// The manager verifies the selected release and pins that selection for this invocation.
function validateStopArgs(args) {
  const windows=process.platform==="win32";
  const [digest,...paths]=args;
  if (!/^[a-f0-9]{64}$/u.test(digest ?? "") || paths.length!==(windows ? 5 : 3) ||
      !paths.every(isAbsolute)) throw Error("Use the registered digest, manager, installation root and private configuration");
}

if (import.meta.main && process.argv[2]==="--install") {
  console.log(JSON.stringify(install(process.argv[3],process.argv.slice(4))));
} else if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0,"utf8"));
    if (process.argv[2]==="--turn-end" && input.hook_event_name==="Stop" && process.env.ORCA_AGENT_SESSION_ID) {
      const args=process.argv.slice(3);
      validateStopArgs(args);
      const [digest,manager,root,config,orca,pwsh]=args;
      const command=pwsh ?? process.execPath;
      const argv=pwsh ? ["-NoProfile","-NonInteractive","-File",manager,"-Action","Operate","-Root",root,
        "-ConfigPath",config,"-NodePath",process.execPath,"-OrcaPath",orca,"-Mode","item-turn-end","-ManifestSha256",digest] :
        [manager,"run",root,config,"item-turn-end",digest];
      const result=spawnSync(command,argv,{windowsHide:true,timeout:55000,stdio:["ignore","ignore","inherit"]});
      if(result.status!==0) process.exitCode=1;
    }
    const reason=secretaryPolicy(input);
    if (reason) {
      process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",
        permissionDecision:"deny",
        permissionDecisionReason:reason}}));
    }
  } catch {
    process.stderr.write("Agent-One could not read the tool policy input.\n");
    process.exitCode=2;
  }
}
