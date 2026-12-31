// 새 판본을 설치하기 전에 일하는 Agent-One 봇 대화를 체크포인트에서 멈추게 하고, 설치 뒤 같은 대화를 이어서 진행시킨다.
import {execFileSync} from "node:child_process";
import {existsSync,readdirSync,readFileSync,renameSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";

// 런타임과 업데이트 도구가 함께 읽는 파일. 개인 설정 폴더(runtime.sqlite와 같은 곳)에 둔다.
export const DRAIN_FILE="update-drain.json";
// 멈춤 요청 뒤 이 시간이 지나도 끝나지 않은 대화가 있으면, NAS 배포가 진행 중이 아닐 때 설치한다.
export const GRACE_MS=15*60_000;
// 업데이트 도구가 중간에 멈춰도 일이 묶여 있지 않도록 이 시간이 지나면 저절로 풀린다.
export const EXPIRE_MS=90*60_000;
// 한 번 실행에서 대화가 끝나기를 기다리는 시간과 확인 간격. Windows 예약 작업의 실행 제한(예전 설치는 12분) 안에 들어가야 한다.
export const SETTLE_MS=4*60_000;
export const POLL_MS=30_000;
// nas-deployment.mjs가 진행 중으로 보는 상태들과 같은 창.
const NAS_PENDING=["queued","building","accepted","publishing","deploying","pending","running"];
const NAS_SUBMITTING_MS=15*60_000, NAS_RUNNING_MS=2*60*60_000;

export const STEER_TEXT=tag=>[
  `Agent-One 결함 수정판 ${tag}을 설치하려고 합니다. 업데이트가 지금 하는 일보다 우선입니다.`,
  "지금 단계에서 멈추세요. Item 진행 기록에 어디까지 했고 다음에 무엇을 할지 체크포인트를 남기고, 쓰던 변경은 커밋하거나 정리하세요.",
  "병합, NAS 배포, 외부 발신처럼 되돌릴 수 없는 단계는 새로 시작하지 말고, 이 차례를 끝내세요.",
  "새 배정은 설치가 끝날 때까지 보류됩니다. 설치가 끝나면 Agent-One이 이 대화를 다시 깨웁니다."
].join("\n");
export const RESUME_TEXT=(tag,outcome)=>[
  outcome==="installed" ? `Agent-One ${tag} 설치가 끝났습니다.` : `Agent-One ${tag} 설치가 되지 않아 이전 판본으로 계속합니다.`,
  "멈추기 전에 남긴 체크포인트에서 이어서 진행하세요. 보류된 배정은 같은 배정 ID로 다시 보내면 됩니다.",
  "이 알림은 승인이나 완료 근거가 아닙니다."
].join("\n");

const read=path=>{ try { return JSON.parse(readFileSync(path,"utf8").replace(/^﻿/u,"")); } catch { return undefined; } };
function save(path,data) {
  writeFileSync(path+".tmp",JSON.stringify(data,null,2)+"\n");
  renameSync(path+".tmp",path);
}

// 진행 중인 비우기를 돌려준다. 끝났거나 시간이 지났거나 읽을 수 없으면 없는 것으로 본다.
export function activeDrain(dir,now=Date.now()) {
  const drain=read(join(dir,DRAIN_FILE));
  if (!drain || drain.settled || !Number.isFinite(drain.expiresAt) || now>=drain.expiresAt) return undefined;
  return drain;
}

// SOUL.md에 Agent-One 역할 ID가 적힌 봇만 Agent-One 봇이다. 사용자가 따로 만든 봇과 대화는 건드리지 않는다.
export function agentOneBots(botsRoot) {
  if (!existsSync(botsRoot)) return [];
  const ids=[];
  for (const name of readdirSync(botsRoot)) {
    const soul=join(botsRoot,name,"SOUL.md"), bot=join(botsRoot,name,"bot.json");
    if (!existsSync(soul) || !existsSync(bot) || !/^Agent-One 역할 ID: \S+\s*$/mu.test(readFileSync(soul,"utf8"))) continue;
    const id=read(bot)?.id;
    if (typeof id==="string" && id) ids.push(id);
  }
  return ids;
}

const json=text=>JSON.parse(String(text).replace(/^﻿/u,""));

// 다른 프로젝트의 NAS 배포가 진행 중이면 강제 설치를 미룬다. DB를 읽을 수 없으면 진행 중이 아닌 것으로 본다.
export function nasBusy(dbPath,now=Date.now()) {
  if (!dbPath || !existsSync(dbPath)) return false;
  let db;
  try {
    db=new DatabaseSync(dbPath,{readOnly:true});
    const has=table=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    // 접수 도구 대신 스크립트로 배포하는 프로젝트가 있어 도는 스크립트도 배포로 본다.
    if (["runtime_nas_script_run","runtime_nas_operation_run"].some(table=>has(table) &&
      db.prepare(`SELECT 1 FROM ${table} WHERE state IN ('running','still_running') AND started_at>? LIMIT 1`).get(now-NAS_RUNNING_MS))) return true;
    if (!has("runtime_nas_request")) return false;
    return Boolean(db.prepare(`SELECT 1 FROM runtime_nas_request WHERE
      (last_state IS NULL AND updated_at>?) OR (last_state IN (${NAS_PENDING.map(()=>"?").join(",")}) AND updated_at>?) LIMIT 1`)
      .get(now-NAS_SUBMITTING_MS,...NAS_PENDING,now-NAS_RUNNING_MS));
  } catch { return false; }
  finally { db?.close(); }
}

// 한 번 살펴보고 필요한 대화에 멈춤을 요청한다.
// 돌려주는 state: ready(설치해도 됨), draining(기다리는 중), held_for_nas, unknown(Orca 목록 없음), settled(이 판본은 이미 한 번 비웠음)
export function step({dir,tag,commit,orca,run,botsRoot,dbPath,now=Date.now()}) {
  const path=join(dir,DRAIN_FILE);
  let drain=read(path);
  if (drain?.tag===tag && drain.commit===commit && (drain.settled || now>=drain.expiresAt)) {
    // 시간이 다 된 비우기는 한 번만 정리한다. 같은 판본은 다시 비우지 않고 예전처럼 조용할 때를 기다린다.
    if (!drain.settled) finish({dir,orca,run,outcome:"expired",now});
    return {state:"settled",tag};
  }
  if (drain?.tag!==tag || drain.commit!==commit) {
    // 다른 판본의 비우기가 남아 있으면 그 대화부터 풀어 준다.
    if (drain && !drain.settled) finish({dir,orca,run,outcome:"superseded",now});
    drain={tag,commit,startedAt:now,expiresAt:now+EXPIRE_MS,steered:[]};
    save(path,drain);
  }
  let working, chats;
  try {
    const reply=json(run(orca,["agent","list","--state","working","--environment","local","--json"]));
    if (reply.ok!==true || !Array.isArray(reply.result?.agents)) return {state:"unknown",tag};
    working=reply.result.agents.map(agent=>agent?.orcaSessionId).filter(Boolean);
    chats=new Set();
    for (const bot of agentOneBots(botsRoot)) {
      const list=json(run(orca,["bot","chats","--bot",bot,"--json"]));
      for (const chat of list.result?.chats ?? []) if (chat?.id) chats.add(chat.id);
    }
  } catch { return {state:"unknown",tag}; }
  const managed=working.filter(id=>chats.has(id));
  for (const chat of managed) {
    if (drain.steered.includes(chat)) continue;
    try {
      const reply=json(run(orca,["agent","send",`orca_session_id:${chat}`,STEER_TEXT(tag),"--now","--json"]));
      if (reply.ok!==true) continue;
    } catch { continue; }
    drain.steered.push(chat);
    save(path,drain);
  }
  if (!managed.length) return {state:"ready",tag,forced:false,steered:drain.steered};
  if (now-drain.startedAt<GRACE_MS) return {state:"draining",tag,working:managed,steered:drain.steered};
  if (nasBusy(dbPath,now)) return {state:"held_for_nas",tag,working:managed};
  return {state:"ready",tag,forced:true,working:managed,steered:drain.steered};
}

// 대화가 끝나기를 잠시 기다린다. 끝나지 않으면 마지막 상태를 돌려주고, 다음 실행이 이어서 본다.
export async function drain({settle=SETTLE_MS,poll=POLL_MS,sleep=ms=>new Promise(done=>setTimeout(done,ms)),clock=Date.now,...options}) {
  const until=clock()+settle;
  for (;;) {
    const result=step({...options,now:clock()});
    if (result.state!=="draining" || clock()+poll>until) return result;
    await sleep(poll);
  }
}

// 설치가 끝나거나 실패한 뒤 멈췄던 대화에 이어서 하라고 알리고, 런타임의 배정 보류를 푼다.
export function finish({dir,orca,run,outcome,now=Date.now()}) {
  const path=join(dir,DRAIN_FILE), drain=read(path);
  if (!drain || drain.settled) return {state:"none"};
  const resumed=[], failed=[];
  for (const chat of drain.steered ?? []) {
    try {
      const reply=json(run(orca,["agent","send",`orca_session_id:${chat}`,RESUME_TEXT(drain.tag,outcome),"--json"]));
      (reply.ok===true ? resumed : failed).push(chat);
    } catch { failed.push(chat); }
  }
  save(path,{...drain,settled:{outcome,at:now,resumed,failed}});
  return {state:"finished",outcome,tag:drain.tag,resumed,failed};
}

export function remove(dir) { rmSync(join(dir,DRAIN_FILE),{force:true}); }

// Windows 업데이트 도구가 부른다. 결과는 한 줄 JSON이다.
//   drain <개인설정폴더> <tag> <commit> <orca> <봇폴더>
//   finish <개인설정폴더> <orca> <installed|failed>
//   nas-busy <개인설정폴더>
if (import.meta.main) {
  const run=(file,args)=>execFileSync(file,args,{encoding:"utf8",timeout:120_000,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  const [action,...rest]=process.argv.slice(2);
  try {
    let result;
    if (action==="drain" && rest.length===5) {
      const [dir,tag,commit,orca,botsRoot]=rest;
      result=await drain({dir,tag,commit,orca,run,botsRoot,dbPath:join(dir,"runtime.sqlite")});
    } else if (action==="finish" && rest.length===3 && ["installed","failed"].includes(rest[2])) {
      const [dir,orca,outcome]=rest;
      result=finish({dir,orca,run,outcome});
    } else if (action==="nas-busy" && rest.length===1) {
      result={busy:nasBusy(join(rest[0],"runtime.sqlite"))};
    } else {
      console.error("Usage: update-drain.mjs drain <dir> <tag> <commit> <orca> <bots-root> | finish <dir> <orca> installed|failed | nas-busy <dir>");
      process.exit(2);
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    console.log(JSON.stringify({state:"failed",error:error.message}));
    process.exitCode=1;
  }
}
