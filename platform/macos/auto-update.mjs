// Mac에서 10분마다 서명된 새 정식판(Mac 전용판과 예전 공동판)을 확인하고, 일하는 Agent-One 봇을 체크포인트에서 멈추게 한 뒤 설치판을 업그레이드한다. GitHub 자동 처리도 1분마다 돌린다.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync,mkdirSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,statSync,writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {dirname,isAbsolute,join} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {drain as drainWork,finish as finishDrain} from "../../packages/runtime/update-drain.mjs";
import {execute,findClaude,keepLatest} from "../../packages/runtime/claude-models.mjs";
import {resumeStalled} from "../../packages/runtime/limit-resume.mjs";

const REPO="YoonWoo87/Agent-One";
// Mac 정식판(Mac 전용판과 예전 공동판)의 체크섬 서명 키. release/allowed_signers의 agent-one-release와 같아야 한다.
export const SIGNER="agent-one-release";
export const TRUSTED_KEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHn7G4LeyRqhrfYVcSNIsShzpXHfVLkVTxHyILVQ7vXb";
// Mac 전용판과 예전 공동판. Windows 전용판은 받지 않는다.
const TAG=/^agent-one-(?:macos-arm64-)?v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const HEX=/^[a-f0-9]{64}$/u;
// 앞선 실행이 비정상 종료해 남은 잠금은 이 시간이 지나면 풀어 준다.
const STALE_LOCK=3*3600_000;

const version=tag=>TAG.exec(tag)?.slice(1).map(Number);
const compare=(a,b)=>a[0]-b[0] || a[1]-b[1] || a[2]-b[2];
const readJson=path=>existsSync(path) ? JSON.parse(readFileSync(path,"utf8")) : null;
function writeJson(path,data) {
  writeFileSync(path+".tmp",JSON.stringify(data,null,2)+"\n",{mode:0o600});
  renameSync(path+".tmp",path);
}

// 공개된 정식판 중 가장 높은 Mac 정식판을 고른다. 같은 번호가 둘이면 어느 것도 믿지 않는다.
export function latestTag(tags) {
  const rows=tags.filter(tag=>TAG.test(tag)).map(tag=>({tag,version:version(tag)})).sort((a,b)=>compare(b.version,a.version));
  if (!rows.length) throw new Error("No stable Mac release found");
  if (rows[1] && !compare(rows[0].version,rows[1].version)) throw new Error("Ambiguous release version");
  return rows[0].tag;
}

// 일하는 봇이 하나라도 있거나 확인할 수 없으면 조용하지 않은 것으로 본다.
// Orca가 꺼져 있으면 Windows처럼 뷰어가 아닌 Agent-One 실행이 남아 있는지만 본다.
function quiet(run,orca,installRoot) {
  try {
    const reply=JSON.parse(run(orca,["agent","list","--state","working","--environment","local","--json"]));
    return reply.ok===true && Array.isArray(reply.result?.agents) && reply.result.agents.length===0;
  } catch {}
  const lines=(args)=>{ try { return run("/usr/bin/pgrep",args).split("\n").filter(Boolean); } catch (error) { if (error.status===1) return []; throw error; } };
  try {
    if (lines(["-x","Orca"]).length) return false;
    return !lines(["-fl",join(installRoot,"releases")]).some(line=>/operate\.mjs/u.test(line) && !/\sviewer(?:\s|$)/u.test(line));
  } catch { return false; }
}

// 지금 설치된 커밋의 Mac 정식판 태그를 찾는다. 자동 업데이트를 켤 때 시작점으로 기록한다.
export function baseline({installRoot,gh,run}) {
  const selected=readFileSync(join(installRoot,"selected"),"utf8").trim();
  if (!HEX.test(selected)) throw new Error("Invalid installed release selection");
  const commit=JSON.parse(readFileSync(join(installRoot,"releases",selected,"manifest.json"),"utf8")).commit;
  const tags=run(gh,["api","--paginate",`repos/${REPO}/releases?per_page=100`,"--jq",
    ".[] | select(.draft == false and .prerelease == false) | .tag_name"]).split(/\r?\n/u).filter(tag=>TAG.test(tag))
    .sort((a,b)=>compare(version(b),version(a))).slice(0,20);
  const tag=tags.find(tag=>run(gh,["api",`repos/${REPO}/commits/${tag}`,"--jq",".sha"]).trim()===commit) ?? null;
  return {tag,commit};
}

// Windows 업데이트와 같은 방식으로 역할 봇을 찾는다. SOUL.md에 역할 ID가 적힌 봇이다.
export function roleBot(botsRoot,role) {
  if (!existsSync(botsRoot)) return null;
  for (const name of readdirSync(botsRoot)) {
    const soul=join(botsRoot,name,"SOUL.md"), bot=join(botsRoot,name,"bot.json");
    if (existsSync(soul) && existsSync(bot) && new RegExp(`^Agent-One 역할 ID: ${role}\\s*$`,"mu").test(readFileSync(soul,"utf8")))
      return JSON.parse(readFileSync(bot,"utf8")).id;
  }
  return null;
}
export const secretaryBot=botsRoot=>roleBot(botsRoot,"secretary");

// GitHub 알림은 Sonnet 개발 PM의 전용 대화가 받고, 그 대화가 없으면 비서 Home Chat이 열어 준다. PM이 없으면 예전처럼 비서가 받는다.
export function alertBots(botsRoot) {
  const pm=roleBot(botsRoot,"software_pm"), secretary=secretaryBot(botsRoot);
  return [pm||secretary,...(pm && secretary ? [secretary] : [])].filter(Boolean).join(",")||null;
}

// run(file,args,options)은 명령의 표준 출력을 돌려준다. 시험에서는 가짜를 넣는다.
// drainOptions는 시험에서 기다림을 줄이는 데 쓴다(settle, poll, sleep, clock).
export async function checkOnce({settings,stateDir,run,now=Date.now(),trustedKey=TRUSTED_KEY,arch=process.arch,botsRoot=join(homedir(),".orca","bots"),drainOptions={}}) {
  const lock=join(stateDir,"update.lock");
  try { mkdirSync(lock); }
  catch (error) {
    if (error.code!=="EEXIST" || now-statSync(lock).mtimeMs<STALE_LOCK) return {status:"busy"};
    rmSync(lock,{recursive:true,force:true});
    try { mkdirSync(lock); } catch { return {status:"busy"}; }
  }
  let expanded, drained=false, cleared=false, attempted=false;
  const privateDir=dirname(settings.config);
  try {
    const root=settings.installRoot;
    const selected=readFileSync(join(root,"selected"),"utf8").trim();
    if (!HEX.test(selected)) throw new Error("Invalid installed release selection");
    const current=JSON.parse(readFileSync(join(root,"releases",selected,"manifest.json"),"utf8")).commit;
    const appliedPath=join(stateDir,"last-applied.json"), devAppliedPath=join(stateDir,"dev-applied.json"), attemptPath=join(stateDir,"last-attempt.json");
    // settings.json의 "channel": "dev"이면 정식판 대신 dev 브랜치의 CI 빌드를 설치한다.
    const dev=settings.channel==="dev" ? resolveDev({settings,stateDir,run,current,now,arch,attemptPath}) : null;
    if (dev?.status) return dev;
    let tag=dev?.tag, commit=dev?.commit, archive=dev?.archive;
    if (!dev) {
      const tags=run(settings.gh,["api","--paginate",`repos/${REPO}/releases?per_page=100`,"--jq",
        ".[] | select(.draft == false and .prerelease == false) | .tag_name"]).split(/\r?\n/u).filter(Boolean);
      tag=latestTag(tags);
      const metadata=JSON.parse(run(settings.gh,["release","view",tag,"--repo",REPO,"--json","targetCommitish,isDraft,isPrerelease,assets"]));
      commit=metadata.targetCommitish;
      if (metadata.isDraft || metadata.isPrerelease || !/^[a-f0-9]{40}$/u.test(commit)) throw new Error("Release is not bound to an exact stable commit");
      if (run(settings.gh,["api",`repos/${REPO}/commits/${tag}`,"--jq",".sha"]).trim()!==commit) throw new Error("Release tag differs from its published target");
      // 이 개인 설정에 마지막으로 적용한 정식판. 켤 때(setup) 기록하며, 정식판이 아닌 설치는 자동으로 바꾸지 않는다.
      const last=readJson(appliedPath);
      if (!last) return {status:"held_without_baseline",tag};
      if (!last.tag) return {status:"held_untagged_install",tag,current};
      if (compare(version(tag),version(last.tag))<0 || (tag===last.tag && commit!==last.commit))
        throw new Error("Stable release regressed or its published target changed");
      // 같은 설치 폴더를 쓰는 다른 프로젝트가 먼저 바꿨으면 이 설정에도 같은 판본의 --upgrade를 실행한다.
      if (commit===current && last.tag===tag)
        return {status:"current",tag,commit,briefing:await briefAgain({settings,root,selected,tag,run,botsRoot}),
          items:await checkItemsAgain({settings,root,selected,tag,run,botsRoot})};
      // dev 채널에서 정식판으로 돌아온 경우는 되돌린 것이 아니므로 같은 정식판을 다시 설치한다.
      if (last.tag===tag && readJson(devAppliedPath)?.commit!==current) return {status:"held_after_local_rollback",tag,current};
      if (readJson(attemptPath)?.tag===tag) return {status:"held_after_activation_attempt",tag,current};

      const short=commit.slice(0,7), archiveName=`Agent-One-macos-${arch}-${short}.tar.gz`, sums=`SHA256SUMS-${short}.txt`, signature=sums+".sig";
      const files=[archiveName,sums,signature];
      if (!files.every(name=>metadata.assets.filter(asset=>asset.name===name).length===1)) return {status:"no_mac_package",tag};
      const cache=join(stateDir,"releases",`${tag}-${short}`);
      if (!existsSync(cache)) {
        const stage=join(stateDir,"releases",`.download-${now}`);
        mkdirSync(stage,{recursive:true,mode:0o700});
        try { run(settings.gh,["release","download",tag,"--repo",REPO,"--dir",stage,...files.flatMap(name=>["--pattern",name])]); }
        catch (error) { rmSync(stage,{recursive:true,force:true}); throw error; }
        renameSync(stage,cache);
      }
      const allowed=join(cache,"allowed-signers");
      writeFileSync(allowed,`${SIGNER} namespaces="${SIGNER}" ${trustedKey}\n`);
      try {
        run(settings.sshKeygen,["-Y","verify","-f",allowed,"-I",SIGNER,"-n",SIGNER,"-s",join(cache,signature)],{input:readFileSync(join(cache,sums))});
      } catch { throw new Error("Release checksum signature rejected"); }
      archive=join(cache,archiveName);
      const listed=[...readFileSync(join(cache,sums),"utf8").matchAll(/^([a-f0-9]{64})[ \t]+\*?(\S+)\r?$/gmu)].filter(row=>row[2]===archiveName);
      if (listed.length!==1 || createHash("sha256").update(readFileSync(archive)).digest("hex")!==listed[0][1]) throw new Error("Mac asset checksum rejected");
    }
    // 새 판본은 결함 수정이므로 진행 중인 일보다 먼저 설치한다. 일하는 Agent-One 대화에 체크포인트 뒤 멈춤을 요청하고 잠시 기다린다.
    // dev 빌드는 자주 바뀌므로 조용할 때 설치하고, DEV_DRAIN_AFTER 넘게 설치하지 못했을 때만 멈춤을 요청한다.
    if (!quiet(run,settings.orca,root)) {
      if (dev && !dev.overdue) return {status:"dev_waiting_for_quiet_window",tag,commit,current,pendingSince:dev.pendingSince};
      const result=await drainWork({dir:privateDir,tag,commit,orca:settings.orca,run,botsRoot,dbPath:join(privateDir,"runtime.sqlite"),...drainOptions});
      if (result.state!=="ready") return {status:["draining","held_for_nas"].includes(result.state) ? "verified_draining_running_work" : "verified_waiting_for_quiet_window",
        tag,current,drain:result};
      drained=true;
    }
    cleared=true;

    expanded=join(dirname(archive),`.install-${now}`);
    mkdirSync(expanded,{mode:0o700});
    run(settings.tar,["-xzf",archive,"-C",expanded]);
    const distribution=join(expanded,"Agent-One");
    const digest=readFileSync(join(distribution,"manifest.sha256"),"utf8").trim().split(/\s+/u)[0];
    if (!HEX.test(digest)) throw new Error("Malformed Mac manifest checksum");
    const manifestBytes=readFileSync(join(distribution,"package","manifest.json"));
    if (createHash("sha256").update(manifestBytes).digest("hex")!==digest || JSON.parse(manifestBytes).commit!==commit)
      throw new Error("Mac package manifest is not bound to the signed release");
    if (readFileSync(join(root,"selected"),"utf8").trim()!==selected || (!drained && !quiet(run,settings.orca,root)))
      return {status:"verified_waiting_for_quiet_window",tag,current};
    attempted=true;
    writeJson(attemptPath,{tag,commit,previous:current,at:new Date(now).toISOString()});
    const output=run(settings.node,[join(distribution,"release","prepare-macos-operations.mjs"),join(distribution,"package"),digest,
      root,settings.config,settings.launchers,"--upgrade"]);
    const prepared=JSON.parse(output.trim().split("\n").at(-1));
    if (prepared.selected!==digest) throw new Error("The upgrade did not select the signed release");
    if (dev) { writeJson(devAppliedPath,{tag,commit}); rmSync(join(stateDir,"dev-pending.json"),{force:true}); }
    else { writeJson(appliedPath,{tag,commit}); rmSync(devAppliedPath,{force:true}); }
    rmSync(attemptPath,{force:true});
    // 앞선 확인에서 멈추게 한 대화도 여기서 이어서 하라고 알린다. 멈춘 대화가 없으면 아무것도 보내지 않는다.
    const resumed=finishDrain({dir:privateDir,orca:settings.orca,run,outcome:"installed"});
    return {status:"installed",tag,commit,previous:current,briefing:prepared.briefing,...(resumed.state==="finished" ? {resumed} : {})};
  } catch (error) {
    // 멈췄던 대화는 설치가 실패해도 이전 판본으로 이어서 진행한다.
    if (attempted) finishDrain({dir:privateDir,orca:settings.orca,run,outcome:"failed"});
    throw error;
  } finally {
    // 설치해도 되는 때(비우기 완료 또는 조용함)가 된 뒤 설치를 시도하기 전에 끝난 경우(압축 해제·매니페스트 불일치·포인터 변경)에도
    // 앞선 확인에서 멈춘 대화를 푼다. 설치가 끝나 이미 풀었거나 멈춘 대화가 없으면 아무것도 보내지 않는다.
    if (cleared) finishDrain({dir:privateDir,orca:settings.orca,run,outcome:"failed"});
    if (expanded) rmSync(expanded,{recursive:true,force:true});
    rmSync(lock,{recursive:true,force:true});
  }
}

// dev 채널: Mac 빌드가 통과한 가장 최근 dev 푸시의 CI 산출물을 고르고, 빌드 기록의 커밋과 해시를 대조한다. 서명은 없다.
// 설치할 것이 없으면 status를 돌려준다. 새 빌드가 처음 보인 때(dev-pending.json)부터 DEV_DRAIN_AFTER가 지났으면 overdue다.
export const DEV_DRAIN_AFTER=2*3600_000;
export function resolveDev({settings,stateDir,run,current,now,arch,attemptPath}) {
  const runs=JSON.parse(run(settings.gh,["run","list","--repo",REPO,"--workflow","release-assets.yml","--branch","dev","--event","push","--json","databaseId,headSha,status","--limit","20"]));
  const build=runs.filter(r=>r.status==="completed" && /^[a-f0-9]{40}$/u.test(r.headSha)).find(r=>{
    try { return run(settings.gh,["api",`repos/${REPO}/actions/runs/${r.databaseId}/jobs?per_page=100`,"--jq",'.jobs[] | select(.name == "macos") | .conclusion']).trim()==="success"; }
    catch { return false; }
  });
  if (!build) return {status:"dev_build_unavailable",current};
  const commit=build.headSha, short=commit.slice(0,7), tag=`dev-${short}`;
  // dev 브랜치 이력에 있는 커밋만 받는다.
  if (!["identical","ahead"].includes(run(settings.gh,["api",`repos/${REPO}/compare/${commit}...dev`,"--jq",".status"]).trim()))
    throw new Error("Dev build is not on the dev branch");
  const pendingPath=join(stateDir,"dev-pending.json");
  if (commit===current) { rmSync(pendingPath,{force:true}); return {status:"dev_current",tag,commit}; }
  if (readJson(attemptPath)?.tag===tag) return {status:"held_after_activation_attempt",tag,current};
  const cache=join(stateDir,"releases",tag);
  if (!existsSync(cache)) {
    const stage=join(stateDir,"releases",`.download-${now}`);
    mkdirSync(stage,{recursive:true,mode:0o700});
    try { run(settings.gh,["run","download",String(build.databaseId),"--repo",REPO,"--name",`agent-one-macos-${commit}`,"--dir",stage]); }
    catch (error) { rmSync(stage,{recursive:true,force:true}); throw error; }
    renameSync(stage,cache);
  }
  const archive=join(cache,`Agent-One-macos-${arch}-${short}.tar.gz`);
  const core=readJson(join(cache,"macos-core.json"));
  if (core?.commit!==commit || !existsSync(archive) || core.sha256!==createHash("sha256").update(readFileSync(archive)).digest("hex"))
    throw new Error("Dev package differs from its build record");
  const pending=readJson(pendingPath) ?? {since:now};
  if (!existsSync(pendingPath)) writeJson(pendingPath,pending);
  return {tag,commit,archive,pendingSince:pending.since,overdue:now-pending.since>=DEV_DRAIN_AFTER};
}

// 업그레이드 때 브리핑이 실패했거나 비서가 소식 대화를 아직 열지 않았으면 다음 확인 때 다시 맡긴다.
async function briefAgain({settings,root,selected,tag,run,botsRoot}) {
  const module=join(root,"releases",selected,"packages/runtime/update-briefing.mjs");
  const statePath=join(dirname(settings.config),"briefing.json");
  if (!existsSync(module) || readJson(statePath)?.briefed===tag) return undefined;
  const botId=secretaryBot(botsRoot);
  if (!botId) return {state:"skipped",reason:"secretary bot is not found"};
  try {
    const {deliverBriefing}=await import(pathToFileURL(module));
    return deliverBriefing({statePath,toTag:tag,botId,orca:settings.orca,gh:settings.gh,run,platform:"mac"});
  } catch (error) { return {state:"unconfirmed",reason:error.message}; }
}

// 열린 Item을 규칙으로 점검해 멈춘 Item만 담당 대화에 알린다. 점검기 스스로 1시간에 한 번만 돈다.
async function checkItemsAgain({settings,root,selected,tag,run,botsRoot}) {
  const module=join(root,"releases",selected,"packages/runtime/item-health.mjs");
  if (!existsSync(module)) return undefined;
  const botId=secretaryBot(botsRoot);
  if (!botId) return {state:"skipped",reason:"secretary bot is not found"};
  try {
    const {checkItems}=await import(pathToFileURL(module));
    return checkItems({statePath:join(dirname(settings.config),"item-health.json"),tag,botId,orca:settings.orca,gh:settings.gh,run});
  } catch (error) { return {state:"unconfirmed",reason:error.message}; }
}

const plistEscape=value=>value.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const shellQuote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";

// 자동 업데이트를 켠다. 개인 설정 폴더 안 updater 폴더에 설정과 실행 파일을 두고, 로그인 항목으로 10분마다 실행한다.
export function setup({installRoot,config,launchers,gh,orca,node=process.execPath,home=homedir(),uid=process.getuid?.(),run}) {
  for (const path of [installRoot,config,launchers,gh,orca,node]) if (!path || !isAbsolute(path)) throw new Error("Use absolute paths: "+path);
  const stateDir=join(dirname(config),"updater");
  mkdirSync(stateDir,{recursive:true,mode:0o700});
  // 이미 적용한 기록이 있으면 그대로 둔다. 처음 켤 때만 지금 설치를 시작점으로 적는다.
  const appliedPath=join(stateDir,"last-applied.json");
  if (!readJson(appliedPath)?.tag) writeJson(appliedPath,baseline({installRoot,gh,run}));
  const start=readJson(appliedPath);
  const settingsPath=join(stateDir,"settings.json");
  // 손으로 넣은 설정(macReleaseKey, autopilot, agentOneRepo)은 다시 켜도 남긴다.
  writeJson(settingsPath,{...readJson(settingsPath),installRoot,config,launchers,gh,orca,node,sshKeygen:"/usr/bin/ssh-keygen",tar:"/usr/bin/tar"});
  // 실행할 때마다 지금 고른 판본의 이 파일을 쓴다. 그래서 업데이트 도구도 서명된 새 판본과 함께 바뀐다.
  const runner=join(stateDir,"run");
  writeFileSync(runner,`#!/bin/sh\nroot=${shellQuote(installRoot)}\nselected=$(cat "$root/selected") || exit 1\n`
    +`exec ${shellQuote(node)} "$root/releases/$selected/platform/macos/auto-update.mjs" run ${shellQuote(settingsPath)}\n`,{mode:0o700});
  const label="com.agent-one.updater."+createHash("sha256").update(config).digest("hex").slice(0,8);
  const plist=join(home,"Library","LaunchAgents",label+".plist");
  mkdirSync(dirname(plist),{recursive:true});
  writeFileSync(plist,`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${plistEscape(runner)}</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${plistEscape([...new Set([dirname(gh),dirname(node),dirname(orca),"/usr/bin","/bin","/usr/sbin","/sbin"])].join(":"))}</string></dict>
<key>StartInterval</key><integer>600</integer><key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${plistEscape(join(stateDir,"update.log"))}</string>
<key>StandardErrorPath</key><string>${plistEscape(join(stateDir,"update.log"))}</string>
</dict></plist>\n`,{mode:0o600});
  try { run("/bin/launchctl",["bootout",`gui/${uid}`,plist]); } catch {}
  run("/bin/launchctl",["bootstrap",`gui/${uid}`,plist]);
  return {state:"enabled",label,plist,settings:settingsPath,baseline:start};
}

const autopilotLabel=config=>"com.agent-one.autopilot."+createHash("sha256").update(config).digest("hex").slice(0,8);

// GitHub 자동 처리가 깨어나는 주기(초). 1분 주기는 실행의 95% 이상이 할 일 없이 끝났다.
// 감시기는 할 일이 없으면 20분마다만 GitHub를 읽고, 출시 중이거나 일이 이어지는 동안은 깨어날 때마다 읽는다.
export const AUTOPILOT_INTERVAL=300;
const intervalKey=seconds=>`<key>StartInterval</key><integer>${seconds}</integer>`;

// GitHub 자동 처리를 5분마다 깨우는 로그인 항목을 한 번 만든다. 업데이트 확인 때마다 불러도 이미 있으면 그대로 둔다.
// 예전 주기의 항목은 감시기가 돌고 있지 않을 때만 새 주기로 다시 올린다. 게시 도중에 내리면 게시가 끊기기 때문이다.
// launchd는 앞선 실행이 끝나기 전에 같은 항목을 다시 시작하지 않으므로 게시가 길어도 겹치지 않는다.
export function ensureAutopilot({settingsPath,settings,home=homedir(),uid=process.getuid?.(),run}) {
  if (settings.autopilot==="off") return {state:"off"};
  const label=autopilotLabel(settings.config);
  const plist=join(home,"Library","LaunchAgents",label+".plist");
  if (existsSync(plist)) {
    const current=readFileSync(plist,"utf8");
    if (current.includes(intervalKey(AUTOPILOT_INTERVAL)) || !current.includes("<key>StartInterval</key>")) return {state:"present",label};
    let status="";
    try { status=run("/bin/launchctl",["print",`gui/${uid}/${label}`]) ?? ""; } catch {}
    if (/^\s*state = running\s*$/mu.test(status)) return {state:"interval_pending",label};
    try { run("/bin/launchctl",["bootout",`gui/${uid}`,plist]); } catch {}
    writeFileSync(plist,current.replace(/<key>StartInterval<\/key><integer>\d+<\/integer>/u,intervalKey(AUTOPILOT_INTERVAL)),{mode:0o600});
    // 다시 올리지 못하면 예전 내용으로 되돌려 다음 확인에서 다시 시도하게 한다.
    try { run("/bin/launchctl",["bootstrap",`gui/${uid}`,plist]); }
    catch (error) { writeFileSync(plist,current,{mode:0o600}); throw error; }
    return {state:"interval_updated",label,plist};
  }
  const runner=join(dirname(settingsPath),"autopilot");
  writeFileSync(runner,`#!/bin/sh\nroot=${shellQuote(settings.installRoot)}\nselected=$(cat "$root/selected") || exit 1\n`
    +`exec ${shellQuote(settings.node)} "$root/releases/$selected/platform/macos/auto-update.mjs" autopilot ${shellQuote(settingsPath)}\n`,{mode:0o700});
  mkdirSync(dirname(plist),{recursive:true});
  writeFileSync(plist,`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${plistEscape(runner)}</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${plistEscape([...new Set([dirname(settings.gh),dirname(settings.node),dirname(settings.orca),"/usr/bin","/bin","/usr/sbin","/sbin"])].join(":"))}</string></dict>
${intervalKey(AUTOPILOT_INTERVAL)}<key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${plistEscape(join(dirname(settingsPath),"autopilot.log"))}</string>
<key>StandardErrorPath</key><string>${plistEscape(join(dirname(settingsPath),"autopilot.log"))}</string>
</dict></plist>\n`,{mode:0o600});
  try { run("/bin/launchctl",["bootstrap",`gui/${uid}`,plist]); }
  catch (error) { rmSync(plist,{force:true}); throw error; }
  return {state:"enabled",label,plist};
}

// 지금 고른 판본의 감시기를 mac으로 한 번 돌린다. 알림 봇을 찾지 못하면 알림 없이 병합과 출시만 한다.
export function autopilotArgs({settingsPath,settings,botsRoot=join(homedir(),".orca","bots")}) {
  const selected=readFileSync(join(settings.installRoot,"selected"),"utf8").trim();
  if (!HEX.test(selected)) throw new Error("Invalid installed release selection");
  const script=join(settings.installRoot,"releases",selected,"packages/runtime/github-autopilot.mjs");
  return [script,join(dirname(settingsPath),"autopilot.json"),"mac",settings.gh,settings.orca,alertBots(botsRoot)||"-",settings.git||"/usr/bin/git",
    ...(settings.agentOneRepo ? [settings.agentOneRepo] : [])];
}

export function remove({config,home=homedir(),uid=process.getuid?.(),run}) {
  const label="com.agent-one.updater."+createHash("sha256").update(config).digest("hex").slice(0,8);
  const plist=join(home,"Library","LaunchAgents",label+".plist");
  try { run("/bin/launchctl",["bootout",`gui/${uid}`,plist]); } catch {}
  rmSync(plist,{force:true});
  const pilot=join(home,"Library","LaunchAgents",autopilotLabel(config)+".plist");
  try { run("/bin/launchctl",["bootout",`gui/${uid}`,pilot]); } catch {}
  rmSync(pilot,{force:true});
  return {state:"disabled",label};
}

if (process.argv[1] && realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))) {
  const run=(file,args,options={})=>execFileSync(file,args,{encoding:"utf8",timeout:600_000,stdio:[options.input ? "pipe" : "ignore","pipe","pipe"],...options});
  const [action,...rest]=process.argv.slice(2);
  if (action==="run" && rest.length===1) {
    const settings=JSON.parse(readFileSync(rest[0],"utf8")), stateDir=dirname(rest[0]);
    let result;
    try { result=await checkOnce({settings,stateDir,run}); }
    catch (error) { result={status:"failed",error:error.message}; process.exitCode=1; }
    try { result.autopilot=ensureAutopilot({settingsPath:rest[0],settings,run}).state; }
    catch (error) { result.autopilot=`failed: ${error.message}`; }
    // 이 Mac에서만 끄려면 settings.json에 "claudeUpdate": "off"를 넣는다.
    if (settings.claudeUpdate!=="off") {
      try { result.claude=await keepLatest({statePath:join(stateDir,"claude-models.json"),orca:settings.orca,claude:findClaude({run:execute}),run:execute,botsRoot:join(homedir(),".orca","bots")}); }
      catch (error) { result.claude={state:"failed",reason:error.message}; }
    }
    try { result.limitResume=resumeStalled({statePath:join(stateDir,"limit-resume.json"),orca:settings.orca,claude:findClaude({run:execute}),run:execute,botsRoot:join(homedir(),".orca","bots")}); }
    catch (error) { result.limitResume={state:"failed",reason:error.message}; }
    writeJson(join(stateDir,"result.json"),{at:new Date().toISOString(),...result});
    console.log(JSON.stringify(result));
  } else if (action==="autopilot" && rest.length===1) {
    const settings=JSON.parse(readFileSync(rest[0],"utf8"));
    if (settings.autopilot!=="off")
      execFileSync(settings.node,autopilotArgs({settingsPath:rest[0],settings}),{stdio:["ignore","inherit","inherit"],timeout:60*60_000});
  } else if (action==="setup" && rest.length===3) {
    const [installRoot,config,launchers]=rest, settings=JSON.parse(readFileSync(config,"utf8"));
    const gh=settings.githubExecutable || execFileSync("/bin/sh",["-lc","command -v gh"],{encoding:"utf8"}).trim();
    console.log(JSON.stringify(setup({installRoot,config,launchers,gh,orca:settings.orcaExecutable,run})));
  } else if (action==="remove" && rest.length===1) {
    console.log(JSON.stringify(remove({config:rest[0],run})));
  } else {
    console.error("Usage: auto-update.mjs setup <install-root> <private-config> <launcher-directory> | remove <private-config> | run <settings> | autopilot <settings>");
    process.exitCode=2;
  }
}
