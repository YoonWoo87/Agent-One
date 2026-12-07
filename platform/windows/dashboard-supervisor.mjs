// Windows 대시보드의 실행, 서명된 정식판 갱신 및 이전 판본 복귀를 관리한다.
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const repository="YoonWoo87/Agent-One";
const fingerprint="SHA256:17idP6QqGBBx9+ZN+cG0EWgNvHyE2CZbSOJgpWGQHGM";
const versionFile="packages/viewer/workspace/version.json";
const semver=/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const sha=/^[a-f0-9]{40}$/;
const read=path=>JSON.parse(readFileSync(path,"utf8").replace(/^\uFEFF/u,""));
const hash=path=>createHash("sha256").update(readFileSync(path)).digest("hex");
const assetFor=tag=>`agent-one-${tag}-windows-x64.zip`;
const assetNames=tag=>[assetFor(tag),"SHA256SUMS","SHA256SUMS.sig"];
const versionTuple=version=>version.split(".").reduce((value,part)=>value*1_000_000n+BigInt(part),0n);

export function selectUpdate(releases,current,failed) {
  return releases.filter(({tag_name:tag,draft,prerelease,assets})=>
    tag?.startsWith("dashboard-v") && semver.test(tag.slice(11)) && !draft && !prerelease && tag!==failed &&
    versionTuple(tag.slice(11))>versionTuple(current) &&
    assetNames(tag).every(name=>assets?.some(asset=>asset.name===name && asset.state==="uploaded")))
    .sort((a,b)=>versionTuple(a.tag_name.slice(11))>versionTuple(b.tag_name.slice(11)) ? -1 : 1)[0];
}

function run(command,args,input) {
  const result=spawnSync(command,args,{input,windowsHide:true,timeout:90_000,maxBuffer:4*1024*1024});
  if (result.status!==0) throw Error(`${command.split(/[\\/]/u).at(-1)} failed (${result.error?.code ?? result.status})`);
  return result.stdout.toString("utf8");
}

export function verifyPackage(archive,sums,signature,key,sshKeygen,expectedFingerprint=fingerprint) {
  const record=/^ssh-ed25519[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t]+[^\r\n]*)?\r?\n?$/u.exec(readFileSync(key,"utf8"));
  if (!record) throw Error("Dashboard release key must be a single Ed25519 public key");
  const publicKey="ssh-ed25519 "+record[1];
  const keyInfo=run(sshKeygen,["-lf","-"],publicKey+"\n");
  if (keyInfo.trim().split(/\s+/u)[1]!==expectedFingerprint) throw Error("Dashboard release key differs");
  const signer=join(dirname(archive),"allowed-signers");
  writeFileSync(signer,"agent-one-release "+publicKey+"\n",{flag:"wx"});
  const bytes=readFileSync(sums);
  run(sshKeygen,["-Y","verify","-f",signer,"-I","agent-one-release","-n","agent-one-release","-s",signature],bytes);
  const name=archive.split(/[\\/]/u).at(-1);
  const matches=bytes.toString("utf8").split(/\r?\n/u).map(line=>line.match(/^([a-f0-9]{64})\s+\*?([^\s]+)$/u))
    .filter(match=>match?.[2]===name);
  if (matches.length!==1 || matches[0][1]!==hash(archive)) throw Error("Dashboard ZIP hash differs");
}

function github(settings,args) { return run(settings.github,args); }

async function stageUpdate(settings,base,tag) {
  const stage=await mkdtemp(join(base,"download-"));
  try {
    github(settings,["release","download",tag,"--repo",repository,"--dir",stage,
      ...assetNames(tag).flatMap(name=>["--pattern",name])]);
    const archive=join(stage,assetFor(tag));
    verifyPackage(archive,join(stage,"SHA256SUMS"),join(stage,"SHA256SUMS.sig"),settings.releaseKey,settings.sshKeygen);
    const ref=JSON.parse(github(settings,["api",`repos/${repository}/git/ref/tags/${tag}`])).object;
    const build=ref.type==="tag"
      ? JSON.parse(github(settings,["api",`repos/${repository}/git/tags/${ref.sha}`])).object.sha : ref.sha;
    if (!sha.test(build)) throw Error("Invalid dashboard source commit");
    const ancestry=github(settings,["api",`repos/${repository}/compare/${build}...main`,"--jq",".status"]);
    if (!["identical","ahead"].includes(ancestry.trim())) throw Error("Dashboard build is outside main");
    const entries=run(settings.tar,["-tf",archive]).trim().split(/\r?\n/u);
    if (!entries.includes(versionFile) || entries.some(path=>!/^[a-z0-9._/-]+$/iu.test(path)
      || path.startsWith("/") || path.split("/").some(part=>part==="." || part===".."))) throw Error("Invalid dashboard ZIP paths");
    const packageRoot=join(stage,"package");
    await mkdir(packageRoot);
    run(settings.tar,["-xf",archive,"-C",packageRoot]);
    const manifest=read(join(packageRoot,versionFile));
    if (manifest.version!==tag.slice(11) || manifest.build!==build) throw Error("Dashboard version does not match its tag");
    const next={...manifest,tag,directory:`${tag}-${randomUUID()}`};
    const destination=join(base,"releases",next.directory);
    renameSync(packageRoot,destination);
    return next;
  } finally {
    await rm(stage,{recursive:true,force:true});
  }
}

export async function switchVersion(current,next,start,stop,store) {
  await stop();
  try {
    await start(next);
    const selected={active:next};
    store(selected);
    return selected;
  } catch {
    await stop();
    await start(current);
    const selected={active:current,failed:next.tag};
    store(selected);
    return selected;
  }
}

async function supervise(settingsPath) {
  const settings=read(settingsPath), base=dirname(settingsPath);
  const statePath=join(base,"active.json");
  let state=read(statePath), child, stopping=false;
  const releaseLog=openSync(join(base,"viewer.log"),"a");
  function record(event,details) {
    appendFileSync(join(base,"update.log"),JSON.stringify({at:new Date().toISOString(),event,...details})+"\n");
  }
  function store(value) {
    const temp=statePath+".new";
    writeFileSync(temp,JSON.stringify(value)+"\n");
    renameSync(temp,statePath);
    state=value;
  }
  const endpoint=`http://127.0.0.1:${settings.port}/__agent_one_dashboard_health`;
  async function start(release) {
    if (!/^dashboard-(?:v|local-)[a-z0-9.-]+$/u.test(release.directory)
      || !sha.test(release.build) || !semver.test(release.version)) throw Error("Invalid active dashboard release");
    const path=join(base,"releases",release.directory,"platform/macos/work-viewer.mjs");
    child=spawn(process.execPath,[path,settings.productionConfig,settings.database,settingsPath],
      {windowsHide:true,stdio:["ignore",releaseLog,releaseLog]});
    child.on("error",()=>{});
    const pid=child.pid;
    for (let attempt=0;attempt<25;attempt++) {
      if (!pid || child.exitCode!==null || stopping) break;
      try {
        const response=await fetch(endpoint,{signal:AbortSignal.timeout(500)});
        const observed=await response.json();
        if (response.ok && observed.pid===pid && observed.version===release.version && observed.build===release.build
          && observed.ownerAuth==="tailscale-serve") return;
      } catch { /* The viewer may still be starting. */ }
      await delay(400);
    }
    throw Error("Dashboard health verification failed");
  }
  async function stop() {
    if (!child?.pid || child.exitCode!==null || child.signalCode!==null) return;
    const exited=new Promise(resolve=>child.once("exit",resolve));
    child.kill();
    if (!await Promise.race([exited.then(()=>true),delay(4_000,false)])) throw Error("Dashboard viewer did not exit");
  }
  const timer=new AbortController();
  for (const signal of ["SIGINT","SIGTERM"]) process.once(signal,()=>{
    stopping=true;
    timer.abort();
  });
  try {
    await start(state.active);
    record("started",{active:state.active.directory,autoUpdate:settings.autoUpdate===true});
    let nextCheck=0;
    while (!stopping) {
      if (child.exitCode!==null || child.signalCode!==null) await start(state.active);
      if (settings.autoUpdate===true && Date.now()>=nextCheck) {
        nextCheck=Date.now()+60*60*1000;
        let next;
        try {
          const releases=JSON.parse(github(settings,["api",`repos/${repository}/releases?per_page=50`]));
          const release=selectUpdate(releases,state.active.version,state.failed);
          if (release) {
            next=await stageUpdate(settings,base,release.tag_name);
            const selected=await switchVersion(state.active,next,start,stop,store);
            record(selected.failed?"rolled-back":"updated",{active:selected.active.directory});
          } else record("no-compatible-signed-stable-release",{active:state.active.directory});
        } catch (error) {
          record("update-check-failed",{reason:error.message});
          if (next && (child?.exitCode!==null || child?.signalCode!==null)) throw error;
        }
      }
      await delay(5000,undefined,{signal:timer.signal}).catch(error=>{if (!stopping) throw error;});
    }
  } finally {
    await stop();
  }
}

if (import.meta.main) await supervise(process.argv[2]);
