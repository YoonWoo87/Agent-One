// 두 담당자의 PR·이슈를 GitHub에서 20분마다(일이 이어지는 동안은 5분마다) 읽어 병합과 출시는 코드로 처리하고, 판단이 필요할 때만 비서를 깨운다.
// 평소 수정은 dev에 Windows 검사만으로 쌓고, 주 1회 또는 release:now 때 dev를 main으로 묶어 검수·양 OS 검사·서명·출시를 한 번에 한다.
import {execFileSync} from "node:child_process";
import {existsSync,mkdirSync,readFileSync,realpathSync,renameSync,writeFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import {openFeatureIssues} from "./orca-feature-watch.mjs";

export const REPO="YoonWoo87/Agent-One";
export const SUBJECT="Agent-One GitHub 자동 처리";
// 작성자별로 먼저 맡는 PC. 맡은 쪽이 이 시간 안에 표시를 남기지 않으면 다른 PC가 넘겨받는다.
// 한 OS에 계정이 여럿이면 각 PC는 자기 GitHub 계정으로 구분한다.
export const OWNERS=Object.freeze({snetdori:"windows",YoonWoo87:"mac",rsk0305:"windows"});
// OS별로 출시 PR을 만들고 자기 키로 서명해 게시하는 계정. 다른 계정의 PC는 출시를 하지 않는다.
export const RELEASERS=Object.freeze({windows:"snetdori",mac:"YoonWoo87"});
export const TAKEOVER_AFTER=60*60_000;
// 맡은 PC가 꺼져 있거나 멈춰 PR이 이 시간 동안 아무 변화(커밋·댓글)도 없으면 다른 PC가 PR을 넘겨받는다.
export const STALE_CLAIM=6*3600_000;
// 출시 사이 최소 간격.
export const RELEASE_GAP=60*60_000;
// 개발 브랜치. 평소 수정은 여기에 쌓고, 가장 오래된 미출시 변경이 이만큼 기다렸으면 main으로 묶어 낸다.
export const DEV="dev";
export const DEV_RELEASE_WAIT=7*24*3600_000;
// release:now로 출시를 시도한 뒤 다시 시도하기까지 기다리는 시간.
export const URGENT_RETRY=30*60_000;
// 병합이 실패한 같은 커밋을 다시 시도하기까지 기다리는 시간.
export const MERGE_RETRY=15*60_000;
// 예약 작업은 5분마다 돈다. 할 일이 없으면 20분마다만 GitHub를 읽고, 출시 중이거나 직전 확인에서 한 일이 있거나 보내지 못한 알림이 있거나
// 초안이 아닌 열린 PR이 있으면 5분마다 읽는다.
export const CHECK_EVERY=20*60_000;
// 취소된 검사를 다시 돌리는 횟수와 간격.
export const RERUN_LIMIT=3, RERUN_GAP=30*60*1000;
export const JOBS_FAIL_LIMIT=3;
export const LABELS_VERSION=3;
export const LABELS=Object.freeze({paused:"auto:paused",release:"auto:release",now:"release:now",skip:"auto:skip",dev:"release:dev",owner:"owner:approved"});
// 봇이 스스로 고치는 PR은 dev라도 독립 검수를 거친다. 자기를 검사하는 기준과 비서의 지침을 바꾸는 것은 소유자가 정한 뒤에만 병합한다.
const selfImprovement=pr=>/^improve\//u.test(pr.branch);
const LOCKED=/^(?:profiles\/roles\/(?:secretary|ot|audit_pm)\/|packages\/core\/(?:assessment|assignment-purpose|goal-ledger)\.mts$|packages\/runtime\/(?:github-autopilot|improvement-cycle|owner-approval|nas-script|nas-deployment|review-scope)\.mjs$|\.github\/)/u;
const CLAIM=/<!-- agent-one-autopilot claim side=(windows|mac) -->/u;
const REVIEW=/<!-- agent-one-review verdict=(APPROVE|REQUEST_CHANGES) head=([0-9a-f]{40}) -->/u;
// 표식이 둘 이상인 댓글은 안내문을 옮긴 것이므로 판정으로 세지 않는다.
const REVIEW_ALL=/<!-- agent-one-review verdict=/gu;
// 출시 PR 제목. 예전 Windows 전용판 제목도 같은 출시 PR로 본다.
const RELEASE_TITLE=/^v(\d+\.\d+\.\d+) (?:Windows 전용판 )?변경 기록 확정$/u;
const TAG=/^agent-one-(windows-x64-|macos-arm64-)?v(\d+)\.(\d+)\.(\d+)$/u;
// 각 OS는 같은 출시 PR의 병합 커밋으로 자기 판만 낸다. 같은 번호는 같은 커밋이다.
export const KIND=Object.freeze({windows:"windows-x64",mac:"macos-arm64"});
export const tagFor=(side,version)=>`agent-one-${KIND[side]}-v${version}`;
// 둘 다 있어야 하는 필수 검사. 나머지 검사도 실패하면 병합하지 않는다.
// dev 대상 PR은 CI가 Mac 검사를 건너뛰므로 Windows 검사만 필수다. Mac은 dev 푸시 빌드와 묶음 출시 PR에서 확인한다.
const REQUIRED_CHECKS=["macos","windows"];
export const requiredChecks=base=>base===DEV ? ["windows"] : REQUIRED_CHECKS;

export const claimMarker=side=>`<!-- agent-one-autopilot claim side=${side} -->`;
export const reviewMarker=(verdict,head)=>`<!-- agent-one-review verdict=${verdict} head=${head} -->`;

const allowed=login=>Object.hasOwn(OWNERS,login||"");
const labelNames=node=>(node?.labels?.nodes||[]).map(label=>label.name);

export const SNAPSHOT_QUERY=`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  defaultBranchRef{target{oid}}
  open:pullRequests(states:OPEN,first:30,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{
    number title url isDraft isCrossRepository baseRefName headRefName headRefOid mergeable createdAt updatedAt
    author{login} labels(first:20){nodes{name}}
    comments(last:50){nodes{author{login} body createdAt}}
    files(first:100){totalCount nodes{path}}
    commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:40){nodes{__typename
      ... on CheckRun{name status conclusion detailsUrl} ... on StatusContext{context state}}}}}}}}}
  merged:pullRequests(states:MERGED,first:30,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{
    number title mergedAt baseRefName author{login} labels(first:20){nodes{name}} mergeCommit{oid}}}
  issues(states:OPEN,first:30,orderBy:{field:CREATED_AT,direction:DESC}){nodes{
    number title body url createdAt author{login} labels(first:20){nodes{name}}
    comments(last:30){nodes{author{login} body createdAt}}}}
  releases(first:40,orderBy:{field:CREATED_AT,direction:DESC}){nodes{
    tagName isDraft isPrerelease createdAt publishedAt tagCommit{oid committedDate}}}}}`;

const runIdOf=node=>(String(node.detailsUrl||"").match(/\/actions\/runs\/(\d+)\//u)||[])[1];

// 검사 결과를 통과, 대기, 실패 중 하나로 줄인다. 필수 검사가 아직 없으면 대기다.
// 취소된 검사는 jobs[실행 번호]로 가른다. "idle"(러너 없음·단계 0개)만 대기+재실행이고, "progressed"(단계가 진행된 뒤 취소)와
// 실행 번호를 못 뽑은 취소는 코드 실패와 같이 실패다. "unreadable"(jobs 조회가 연속 JOBS_FAIL_LIMIT틱 실패)도 실패다. 그 밖의 값(조회 실패 1~2틱)은 이번에는 대기만 하고 재실행하지 않는다.
export function checkState(contexts,jobs={},required=REQUIRED_CHECKS) {
  const rows=(contexts||[]).map(node=>{
    if (node.__typename==="StatusContext") return {name:node.context,done:node.state!=="PENDING" && node.state!=="EXPECTED",ok:node.state==="SUCCESS"};
    const row={name:node.name,done:node.status==="COMPLETED" && node.conclusion!=="CANCELLED",ok:["SUCCESS","NEUTRAL","SKIPPED"].includes(node.conclusion)};
    if (node.conclusion!=="CANCELLED") return row;
    const id=runIdOf(node);
    if (!id || jobs[id]==="progressed") return {name:`${node.name} (취소됨)`,done:true,ok:false};
    if (jobs[id]==="unreadable") return {name:`${node.name} (취소됨, 실행 정보를 읽지 못함)`,done:true,ok:false};
    return jobs[id]==="idle" ? {...row,run:id} : row;
  });
  if (rows.some(row=>row.done && !row.ok)) return {state:"failed",failed:rows.filter(row=>row.done && !row.ok).map(row=>row.name)};
  // 취소된 검사는 실패로 세지 않고 Agent-One이 다시 돌린다. 대개 GitHub가 Mac 실행기를 못 잡아 시간이 초과된 것이고, 사람이 취소한 실행도 같이 다시 돌린다.
  const rerun=[...new Set(rows.map(row=>row.run).filter(Boolean))];
  if (!required.every(name=>rows.some(row=>row.name===name)) || rows.some(row=>!row.done)) {
    // GitHub의 Mac 실행기는 자주 줄이 길다. Windows 검사가 다 통과했으면 검수는 Mac 검사와 동시에 시작한다. 병합은 모두 통과한 뒤다.
    const windows=rows.filter(row=>/windows/iu.test(row.name));
    return {state:"pending",reviewable:windows.some(row=>row.name==="windows") && windows.every(row=>row.done && row.ok),...(rerun.length && {rerun})};
  }
  return {state:"passed",reviewable:true};
}

export function normalize(raw,jobs={},dev=null) {
  const repo=raw?.data?.repository;
  if (!repo) throw new Error("GitHub returned no repository");
  const comments=node=>(node.comments?.nodes||[]).map(c=>({author:c.author?.login||"",body:c.body||"",at:Date.parse(c.createdAt)}));
  return {
    main:repo.defaultBranchRef?.target?.oid,
    // main...dev 비교. ahead는 dev에만 있는(출시되지 않은) 커밋 수, behind는 dev에 아직 없는 main 커밋 수다. dev 브랜치가 없거나 읽지 못하면 null이다.
    dev,
    pulls:repo.open.nodes.map(node=>({number:node.number,title:node.title,url:node.url,draft:node.isDraft,fork:node.isCrossRepository,
      base:node.baseRefName,branch:node.headRefName,
      // 파일이 100개를 넘으면 다 보지 못하므로 잠긴 파일이 있는 것으로 본다.
      locked:Boolean(node.files && (node.files.totalCount>100 || node.files.nodes.some(({path})=>LOCKED.test(path)))),head:node.headRefOid,mergeable:node.mergeable,createdAt:Date.parse(node.createdAt),updatedAt:Date.parse(node.updatedAt),
      author:node.author?.login||"",labels:labelNames(node),comments:comments(node),
      checks:checkState(node.commits?.nodes?.[0]?.commit?.oid===node.headRefOid ? node.commits.nodes[0].commit.statusCheckRollup?.contexts?.nodes : [],jobs,requiredChecks(node.baseRefName))})),
    merged:repo.merged.nodes.map(node=>({number:node.number,title:node.title,mergedAt:Date.parse(node.mergedAt),base:node.baseRefName||"main",author:node.author?.login||"",
      labels:labelNames(node),commit:node.mergeCommit?.oid})),
    issues:repo.issues.nodes.map(node=>({number:node.number,title:node.title,body:node.body||"",url:node.url,createdAt:Date.parse(node.createdAt),
      author:node.author?.login||"",labels:labelNames(node),comments:comments(node)})),
    releases:repo.releases.nodes.map(node=>({tag:node.tagName,draft:node.isDraft,prerelease:node.isPrerelease,
      publishedAt:node.publishedAt ? Date.parse(node.publishedAt) : null,commit:node.tagCommit?.oid,
      commitAt:node.tagCommit?.committedDate ? Date.parse(node.tagCommit.committedDate) : null})),
  };
}

// 이 PC가 맡을 차례인지 본다. 이미 표시를 남긴 쪽이 계속 맡고, 주인 PC가 한 시간 동안 표시하지 않으면 넘겨받는다.
// me는 이 PC의 GitHub 계정이다. 주면 같은 OS의 PC가 여럿이어도 가장 먼저 표시를 남긴 계정 하나만 맡는다.
// 맡은 쪽이 멈춰 PR이 STALE_CLAIM 동안 바뀌지 않았으면 다른 PC가 새 표시를 남겨 넘겨받는다.
// 그 뒤로는 넘겨받은 표시가 맡은 쪽이다. 거의 동시에 남긴 표시는 먼저 남긴 쪽이 맡는다.
export function handler(thing,side,now,claims={},me) {
  if (!allowed(thing.author)) return null;
  const claim=currentClaim(thing);
  const stale=!!thing.updatedAt && now-thing.updatedAt>=STALE_CLAIM;
  if (me!==undefined) {
    if (!allowed(me)) return null;
    if (claim) return claim.author===me ? "claimed" : stale ? "claim" : null;
    if (claims[thing.number]) return "claimed";
    if (thing.author===me) return "claim";
    return now-thing.createdAt>=TAKEOVER_AFTER ? "claim" : null;
  }
  if (claim) return claim.body.match(CLAIM)[1]===side ? "claimed" : stale ? "claim" : null;
  if (claims[thing.number]) return "claimed";
  const owner=OWNERS[thing.author];
  if (owner===side) return "claim";
  return now-thing.createdAt>=TAKEOVER_AFTER ? "claim" : null;
}

function currentClaim(thing) {
  const marks=thing.comments.filter(c=>allowed(c.author) && CLAIM.test(c.body)).sort((a,b)=>a.at-b.at);
  let owner=marks[0];
  for (const mark of marks.slice(1)) if (mark.at-owner.at>=STALE_CLAIM) owner=mark;
  return owner;
}

const versionOf=tag=>{ const m=TAG.exec(tag||""); return m ? [Number(m[2]),Number(m[3]),Number(m[4])] : null; };
const compare=(a,b)=>a[0]-b[0] || a[1]-b[1] || a[2]-b[2];

// 다음 정식판 번호. 모든 종류의 태그 중 가장 높은 번호의 다음이다. 초안도 번호를 차지한다.
export function nextVersion(releases) {
  const top=releases.map(r=>versionOf(r.tag)).filter(Boolean).sort(compare).at(-1);
  if (!top) throw new Error("No earlier Agent-One release");
  return `${top[0]}.${top[1]}.${top[2]+1}`;
}

// 이 OS가 받는 정식판: 자기 OS 전용판과 예전 공동판.
const forSide=(tag,side)=>{ const m=TAG.exec(tag||""); return !!m && (!m[1] || m[1]===`${KIND[side]}-`); };

// 이 OS가 마지막으로 게시한 본체 정식판. 번호가 가장 높은 것이다.
export function lastRelease(releases,side) {
  return releases.filter(r=>!r.draft && !r.prerelease && r.publishedAt && forSide(r.tag,side))
    .sort((a,b)=>compare(versionOf(b.tag),versionOf(a.tag)))[0] || null;
}

const wake=(key,kind,text,target)=>({type:"wake",key,kind,text,target});

// 한 번 읽은 GitHub 상태와 이 PC의 기록으로 할 일을 정한다. 부작용 없이 계획만 돌려준다.
export function decide(snapshot,state,{side,now,repoPath,me}) {
  const actions=[];
  const paused=[...snapshot.pulls,...snapshot.issues].find(x=>allowed(x.author) && x.labels.includes(LABELS.paused));
  if (paused) return {paused:paused.number,actions};
  const woken=state.wakes||{};
  const once=(key,...rest)=>{ if (!woken[key]) actions.push(wake(key,...rest)); };
  const repoLine=repoPath ? `작업 저장소: ${repoPath}` : `작업 저장소: https://github.com/${REPO}`;

  for (const pr of snapshot.pulls) {
    if (pr.draft || pr.fork || ![DEV,"main"].includes(pr.base)) continue;
    const turn=handler(pr,side,now,state.claims,me);
    if (!turn) continue;
    // dev 대상 PR은 개발 중 수정이라 검수 없이 Windows 검사만 통과하면 병합한다. 검수와 Mac 검사는 dev를 main으로 묶는 출시 PR에서 한 번에 한다.
    const toDev=pr.base===DEV;
    if (turn==="claim") actions.push({type:"comment",claim:true,target:pr.number,body:`Agent-One 자동 처리가 이 PR을 맡았습니다(${side}). ${toDev && !selfImprovement(pr) ?
      "Windows 검사가 통과하고 충돌이 없으면 dev에 병합합니다. 검수와 Mac 검사는 묶음 출시 때 합니다." : "독립 검수와 양 OS 검사가 같은 커밋에서 통과하면 병합합니다."}\n\n${claimMarker(side)}`});
    const head=pr.head, ref=`PR #${pr.number} (${pr.url}) head ${head}`;
    const reviews=pr.comments.filter(c=>allowed(c.author) && (c.body.match(REVIEW_ALL)||[]).length===1).map(c=>c.body.match(REVIEW)).filter(m=>m && m[2]===head);
    const verdict=reviews.at(-1)?.[1] ?? (pr.carriedApproval ? "APPROVE" : undefined);
    if (pr.checks.state==="failed") {
      once(`pr:${pr.number}:${head}:ci`,"ci_failed",[`${ref}의 검사가 실패했습니다: ${pr.checks.failed.join(", ")}.`,
        `실패 로그를 읽고 같은 브랜치 ${pr.branch}에서 고치세요. 일이 크면 팀원에게 맡기세요. 새 커밋이 올라오면 Agent-One이 다시 확인합니다.`,repoLine].join("\n"),pr.number);
      continue;
    }
    if (pr.mergeable==="CONFLICTING") {
      once(`pr:${pr.number}:${head}:conflict`,"conflict",[`${ref}가 ${pr.base}와 충돌합니다.`,
        `같은 브랜치 ${pr.branch}에서 최신 ${pr.base}를 병합해 충돌을 푸세요. 강제 푸시는 하지 않습니다.`,repoLine].join("\n"),pr.number);
      continue;
    }
    if (verdict==="REQUEST_CHANGES") {
      once(`pr:${pr.number}:${head}:changes`,"changes_requested",[`${ref}의 독립 검수가 수정을 요청했습니다.`,
        `검수 댓글의 지적을 같은 브랜치 ${pr.branch}에서 고치세요. 일이 크면 팀원에게 맡기세요. 새 커밋은 다시 검수받아야 합니다.`,repoLine].join("\n"),pr.number);
      continue;
    }
    if (pr.checks.rerun) {
      // 세 번 다시 돌린 뒤 마지막 재실행에서도 취소되면(마지막 재실행 뒤 RERUN_GAP이 지난 뒤에 본다) 더 돌리지 않고 PM을 한 번만 깨운다.
      const used=id=>(woken[`rerun:${id}`]||[])[0]>=RERUN_LIMIT;
      const live=pr.checks.rerun.filter(id=>!used(id));
      if (pr.checks.rerun.some(id=>used(id) && now-woken[`rerun:${id}`][1]>=RERUN_GAP))
        once(`pr:${pr.number}:${head}:rerun-exhausted`,"rerun_exhausted",[`${ref}의 검사가 GitHub 실행기를 잡지 못해 취소됐고, 같은 실행을 ${RERUN_LIMIT}번 다시 돌려도 계속 취소됩니다.`,
          "코드를 고칠 일이 아니므로 브랜치에 커밋하지 마세요. GitHub가 실행기를 잡지 못한 것일 수 있으니 소유자에게 실행 목록을 확인해 수동으로 다시 돌리거나 GitHub 상태를 살펴 달라고 알리세요.",repoLine].join("\n"),pr.number);
      if (live.length) actions.push({type:"rerun",target:pr.number,head,runs:live});
    }
    if (selfImprovement(pr) && pr.locked && !pr.labels.includes(LABELS.owner)) {
      once(`pr:${pr.number}:${head}:locked`,"locked_change",[`${ref}가 자기 개선에서 바꾸지 못하는 파일(합격 기준, 검수·승인 규칙, 판정 코드, 비서 지침, 개선 절차)을 고칩니다. 병합하지 않고 둡니다.`,
        `그 파일을 빼고도 되면 빼세요. 꼭 필요하면 무엇이 달라지는지 소유자에게 묻고, 소유자가 승인한 뒤에만 ${LABELS.owner} 라벨을 붙이세요.`,repoLine].join("\n"),pr.number);
      continue;
    }
    if (toDev && !selfImprovement(pr)) {
      if (pr.checks.state==="passed" && pr.mergeable==="MERGEABLE") actions.push({type:"merge",target:pr.number,head,branch:pr.branch,release:false});
      continue;
    }
    if (!pr.checks.reviewable) continue;
    if (verdict!=="APPROVE") {
      once(`pr:${pr.number}:${head}:review`,"review",[toDev ? `${ref}는 봇이 스스로 일하는 방식을 고치는 변경이라 dev라도 독립 검수가 필요합니다. 고치려는 증상에 맞는지, 검사나 확인을 줄여 숫자만 좋게 만들지 않는지도 보세요.` :
        pr.checks.state==="passed" ? `${ref}의 양 OS 검사가 통과했습니다. 독립 검수가 필요합니다.` :
        `${ref}의 Windows 검사가 통과했습니다. Mac 검사는 아직 진행 중이지만 독립 검수를 지금 시작하세요. 병합은 Mac 검사까지 통과한 뒤에 합니다.`,
        "이 변경을 만들지 않은 검수 봇에게 정확히 이 커밋의 검수를 맡기세요. 검수 봇은 PR 댓글에 확인한 내용과 함께 아래 표식 중 하나를 그대로 남겨야 합니다.",
        reviewMarker("APPROVE",head),reviewMarker("REQUEST_CHANGES",head),
        "병합은 Agent-One이 합니다. 직접 병합하지 마세요.",repoLine].join("\n"),pr.number);
      continue;
    }
    if (pr.checks.state==="passed" && pr.mergeable==="MERGEABLE") actions.push({type:"merge",target:pr.number,head,branch:pr.branch,release:pr.labels.includes(LABELS.release)});
  }

  for (const issue of snapshot.issues) {
    if (state.since===undefined || issue.createdAt<state.since) continue;
    if ([LABELS.paused,LABELS.now,LABELS.skip,LABELS.release].some(label=>issue.labels.includes(label))) continue;
    const turn=handler(issue,side,now,state.claims,me);
    if (turn!=="claim") continue;
    actions.push({type:"comment",claim:true,target:issue.number,body:`Agent-One 자동 처리가 이 이슈를 맡았습니다(${side}). 개발 PM이 분류하고 처리 결과를 여기에 남깁니다.\n\n${claimMarker(side)}`});
    once(`issue:${issue.number}`,"issue",[`새 GitHub 이슈 #${issue.number} (${issue.url}), 작성자 ${issue.author}: ${issue.title}`,"",
      issue.body.length>3000 ? issue.body.slice(0,3000)+" …" : issue.body,"",
      "1. 결함, 개선 요청, 질문 중 무엇인지 분류하세요.",
      "2. 수정이 필요하면 dev에서 작업 브랜치를 만들어 구현하고(일이 크면 팀원에게 맡기고), 본문에 `Closes #"+issue.number+"`를 넣은 PR을 dev 대상으로 올리게 하세요. Windows 검사가 통과하면 Agent-One이 dev에 병합하고 주 1회 묶어 출시합니다. 봇이 멈추는 급한 결함만 main 대상으로 올리고 `release:now` 라벨을 붙입니다(검수·양 OS 검사 뒤 바로 출시).",
      "3. 진행 상황과 결과를 이 이슈에 답글로 남기세요. 수정이 필요 없으면 이유를 답글로 남기고 이슈를 닫으세요.",
      "4. 다른 담당자의 구현 PR을 기다리기만 하면 그 사실을 이슈에 답글로 남기고 이 일의 Item을 닫으세요. 진행 중이나 대기로 두지 않습니다. 그 PR이 올라오면 Agent-One이 맡아 검수를 다시 맡깁니다.",repoLine].join("\n"),issue.number);
  }

  // 출시와 main→dev 동기화는 그 OS의 서명 담당 계정 PC만 한다.
  if (me===undefined || me===RELEASERS[side]) {
    // main에 들어간 출시·급한 수정을 dev에도 넣는다. dev에 새 변경이 없으면 빨리 감기로 맞춰 미출시 변경 수(ahead)를 0으로 둔다.
    if (snapshot.dev?.behind>0 && !woken[`sync:${snapshot.main}`]) actions.push({type:"sync_dev",main:snapshot.main,fastForward:snapshot.dev.ahead===0});
    actions.push(...decideRelease(snapshot,state,{side,now}));
  }
  return {paused:null,actions};
}

// dev의 가장 오래된 미출시 변경이 일주일 기다렸으면 dev를 묶어 출시(직전 출시와 1시간 간격), release:now와 main에 바로 들어간 급한 수정은 즉시 출시. 출시 PR도 일반 PR과 같은 검수와 검사를 거친다.
const RELEASE_RETRY_AFTER=60*60_000;
// 출시 PR은 보통 Windows가 만들고, 병합되면 두 OS가 각자 그 커밋으로 자기 판을 서명해 게시한다.
export function decideRelease(snapshot,state,{side,now}) {
  const current=state.release;
  if (current?.stage==="pr") {
    const merged=snapshot.merged.find(pr=>pr.number===current.pr);
    if (merged?.commit) return [{type:"release_publish",version:current.version,commit:merged.commit,pr:current.pr,main:snapshot.main}];
    if (!snapshot.pulls.some(pr=>pr.number===current.pr)) return [{type:"release_abandon",reason:`출시 PR #${current.pr}가 병합되지 않고 닫혔습니다`}];
    return [];
  }
  if (current?.stage==="publish") return [{type:"release_publish",version:current.version,commit:current.commit,pr:current.pr,main:snapshot.main}];
  // 같은 번호는 두 OS 모두 같은 커밋이어야 한다. 실패한 출시는 한 시간 뒤나 main이 바뀌면(환경이나 키를 고쳤을 수 있으므로) 같은 커밋으로 한 번 더 시도하고,
  // 또 실패하면 그 번호를 건너뛴다. 코드 수정은 다음 출시 PR의 새 번호로 두 OS가 함께 낸다.
  if (current?.stage==="failed") {
    // main은 출시 PR로만 바뀌므로 main이 그대로여도 한 시간 뒤에는 다음 단계로 간다. 그러지 않으면 일시적인 검사 실패 하나로 출시가 계속 멈춘다.
    if ((current.main ?? current.commit)===snapshot.main && !(now-current.at>=RELEASE_RETRY_AFTER)) return [];
    if (current.retried) return [{type:"release_skip",version:current.version,pr:current.pr}];
    return [{type:"release_publish",version:current.version,commit:current.commit,pr:current.pr,retry:true,main:snapshot.main}];
  }
  // 앞선 확인이 출시 PR을 만들고 기록하기 전에 끊겼으면 그 PR을 이어받아 중복을 만들지 않는다.
  const open=snapshot.pulls.find(pr=>allowed(pr.author) && RELEASE_TITLE.test(pr.title));
  if (open) return [{type:"release_adopt",pr:open.number,version:open.title.match(RELEASE_TITLE)[1]}];
  const last=lastRelease(snapshot.releases,side);
  // 다른 PC가 만든 출시 PR이 병합됐는데 이 OS의 판이 아직 없으면 같은 커밋으로 이 OS의 판을 낸다.
  const follow=snapshot.merged.filter(pr=>allowed(pr.author) && RELEASE_TITLE.test(pr.title) && pr.commit).sort((a,b)=>b.mergedAt-a.mergedAt)[0];
  if (follow) {
    const version=follow.title.match(RELEASE_TITLE)[1];
    const newer=!last || compare(versionOf(`agent-one-v${version}`),versionOf(last.tag))>0;
    if (newer && !(state.skipped||[]).includes(version) && !snapshot.releases.some(r=>r.tag===tagFor(side,version) && !r.draft))
      return [{type:"release_publish",version,commit:follow.commit,pr:follow.number,main:snapshot.main}];
  }
  if (!last) return [];
  // 태그 커밋보다 뒤에 병합된 PR만 새 변경이다. 게시 시각으로 세면 늦게 게시한 판이 그 사이 병합을 가린다.
  const since=last.commitAt ?? last.publishedAt;
  const fresh=snapshot.merged.filter(pr=>pr.mergedAt>since && !pr.labels.includes(LABELS.release) && !RELEASE_TITLE.test(pr.title));
  // main에 바로 병합된 PR은 급한 수정이므로 바로 낸다. 그 출시는 main에서 만들어 dev에 쌓인 미검수 변경이 섞이지 않는다.
  // 변경 기록이 없어 출시할 것이 없던 급한 수정(문서·CI 등)은 다시 세지 않는다. 세면 dev 출시가 계속 막힌다.
  const hotfixes=fresh.filter(pr=>(pr.base ?? "main")==="main" && pr.mergedAt>(state.hotfixHandledAt||0));
  // dev의 미출시 변경은 main...dev 비교로 센다. main을 아직 dev에 넣지 못했으면(behind) 동기화가 끝난 뒤 낸다.
  const devReady=snapshot.dev?.ahead>0 && snapshot.dev.behind===0;
  const devChanges=fresh.filter(pr=>pr.base===DEV);
  const changes=hotfixes.length ? hotfixes : devReady ? devChanges : [];
  if (!changes.length && !devReady) return [];
  // Mac은 Windows가 출시 PR을 만들 시간을 준다. 가장 늦은 변경이 병합되고 한 시간이 지나도 출시 PR이 없을 때만 직접 만든다.
  const latest=changes.length ? Math.max(...changes.map(pr=>pr.mergedAt)) : since;
  if (side!=="windows" && now-latest<TAKEOVER_AFTER) return [];
  // Mac은 Windows보다 한 시간 늦게 같은 조건을 본다.
  const at=side==="windows" ? now : now-TAKEOVER_AFTER;
  // 열린 PR의 release:now는 그 PR이 병합된 뒤에 센다. 먼저 내면 그 수정이 빠진 판이 나간다.
  const urgent=[...changes,...snapshot.issues].filter(x=>allowed(x.author) && x.labels.includes(LABELS.now)).map(x=>x.number);
  const retryUrgent=(hotfixes.length || urgent.length) && now-(state.lastReleaseCheck||0)>=URGENT_RETRY;
  // dev 묶음은 가장 오래된 미출시 변경이 일주일 기다렸으면 낸다. 최근 병합 목록(30개)에 다 보이지 않을 수 있으므로
  // 이 PC가 dev가 main보다 앞선 것을 처음 본 시각(devPendingSince)과 보이는 dev 병합 중 이른 쪽부터 센다.
  // 출시 PR을 검수하는 사이 dev에 병합이 생기면 출시 뒤에도 ahead가 0이 되지 않으므로, 이 PC가 마지막으로 dev 묶음 출시 PR을 만든 시각(devCutAt)보다
  // 이른 시작 시각은 쓰지 않는다. 급한 수정 출시는 dev를 내지 않으므로 이 시계를 되돌리지 않는다.
  // 다른 PC가 만든 묶음 출시도 보이도록 GitHub의 release:dev 라벨이 붙은 출시 PR 병합 시각도 함께 본다(tick이 devCutAt에 저장한다).
  const cut=Math.max(state.devCutAt||0,...devBundles(snapshot));
  const oldest=Math.min(Math.max(state.devPendingSince ?? now,cut),...devChanges.filter(pr=>pr.mergedAt>cut).map(pr=>pr.mergedAt));
  const due=!hotfixes.length && at-last.publishedAt>=RELEASE_GAP && now-(state.lastReleaseCheck||0)>=RELEASE_GAP && at-oldest>=DEV_RELEASE_WAIT;
  if (!retryUrgent && !due) return [];
  return [{type:"release_prepare",version:nextVersion(snapshot.releases),from:hotfixes.length ? "main" : DEV,changes:changes.map(pr=>pr.number),urgent}];
}

// 병합된 dev 묶음 출시 PR의 병합 시각들.
const devBundles=snapshot=>snapshot.merged.filter(pr=>allowed(pr.author) && (pr.base ?? "main")==="main" && pr.labels.includes(LABELS.dev) && RELEASE_TITLE.test(pr.title)).map(pr=>pr.mergedAt);

export const initialState=now=>({since:now,wakes:{},claims:{},release:null,queue:[]});

export function readState(path,now) {
  if (!existsSync(path)) return initialState(now);
  const state=JSON.parse(readFileSync(path,"utf8").replace(/^﻿/u,""));
  return {...initialState(now),...state};
}

export function saveState(path,state) {
  mkdirSync(dirname(path),{recursive:true});
  const temporary=`${path}.${process.pid}.tmp`;
  writeFileSync(temporary,JSON.stringify(state,null,2));
  renameSync(temporary,path);
}

const json=raw=>{
  const reply=JSON.parse(raw);
  if (reply && reply.ok===false) throw new Error(reply.error?.message || "Orca refused the request");
  return reply?.result ?? reply;
};

// 알림 봇(botId, 보통 Sonnet 개발 PM)의 "Agent-One GitHub 자동 처리" 대화로 보낸다. 비서의 무거운 문맥을 알림마다 다시 읽지 않게 하려는 것이다.
// 대화가 없으면 openerId 봇(보통 비서)의 Home Chat에 한 번 열어 달라고 하고 메시지는 줄에 둔다.
export function deliverWakes(state,{orca,botId,openerId=botId,run,dir,now}) {
  if (!state.queue.length) return state;
  const chats=json(run(orca,["bot","chats","--bot",botId,"--json"])).chats||[];
  // Orca는 다른 봇이 연 대화 제목 앞에 "보낸 봇 이름: "을 붙이므로 끝부분으로 찾는다.
  const open=chats.filter(chat=>!chat.closed && (chat.title===SUBJECT || String(chat.title||"").endsWith(`: ${SUBJECT}`)));
  const chat=open.find(c=>c.id===state.chat) || open.sort((a,b)=>(b.lastActivityAt||0)-(a.lastActivityAt||0))[0];
  if (!chat) {
    if (state.requested && now-state.requested<24*3600_000) return state;
    // 알림 봇이 자기 Home Chat에서 직접 열면 Orca가 제목 앞에 다른 봇 이름을 붙이지 않는다. Home Chat이 없을 때만 여는 봇에게 맡긴다.
    const own=chats.find(c=>c.home && !c.closed);
    const openers=own || openerId===botId ? chats : json(run(orca,["bot","chats","--bot",openerId,"--json"])).chats||[];
    const home=own || openers.find(c=>c.home && !c.closed);
    if (!home) throw new Error("The bot that opens the alert chat has no open Home Chat");
    const file=join(dir,"autopilot-open.md");
    if (file.includes("'")) throw new Error("The handoff file path cannot be quoted");
    writeFileSync(file,[`이 대화는 "${SUBJECT}" 전용입니다. Agent-One이 GitHub에서 판단이 필요한 일이 생길 때 여기로 알립니다.`,
      "알림마다 적힌 단계를 진행하고, 승인이나 병합은 Agent-One이 확인하니 직접 병합하지 마세요."].join("\n"));
    run(orca,["agent","send",`orca_session_id:${home.id}`,[
      `Agent-One GitHub 자동 처리를 위해 "${SUBJECT}" 대화를 새로 열어 주세요. 이미 그 이름의 대화가 있으면 실행하지 마세요.`,"",
      `orca orchestration send --to bot:${botId} --chat new --type handoff --subject '${SUBJECT}' --body-file '${file}'`].join("\n"),"--json"]);
    return {...state,requested:now};
  }
  const queue=[...state.queue];
  // 보내지 못한 알림은 줄에 남겨 다음 확인 때 다시 보낸다.
  while (queue.length) {
    const item=queue[0];
    try { json(run(orca,["agent","send",`orca_session_id:${chat.id}`,`[GitHub ${item.kind} #${item.target}]\n${item.text}`,"--json"])); }
    catch { break; }
    queue.shift();
  }
  return {...state,chat:chat.id,requested:null,queue};
}

const ghJson=(run,gh,args)=>JSON.parse(run(gh,args)||"null");

// failures는 실행 번호별 연속 조회 실패 횟수이고 제자리에서 갱신한다.
export function readSnapshot({gh,run,failures={}}) {
  const [owner,name]=REPO.split("/");
  const raw=ghJson(run,gh,["api","graphql","-f",`query=${SNAPSHOT_QUERY}`,"-F",`owner=${owner}`,"-F",`name=${name}`]);
  // 취소된 검사는 GraphQL만으로 러너를 잡았는지 알 수 없어 실행마다 jobs(REST)를 읽어 가른다. 조회가 실패한 실행은 연속 JOBS_FAIL_LIMIT번째까지 값을 비워 대기하고, 그 뒤에는 "unreadable"로 실패 처리한다.
  const ids=new Set();
  for (const node of raw?.data?.repository?.open?.nodes||[])
    for (const context of node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes||[])
      if (context.__typename==="CheckRun" && context.conclusion==="CANCELLED" && runIdOf(context)) ids.add(runIdOf(context));
  const jobs={};
  for (const id of ids) {
    try {
      const cancelled=(ghJson(run,gh,["api",`repos/${REPO}/actions/runs/${id}/jobs?per_page=100`])?.jobs||[]).filter(job=>job.conclusion==="cancelled");
      // 조회는 됐는데 취소된 작업이 없으면(다른 결론뿐이거나 첫 쪽 밖) 러너를 못 잡았다고 확인할 수 없으므로 진행된 것으로 보고 한 번 알린다.
      jobs[id]=cancelled.length && cancelled.every(job=>!job.runner_name && !(job.steps||[]).length) ? "idle" : "progressed";
      delete failures[id];
    } catch {
      failures[id]=(failures[id]||0)+1;
      if (failures[id]>=JOBS_FAIL_LIMIT) jobs[id]="unreadable";
    }
  }
  for (const id of Object.keys(failures)) if (!ids.has(id)) delete failures[id];
  // dev 브랜치가 없거나(전환 전) 비교를 읽지 못하면 dev 동기화와 묶음 출시를 이번에는 건너뛴다.
  let dev=null;
  try {
    const compared=ghJson(run,gh,["api",`repos/${REPO}/compare/main...${DEV}`,"--jq","{ahead:.ahead_by,behind:.behind_by}"]);
    if (Number.isInteger(compared?.ahead) && Number.isInteger(compared?.behind)) dev=compared;
  } catch { /* no dev branch yet */ }
  return normalize(raw,jobs,dev);
}

// 출시 PR을 만든다. 변경 기록이 비어 있으면 사용자에게 보일 변경이 없으므로 출시하지 않는다.
export function prepareRelease(action,{git,gh,node,run,dir,side="windows"}) {
  const repo=join(dir,"repo");
  if (!existsSync(join(repo,".git"))) run(git,["clone","--quiet",`https://github.com/${REPO}.git`,repo]);
  const inRepo=args=>run(git,["-C",repo,...args]);
  // 묶음 출시는 dev에서, 급한 수정 출시는 main에서 만든다.
  const from=action.from===DEV ? DEV : "main";
  inRepo(["fetch","--quiet","origin",from]);
  const branch=`auto/release-v${action.version}-${Date.now()}`;
  inRepo(["checkout","--quiet","-B",branch,`origin/${from}`]);
  const notes=join(dir,`release-notes-${action.version}.md`);
  try { run(node,[join(repo,"release","changelog.mjs"),"release",action.version,"--notes",notes],{cwd:repo}); }
  catch (error) {
    if (/변경이 없습니다/u.test(String(error.stderr||error.message))) return {state:"nothing_to_release"};
    throw error;
  }
  inRepo(["add","-A","--","CHANGELOG.md","README.md","changes"]);
  const login=RELEASERS[side];
  inRepo(["-c",`user.name=${login}`,"-c",`user.email=${login}@users.noreply.github.com`,"commit","--quiet","-m",
    `v${action.version} 변경 기록 확정\n\nAgent-One 자동 출시가 만든 커밋입니다.`]);
  inRepo(["push","--quiet","-u","origin",branch]);
  // 최근 병합 목록(30개)에는 묶음 전체가 보이지 않으므로 dev 묶음의 PR 번호는 git 기록에서도 읽는다. 일반 병합과 squash 병합 제목을 본다.
  let included=action.changes;
  if (from===DEV) {
    inRepo(["fetch","--quiet","origin","main"]);
    const subjects=String(inRepo(["log","--format=%s",`origin/main..origin/${DEV}`])||"").split(/\r?\n/u);
    const found=subjects.map(line=>line.match(/^Merge pull request #(\d+) |\(#(\d+)\)$/u)).filter(Boolean).map(match=>Number(match[1]||match[2]));
    included=[...new Set([...action.changes,...found])].sort((a,b)=>a-b);
  }
  const body=[`Agent-One 자동 출시가 만든 v${action.version} 변경 기록입니다.`,"",
    `포함한 PR: ${included.map(n=>"#"+n).join(", ")}`,
    from===DEV ? "dev에 쌓인 변경을 main으로 묶어 내는 출시입니다. 독립 검수는 이 PR의 전체 변경을 봅니다." : "main에 바로 들어간 급한 수정을 내는 출시입니다.",
    action.urgent.length ? `release:now 요청: ${action.urgent.map(n=>"#"+n).join(", ")}` : from===DEV ? "주 1회 묶음 출시입니다." : "","",
    "검수와 양 OS 검사가 통과하면 Agent-One이 병합합니다. 병합 커밋으로 Windows와 Mac이 각자 자기 판을 확인하고 서명해 게시합니다. 서로 게시를 요청하지 않습니다."].join("\n");
  // 라벨은 만들 때 함께 붙인다. 따로 붙이다 끊기면 이어받은 PR에 release:dev가 없어 두 PC의 주간 시계가 어긋난다.
  const labels=from===DEV ? `${LABELS.release},${LABELS.dev}` : LABELS.release;
  const url=run(gh,["pr","create","--repo",REPO,"--base","main","--head",branch,"--title",`v${action.version} 변경 기록 확정`,"--body",body,"--label",labels]).trim();
  const pr=Number(url.match(/\/pull\/(\d+)/u)?.[1]);
  if (!pr) throw new Error("Release PR number is unknown");
  return {state:"pr",pr,branch,notes};
}

const label=(gh,run,name,color,description)=>{
  try { run(gh,["label","create",name,"--repo",REPO,"--color",color,"--description",description]); } catch { /* already exists */ }
};

export function ensureLabels({gh,run}) {
  label(gh,run,LABELS.paused,"b60205","Agent-One 자동 처리를 양쪽 PC 모두 멈춥니다");
  label(gh,run,LABELS.release,"5319e7","Agent-One 자동 출시가 만든 변경 기록 PR");
  label(gh,run,LABELS.now,"0e8a16","다음 확인 때 바로 출시합니다");
  label(gh,run,LABELS.skip,"cccccc","Agent-One 자동 처리에서 제외합니다");
  label(gh,run,LABELS.dev,"1d76db","dev를 묶어 낸 출시 PR입니다");
  label(gh,run,LABELS.owner,"d93f0b","소유자가 승인한 자기 개선 변경입니다");
}

// 출시를 GitHub 게시판(Discussions)에 알릴 분류를 고른다. "업데이트 소식"이 있으면 그것, 없으면 기본 Announcements다.
// 같은 번호의 다른 OS 판이 이미 글을 올렸으면 null을 돌려 판본마다 글이 하나만 생기게 한다. 초안을 게시할 때 이 분류로 글이 열린다.
export const ANNOUNCE_CATEGORIES=["업데이트 소식","Announcements"];
export function announceCategory({gh,run,version}) {
  const [owner,name]=REPO.split("/");
  const repository=JSON.parse(run(gh,["api","graphql","-f",`query=query{repository(owner:"${owner}",name:"${name}"){hasDiscussionsEnabled discussionCategories(first:50){nodes{name}}}}`]))
    .data.repository;
  if (!repository.hasDiscussionsEnabled) return null;
  const category=ANNOUNCE_CATEGORIES.find(wanted=>repository.discussionCategories.nodes.some(node=>node.name===wanted));
  if (!category) return null;
  for (const sibling of [`agent-one-v${version}`,`agent-one-windows-x64-v${version}`,`agent-one-macos-arm64-v${version}`]) {
    let url="";
    try { url=run(gh,["api",`repos/${REPO}/releases/tags/${sibling}`,"--jq",".discussion_url // \"\""]).trim(); } catch { continue; }
    if (url) return null;
  }
  return category;
}

// 계획을 실행한다. 한 단계가 실패하면 그 단계를 기록하고 다음 단계로 넘어가며, 같은 실패를 실행마다 반복하지 않는다.
export function apply(plan,state,ctx) {
  const {gh,run,now,publish}=ctx;
  const results=[];
  let next={...state,wakes:{...state.wakes},claims:{...state.claims},queue:[...state.queue]};
  const fail=(action,error)=>results.push({type:action.type,target:action.target,error:String(error?.message||error).slice(0,500)});
  for (const action of plan.actions) {
    try {
      if (action.type==="comment") {
        run(gh,["issue","comment",String(action.target),"--repo",REPO,"--body",action.body]);
        if (action.claim) next.claims[action.target]=now;
      }
      else if (action.type==="wake") { next.wakes[action.key]=now; next.queue.push({kind:action.kind,target:action.target,text:action.text}); }
      else if (action.type==="rerun") {
        // 같은 실행은 최소 30분 간격으로 세 번까지만 다시 돌린다. 세 번 뒤에도 취소되면 decide가 PM을 한 번 깨운다.
        // 횟수는 gh 호출이 성공한 뒤에만 올린다. 요청이 실패한 실행은 다음 틱에 다시 시도하고 실패는 결과에 남는다.
        let ran=0;
        for (const id of action.runs) {
          const key=`rerun:${id}`, [count=0,at=0]=next.wakes[key]||[];
          if (count>=RERUN_LIMIT || now-at<RERUN_GAP) continue;
          run(gh,["api","-X","POST",`repos/${REPO}/actions/runs/${id}/rerun-failed-jobs`]);
          next.wakes[key]=[count+1,now];
          ran++;
        }
        if (!ran) continue;
      }
      else if (action.type==="merge") {
        const key=`merge:${action.target}:${action.head}`;
        const earlier=next.wakes[key];
        if (earlier && now-earlier<MERGE_RETRY) continue;
        try { run(gh,["pr","merge",String(action.target),"--repo",REPO,"--merge","--match-head-commit",action.head]); }
        catch (error) {
          next.wakes[key]=now;
          if (!earlier) next.queue.push({kind:"merge_failed",target:action.target,text:`PR #${action.target} head ${action.head} 병합이 실패했습니다: ${String(error.stderr||error.message).slice(0,400)}\n원인을 확인해 고치세요. 새 커밋이 올라오면 다시 시도합니다.`});
          throw error;
        }
        // 병합된 브랜치는 코드가 main에 있으므로 지운다. 지우지 못해도 병합은 끝났으니 다음 일로 넘어간다(PR 화면에서 되살릴 수 있다).
        if (action.branch && !["main",DEV].includes(action.branch)) {
          try { run(gh,["api","-X","DELETE",`repos/${REPO}/git/refs/heads/${action.branch}`]); } catch { /* already gone or protected */ }
        }
      } else if (action.type==="sync_dev") {
        // dev가 main의 조상이면 빨리 감기(강제 아님), 아니면 병합 커밋으로 main을 dev에 넣는다. 충돌은 개발 PM에게 main 한 커밋마다 한 번 알린다.
        try {
          if (action.fastForward) run(gh,["api","-X","PATCH",`repos/${REPO}/git/refs/heads/${DEV}`,"-f",`sha=${action.main}`,"-F","force=false"]);
          else run(gh,["api","-X","POST",`repos/${REPO}/merges`,"-f",`base=${DEV}`,"-f","head=main","-f",`commit_message=main을 dev에 병합 (Agent-One 자동 동기화)`]);
        } catch (error) {
          const reason=String(error.stderr||error.message);
          if (/409|conflict/iu.test(reason)) {
            // 충돌은 같은 main으로 다시 시도하지 않는다(decide가 건너뛴다).
            if (!next.wakes[`sync:${action.main}`]) {
              next.wakes[`sync:${action.main}`]=now;
              next.queue.push({kind:"dev_conflict",target:0,text:[`main(${action.main})을 dev에 자동으로 병합하다 충돌했습니다.`,
                "dev에서 작업 브랜치를 만들어 origin/main을 병합하고 충돌을 푼 뒤 dev 대상 PR로 올리세요. 강제 푸시는 하지 않습니다. 충돌이 풀릴 때까지 dev 묶음 출시는 미뤄집니다."].join("\n")});
            }
          } else if (!next.wakes[`syncfail:${action.main}`]) {
            // 권한·보호 규칙 같은 다른 실패는 다음 확인에 다시 시도하되, main 커밋마다 한 번 알린다.
            next.wakes[`syncfail:${action.main}`]=now;
            next.queue.push({kind:"dev_sync_failed",target:0,text:`main(${action.main})을 dev에 넣지 못했습니다: ${reason.slice(0,300)}\n권한이나 dev 보호 규칙을 확인하세요. 넣을 때까지 dev 묶음 출시는 미뤄지고, Agent-One이 다음 확인 때 다시 시도합니다.`});
          }
          throw error;
        }
      } else if (action.type==="release_prepare") {
        next.lastReleaseCheck=now;
        const prepared=prepareRelease(action,ctx);
        if (prepared.state==="nothing_to_release" && action.from!==DEV) next.hotfixHandledAt=now;
        if (prepared.state==="pr" && action.from===DEV) next.devCutAt=now;
        if (prepared.state==="pr") next.release={stage:"pr",version:action.version,pr:prepared.pr,notes:prepared.notes,urgent:action.urgent,at:now};
      } else if (action.type==="release_adopt") {
        next.release={stage:"pr",version:action.version,pr:action.pr,urgent:[],at:now};
      } else if (action.type==="release_skip") {
        next.skipped=[...(state.skipped||[]),action.version].slice(-20);
        next.release=null;
        next.queue.push({kind:"release_failed",target:action.pr||0,text:`v${action.version}을 같은 커밋으로 다시 시도했지만 또 실패해 이 번호는 건너뜁니다. 고친 내용은 다음 출시 PR의 새 번호로 두 OS가 함께 냅니다.`});
      } else if (action.type==="release_abandon") {
        next.queue.push({kind:"release_failed",target:state.release.pr,text:`${action.reason}. 다음 출시 시점에 새 출시 PR을 만듭니다.`});
        next.release=null;
      } else if (action.type==="release_publish") {
        // 게시판 확인이 실패해도 출시는 막지 않는다.
        let discussion=null;
        try { discussion=announceCategory({gh,run,version:action.version}); } catch { /* best effort */ }
        const result=publish({...action,notes:state.release?.notes,discussion});
        if (result.state==="waiting") next.release={...state.release,stage:"publish",version:action.version,commit:action.commit,pr:action.pr};
        else if (result.state==="published") {
          for (const number of state.release?.urgent||[]) {
            try { run(gh,["issue","edit",String(number),"--repo",REPO,"--remove-label",LABELS.now]); } catch { /* label already removed */ }
            try { run(gh,["issue","comment",String(number),"--repo",REPO,"--body",`${result.url} 로 게시했습니다. 설치는 각 PC의 자동 업데이트가 작업 중인 봇이 없을 때 합니다.`]); } catch { /* best effort */ }
          }
          next.release=null; next.lastReleasedAt=now; next.lastReleaseCheck=now;
        }
      }
      results.push({type:action.type,target:action.target,ok:true});
    } catch (error) {
      if (action.type==="release_prepare") {
        // 출시 PR을 만들지 못했으면 게시 단계로 넘기지 않는다. 다음 출시 시점에 처음부터 다시 만든다.
        const reason=String(error?.stderr||error?.message||error).slice(0,500);
        next.release=null;
        next.queue.push({kind:"release_failed",target:0,text:`v${action.version} 출시 PR을 만들지 못했습니다: ${reason}\n다음 출시 시점에 다시 시도합니다.`});
      } else if (action.type==="release_publish") {
        const reason=String(error?.stderr||error?.message||error).slice(0,500);
        next.release={...(state.release||{}),stage:"failed",version:action.version,commit:action.commit||state.release?.commit,pr:action.pr,main:action.main,retried:!!action.retry,reason,at:now};
        next.queue.push({kind:"release_failed",target:action.pr||0,text:`v${action.version} 자동 출시가 멈췄습니다: ${reason}\n${action.retry ? "다시 시도해도 실패했으므로 한 시간 뒤나 main이 바뀌면 이 번호를 건너뛰고, 고친 내용은 다음 번호로 냅니다." : "한 시간 뒤나 main이 바뀌면 같은 커밋으로 한 번 더 시도합니다. 코드를 고쳐야 하면 고친 PR이 다음 번호로 두 OS에 함께 나갑니다."} 실패를 무시하고 게시하지 마세요.`});
      }
      fail(action,error);
    }
  }
  return {state:next,results};
}

// 승인받은 커밋에 main을 손대지 않고 병합만 한 커밋은 검수할 내용이 같으므로 승인을 이어받는다.
// 충돌을 풀려고 main을 병합할 때마다 다시 검수받느라 그사이 main이 또 바뀌어 줄이 계속 도는 것을 막는다.
// 같은 두 부모를 이 PC에서 다시 병합해 충돌 없이 똑같은 결과가 나올 때만 인정한다. 손으로 푼 충돌이나 다른 변경이 섞이면 다시 검수한다.
export function carriedApprovals(snapshot,{git,run,dir}) {
  const candidates=snapshot.pulls.filter(pr=>!pr.draft && !pr.fork && pr.base==="main").map(pr=>{
    const verdicts=pr.comments.filter(c=>allowed(c.author) && (c.body.match(REVIEW_ALL)||[]).length===1).map(c=>c.body.match(REVIEW)).filter(Boolean);
    const last=verdicts.at(-1);
    return {pr,approved:last?.[1]==="APPROVE" && last[2]!==pr.head ? last[2] : null};
  }).filter(x=>x.approved);
  if (!candidates.length || !git) return {};
  const repo=join(dir,"repo");
  const inRepo=args=>run(git,["-C",repo,...args]).trim();
  if (!existsSync(join(repo,".git"))) run(git,["clone","--quiet",`https://github.com/${REPO}.git`,repo]);
  inRepo(["fetch","--quiet","origin","main"]);
  const carried={};
  for (const {pr,approved} of candidates) {
    try {
      inRepo(["fetch","--quiet","origin",`+refs/pull/${pr.number}/head:refs/agent-one/pr-${pr.number}`]);
      let commit=inRepo(["rev-parse",`refs/agent-one/pr-${pr.number}`]);
      if (commit!==pr.head) continue;
      for (let step=0; step<10 && commit!==approved; step++) {
        const parents=inRepo(["rev-list","--parents","-n","1",commit]).split(" ").slice(1);
        if (parents.length!==2) break;
        const [branch,main]=parents;
        inRepo(["merge-base","--is-ancestor",main,"origin/main"]);
        const replay=inRepo(["merge-tree","--write-tree",branch,main]).split("\n")[0];
        if (replay!==inRepo(["rev-parse",`${commit}^{tree}`])) break;
        commit=branch;
      }
      if (commit===approved) carried[pr.number]=approved;
    } catch { /* 확인하지 못하면 이어받지 않고 다시 검수한다 */ }
  }
  return carried;
}

// PC가 바쁘면 GitHub 연결을 맺다가 끊긴다. 요청이 보내지기 전의 실패만 골라 두 번 더 시도하므로 댓글이나 병합이 겹치지 않는다.
const NOT_SENT=/TLS handshake timeout|dial tcp|no such host/iu;
export function retryConnect(run,gh,sleep=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)) {
  return (file,args,options)=>{
    for (let attempt=1;;attempt++) {
      try { return run(file,args,options); }
      catch (error) {
        if (file!==gh || attempt===3 || !NOT_SENT.test(String(error.stderr||error.message))) throw error;
        sleep(5000);
      }
    }
  };
}

const hasWaitingPull=({gh,run})=>Number(run(gh,["api",`repos/${REPO}/pulls?state=open&per_page=100`,"--jq","map(select(.draft|not))|length"]))>0;

// 한 번 확인한다. 실행 파일과 명령 실행기는 밖에서 받는다.
export function tick(ctx) {
  const {statePath,side,now=Date.now(),run,gh}=ctx;
  let state=readState(statePath,now);
  const busy=["pr","publish"].includes(state.release?.stage) || state.queue.length>0 || state.active===true;
  // 검사나 병합을 기다리는 PR이 있는지는 가벼운 조회 한 번으로 본다. 없을 때만 이번 확인을 건너뛴다.
  if (!busy && Number.isFinite(state.lastRun) && now-state.lastRun<CHECK_EVERY && !hasWaitingPull({gh,run})) return {skipped:true};
  const failures={...(state.jobFailures||{})};
  const snapshot=readSnapshot({gh,run,failures});
  state.jobFailures=failures;
  // 이 PC의 GitHub 계정. 같은 OS의 다른 담당자 PC와 일을 나누는 데 쓴다.
  const me=ctx.me ?? run(gh,["api","user","--jq",".login"]).trim();
  if (!me) throw new Error("GitHub login is unknown");
  // 라벨이 늘면 LABELS_VERSION을 올린다. 이미 돌던 PC도 새 라벨(release:dev)을 한 번 만든다. 없으면 출시 PR 생성이 실패한다.
  if (state.labels!==LABELS_VERSION) { ensureLabels({gh,run}); state.labels=LABELS_VERSION; }
  // dev가 main보다 앞서기 시작한 시각. 묶음 출시의 일주일을 여기서부터 센다. 비교를 읽지 못하면 그대로 둔다.
  if (snapshot.dev) state.devPendingSince=snapshot.dev.ahead>0 ? state.devPendingSince ?? now : undefined;
  // 다른 PC가 낸 묶음 출시 시각도 저장해 둔다. 최근 병합 목록(30개)에서 빠져도 주간 시계의 하한이 남는다.
  const bundled=Math.max(state.devCutAt||0,...devBundles(snapshot));
  if (bundled) state.devCutAt=bundled;
  const carried=ctx.git ? carriedApprovals(snapshot,{...ctx,dir:dirname(statePath)}) : {};
  for (const pr of snapshot.pulls) if (carried[pr.number]) pr.carriedApproval=carried[pr.number];
  const plan=decide(snapshot,state,{side,now,repoPath:ctx.repoPath,me});
  const applied=apply(plan,state,{...ctx,now,dir:dirname(statePath)});
  // 설치된 Orca에 기다리던 기능이 생겼으면 고칠 이슈를 한 번 연다. Orca를 알 수 없으면 건너뛴다.
  // 감시에서 예외가 나도 이번 확인의 상태는 저장해야 하므로 여기서 막는다.
  if (ctx.orca) {
    try {
      const watched=openFeatureIssues({run,gh,repo:REPO,orca:ctx.orca,state:applied.state,issues:snapshot.issues,now});
      applied.state=watched.state;
      applied.results.push(...watched.results);
    } catch (error) {
      // 결과에 넣지 않는다. 넣으면 active가 켜져 20분 간격이 풀리고 오류가 이어지는 동안 매번 GitHub를 읽는다.
      console.error("orca feature watch failed: "+String(error?.message||error).slice(0,300));
    }
  }
  // 비서에게 보내지 못한 알림이 끝없이 쌓이지 않게 최근 것만 남긴다.
  state={...applied.state,lastRun:now,active:applied.results.length>0,paused:plan.paused,queue:applied.state.queue.slice(-50)};
  saveState(statePath,state);
  if (ctx.botId) {
    state=deliverWakes(state,{...ctx,dir:dirname(statePath),now});
    saveState(statePath,state);
  }
  return {paused:plan.paused,actions:applied.results,queued:state.queue.length,release:state.release};
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url))===realpathSync(process.argv[1])) {
  // 사용법: node github-autopilot.mjs <상태 파일> <windows|mac> <gh> <orca> <알림 봇 ID[,여는 봇 ID]> <git> [작업 저장소 경로]
  // 봇 ID 자리는 "알림 봇 ID,대화를 열어 줄 봇 ID"처럼 둘을 쉼표로 줄 수 있다. 하나만 주면 그 봇이 직접 연다.
  const [statePath,side,gh,orca,bots,git,repoPath]=process.argv.slice(2);
  const [botId,openerId]=String(bots||"").split(",").map(id=>/^[0-9a-f-]{36}$/u.test(id) ? id : null);
  try {
    if (!statePath || !["windows","mac"].includes(side) || !gh || !orca || !git) throw new Error("Usage: github-autopilot.mjs <state> <windows|mac> <gh> <orca> <bot id> <git> [repo]");
    const run=retryConnect((file,args,options={})=>execFileSync(file,args,{encoding:"utf8",timeout:10*60_000,maxBuffer:64*1024*1024,stdio:["ignore","pipe","pipe"],...options}),gh);
    const here=dirname(fileURLToPath(import.meta.url));
    const publish=action=>{
      const settings=JSON.parse(readFileSync(join(dirname(statePath),"settings.json"),"utf8").replace(/^﻿/u,""));
      if (side==="mac") {
        // Mac은 자기 키로 Mac 전용판을 낸다. 키 경로는 업데이트 설정의 macReleaseKey(공개키 파일)다.
        const raw=run(process.execPath,[join(here,"..","..","release","autopilot-publish-macos.mjs"),"--version",action.version,"--commit",action.commit,
          "--work-root",join(dirname(statePath),"autopilot-release"),"--gh",gh,"--ssh-keygen",settings.sshKeygen||"/usr/bin/ssh-keygen",
          "--key",settings.macReleaseKey||"",...(action.notes ? ["--notes",action.notes] : []),...(action.discussion ? ["--discussion-category",action.discussion] : [])],{timeout:50*60_000});
        return JSON.parse(raw.trim().split(/\r?\n/u).at(-1));
      }
      const script=join(here,"..","..","release","autopilot-publish-windows.ps1");
      const raw=run(process.env.AGENT_ONE_PWSH||"pwsh",["-NoProfile","-NonInteractive","-File",script,"-Version",action.version,"-Commit",action.commit,
        "-WorkRoot",join(dirname(statePath),"autopilot-release"),"-Gh",gh,"-SshKeygen",settings.sshKeygen,"-NodePath",settings.node,
        "-OrcaPath",orca,...(action.notes ? ["-NotesFile",action.notes] : []),...(action.discussion ? ["-DiscussionCategory",action.discussion] : [])],{timeout:50*60_000});
      return JSON.parse(raw.trim().split(/\r?\n/u).at(-1));
    };
    const result=tick({statePath,side,gh,orca,botId,openerId:openerId||botId,git,node:process.execPath,run,publish,repoPath});
    process.stdout.write(JSON.stringify(result));
  } catch (error) { process.stderr.write(String(error.stderr||error.message)); process.exitCode=1; }
}
