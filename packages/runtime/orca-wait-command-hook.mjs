// Agent-One 비서가 셸에서 직접 Orca 대기 상태를 쓰는 호출을 차단한다.
import {lstatSync,mkdirSync,readFileSync,renameSync,writeFileSync} from "node:fs";
import {isAbsolute,join} from "node:path";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";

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

function install(workspace) {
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
  if(source!==currentPolicy)atomic(policyPath,source);
  if(!managed.length){
    groups.push({hooks:[{type:"command",command,timeout:5}]});
    atomic(configPath,JSON.stringify(config,null,2)+"\n");
  }
  return {state:"installed",configPath,command};
}

if (import.meta.main && process.argv[2]==="--install") {
  console.log(JSON.stringify(install(process.argv[3])));
} else if (import.meta.main) {
  try {
    const input = JSON.parse(readFileSync(0,"utf8"));
    if (input.hook_event_name === "PreToolUse" && deniesDirectItemWait(input.tool_input?.command)) {
      process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",
        permissionDecision:"deny",
        permissionDecisionReason:"Agent-One handles Item waiting through advance_item after checking a registered wake event."}}));
    }
  } catch {
    process.stderr.write("Agent-One could not read the tool policy input.\n");
    process.exitCode=2;
  }
}
