// 새 판본이 설치되면 비서 봇의 "Agent-One 업데이트 소식" 대화에 바뀐 점 브리핑을 판본마다 한 번 맡긴다.
import {execFileSync} from "node:child_process";
import {existsSync,readFileSync,realpathSync,renameSync,writeFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";

export const SUBJECT="Agent-One 업데이트 소식";
const REPO="YoonWoo87/Agent-One";
const TAG=/^agent-one-(?:windows-x64-|macos-arm64-)?v(\d+)\.(\d+)\.(\d+)$/u;
// 한 번에 브리핑하는 판본 수. 오래 업데이트하지 않았으면 최근 것만 말하고 변경 기록 링크로 넘긴다.
const LIMIT=5;

export const versionOf=tag=>{ const match=TAG.exec(tag); return match ? match.slice(1).map(Number) : null; };
const compare=(a,b)=>a[0]-b[0] || a[1]-b[1] || a[2]-b[2];
const label=version=>`v${version.join(".")}`;

// 출시 노트에서 사용자에게 필요한 부분만 남긴다. 검사·서명 확인 절은 빼고 너무 긴 본문은 자른다.
export function userNotes(body) {
  const text=String(body||"").replace(/\r\n/gu,"\n");
  const kept=text.split(/\n(?=## )/u).filter(part=>!/^## (확인|무결성 검증)/u.test(part)).join("\n").trim();
  return kept.length>1500 ? kept.slice(0,1500)+" …" : kept;
}

// from보다 높고 to 이하인 정식판을 오래된 것부터 고른다. from이 없으면 to만 고른다.
// 각 OS는 자기 전용판과 예전 공동판만 받는다. 같은 번호가 두 태그에 있으면 설치한 태그, 그다음 해당 OS의 태그를 쓴다.
export function pickReleases(tags,from,to,platform="windows") {
  const target=versionOf(to);
  if (!target) throw new Error(`Unknown release tag ${to}`);
  const start=from ? versionOf(from) : null;
  const own=platform==="windows" ? "windows-x64" : "macos-arm64", other=platform==="windows" ? "macos-arm64" : "windows-x64";
  const rank=tag=>tag===to ? 0 : tag.includes(own) ? 1 : 2;
  const byVersion=new Map();
  for (const tag of tags) {
    const version=versionOf(tag);
    if (!version || tag.includes(other) || compare(version,target)>0
      || (start ? compare(version,start)<=0 : compare(version,target)!==0)) continue;
    const key=version.join("."), current=byVersion.get(key);
    if (!current || rank(tag)<rank(current.tag)) byVersion.set(key,{tag,version});
  }
  return [...byVersion.values()].sort((x,y)=>compare(x.version,y.version)).slice(-LIMIT);
}

// 대화 목록은 마지막 메시지의 앞부분만 보여 주므로, 어느 판본을 맡겼는지 알 수 있게 첫 줄에 태그를 적는다.
export const marker=tag=>`[${tag}]`;

export function briefingBody(releases) {
  const latest=releases.at(-1);
  return [
    `${marker(latest.tag)} Agent-One이 ${label(latest.version)}(으)로 업데이트되었습니다. 이 대화는 업데이트 소식 전용입니다.`,
    "아래 출시 노트를 바탕으로 사용자에게 무엇이 새로 생기고, 바뀌고, 고쳐졌는지 5줄 이내의 쉬운 말로 이 대화에 브리핑하세요.",
    "다른 업무를 시작하거나 배정하지 말고, 이 메시지에 대한 회신 메일도 보내지 마세요. 브리핑 끝에 변경 기록 링크를 붙이세요.",
    "",
    ...releases.flatMap(row=>[`### ${label(row.version)} (${row.tag})`,"",userNotes(row.body),""]),
    `변경 기록: https://github.com/${REPO}/blob/main/CHANGELOG.md`
  ].join("\n");
}

const json=raw=>{
  const reply=JSON.parse(raw);
  if (reply && reply.ok===false) throw new Error(reply.error?.message || "Orca refused the request");
  return reply?.result ?? reply;
};

// 판본 정보에 태그가 없는 Mac 설치에서, 설치한 커밋을 가리키는 Mac 정식판 태그를 최신 것부터 찾는다.
export function tagForCommit({commit,gh,run}) {
  if (!/^[0-9a-f]{40}$/u.test(commit||"")) throw new Error("Installed commit is unknown");
  const tags=run(gh,["api","--paginate",`repos/${REPO}/releases?per_page=100`,"--jq",
    ".[] | select(.draft == false and .prerelease == false) | .tag_name"]).split(/\r?\n/u)
    .filter(tag=>/^agent-one-(?:macos-arm64-)?v/u.test(tag) && versionOf(tag)).sort((a,b)=>compare(versionOf(b),versionOf(a))).slice(0,10);
  const found=tags.find(tag=>run(gh,["api",`repos/${REPO}/commits/${tag}`,"--jq",".sha"]).trim()===commit);
  if (!found) throw new Error(`No published release points at ${commit}`);
  return found;
}

// 업데이트 소식 대화 중 열려 있는 가장 최근 것을 찾는다.
export function findChat(chats,id) {
  const open=(chats||[]).filter(chat=>!chat.closed && chat.title===SUBJECT);
  return open.find(chat=>chat.id===id) || open.sort((a,b)=>(b.lastActivityAt||0)-(a.lastActivityAt||0))[0] || null;
}

function save(path,state) {
  const temporary=`${path}.${process.pid}.tmp`;
  writeFileSync(temporary,JSON.stringify(state,null,2));
  renameSync(temporary,path);
}

// Home Chat에 소식 대화를 열어 달라고 부탁한 뒤, 대화가 생기지 않아도 이 시간 동안은 다시 부탁하지 않는다.
const WAIT=24*3600_000;

// run(file,args)은 명령의 표준 출력을 돌려준다. 시험에서는 가짜를 넣는다.
export function deliverBriefing({statePath,toTag,botId,orca,gh,run,platform="windows",now=Date.now()}) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(botId||"")) throw new Error("Invalid secretary bot ID");
  let state=existsSync(statePath) ? JSON.parse(readFileSync(statePath,"utf8").replace(/^\uFEFF/u,"")) : {};
  if (state.briefed===toTag) return {state:"already_briefed",tag:toTag};
  const list=json(run(orca,["bot","chats","--bot",botId,"--json"])).chats;
  const news=findChat(list,state.chat);
  // Home Chat에 부탁한 판본은, 소식 대화가 생기면 그 대화가 브리핑을 받은 것으로 본다.
  if (state.requested) {
    if (news) {
      state={...state,chat:news.id,briefed:state.requested.tag,requested:null,pending:null};
      save(statePath,state);
      if (state.briefed===toTag) return {state:"briefed",tag:toTag,chat:news.id};
    } else if (now-state.requested.at<WAIT) return {state:"waiting",tag:toTag,requested:state.requested.tag};
  }
  // 앞선 직접 전송의 결과를 모르면, 소식 대화의 마지막 요청 첫 줄에 이 판본 표시가 있는지 본다.
  if (state.pending===toTag && news && String(news.lastAsked||"").includes(marker(toTag))) {
    save(statePath,{...state,chat:news.id,briefed:toTag,pending:null});
    return {state:"already_briefed",tag:toTag,chat:news.id};
  }
  const tags=run(gh,["api","--paginate",`repos/${REPO}/releases?per_page=100`,"--jq",
    ".[] | select(.draft == false and .prerelease == false) | .tag_name"]).split(/\r?\n/u).filter(Boolean);
  const releases=pickReleases(tags,state.briefed,toTag,platform);
  if (!releases.length) throw new Error(`Release ${toTag} is not published`);
  for (const row of releases) row.body=json(run(gh,["release","view",row.tag,"--repo",REPO,"--json","body"])).body;
  const body=briefingBody(releases), versions=releases.map(row=>row.tag);
  const send=(chat,text)=>json(run(orca,["agent","send",`orca_session_id:${chat}`,text,"--json"]));
  if (news) {
    save(statePath,{...state,pending:toTag});
    send(news.id,body);
    save(statePath,{...state,chat:news.id,briefed:toTag,pending:null});
    return {state:"briefed",tag:toTag,chat:news.id,versions};
  }
  // 바깥 프로그램은 봇의 새 대화를 열 수 없다. 처음 한 번은 비서의 Home Chat에 부탁해 비서가 직접 소식 대화를 연다.
  const home=list.find(chat=>chat.home && !chat.closed);
  if (!home) throw new Error("The secretary has no open Home Chat");
  const file=join(dirname(statePath),"briefing.md");
  if (file.includes("'")) throw new Error("The briefing file path cannot be quoted");
  writeFileSync(file,body);
  send(home.id,[
    `Agent-One 업데이트 브리핑을 위해 "${SUBJECT}" 대화를 새로 열어 주세요. 이 대화에서는 다른 일을 하지 마세요.`,
    "아래 명령을 한 번만 실행하면 새 대화가 열리고, 그 대화에서 파일 안내대로 브리핑하면 됩니다. 이미 그 이름의 대화가 있으면 실행하지 마세요.",
    "",
    `orca orchestration send --to bot:${botId} --chat new --type handoff --subject '${SUBJECT}' --body-file '${file}'`
  ].join("\n"));
  save(statePath,{...state,pending:null,requested:{tag:toTag,at:now}});
  return {state:"requested",tag:toTag,home:home.id,versions};
}

// 업데이트 폴더에 판본에 없는 스크립트가 있으면, 같은 목록에 한 번만 비서에게 사용자 승인 뒤 삭제를 부탁한다.
export function requestCleanup({statePath,folder,files,botId,orca,run}) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(botId||"")) throw new Error("Invalid secretary bot ID");
  const names=[...new Set(files)].filter(name=>/^[A-Za-z0-9._-]+$/u.test(name)).sort();
  const state=existsSync(statePath) ? JSON.parse(readFileSync(statePath,"utf8").replace(/^\uFEFF/u,"")) : {};
  const key=names.join("\n");
  if (!names.length) {
    if (state.cleanupAsked) save(statePath,{...state,cleanupAsked:null});
    return {state:"clean"};
  }
  if (state.cleanupAsked===key) return {state:"already_requested",files:names};
  // 결과를 모르는 브리핑 전송이 있으면, 그 확인이 대화의 마지막 요청에 달려 있으므로 끝날 때까지 기다린다.
  if (state.pending) return {state:"waiting_for_briefing",files:names};
  const news=findChat(json(run(orca,["bot","chats","--bot",botId,"--json"])).chats,state.chat);
  if (!news) return {state:"waiting_for_news_chat",files:names};
  run(orca,["agent","send",`orca_session_id:${news.id}`,[
    "[cleanup] 업데이트 폴더에 설치된 판본에 없는 스크립트가 있습니다. 이 PC에서만 고친 파일이거나 더는 쓰지 않는 파일입니다.",
    `폴더: ${folder}`,...names.map(name=>`- ${name}`),
    "사용자에게 이 목록을 보여 주고 삭제해도 되는지 물으세요. 승인받은 파일만 지우고, 필요한 수정이면 저장소에 먼저 옮겨야 한다고 알려 주세요. 다른 업무는 시작하지 마세요."
  ].join("\n"),"--json"]);
  save(statePath,{...state,chat:news.id,cleanupAsked:key});
  return {state:"requested",files:names,chat:news.id};
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url))===realpathSync(process.argv[1])) {
  // 사용법: node update-briefing.mjs <상태 파일> <설치한 태그> <비서 봇 ID> <orca 실행 파일> <gh 실행 파일> [windows|mac]
  //        node update-briefing.mjs --cleanup <상태 파일> <업데이트 폴더> <비서 봇 ID> <orca 실행 파일> [파일 이름...]
  const run=(file,args)=>execFileSync(file,args,{encoding:"utf8",timeout:60000});
  if (process.argv[2]==="--cleanup") {
    const [statePath,folder,botId,orca,...files]=process.argv.slice(3);
    try { process.stdout.write(JSON.stringify(requestCleanup({statePath,folder,files,botId,orca,run}))); }
    catch (error) { process.stderr.write(error.message); process.exitCode=1; }
  } else try {
    const [statePath,toTag,botId,orca,gh,platform="windows"]=process.argv.slice(2);
    if ([statePath,toTag,botId,orca,gh].some(value=>!value)) throw new Error("Usage: update-briefing.mjs <state> <tag> <bot id> <orca> <gh>");
    const result=deliverBriefing({statePath,toTag,botId,orca,gh,platform,run});
    process.stdout.write(JSON.stringify(result));
  } catch (error) { process.stderr.write(error.message); process.exitCode=1; }
}
