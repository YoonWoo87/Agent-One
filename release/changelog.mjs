// CHANGELOG.md를 기준으로 README의 최근 업데이트, 출시 노트, PR의 변경 기록 여부를 맞추는 도구.
import {execFileSync} from "node:child_process";
import {existsSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

const root=fileURLToPath(new URL("..",import.meta.url));
export const NEXT="## 다음 버전";
export const START="<!-- recent-updates:start · release/changelog.mjs가 CHANGELOG.md에서 만듭니다. 직접 고치지 마세요. -->";
export const END="<!-- recent-updates:end -->";
const LABEL=/^- \*\*(새 기능|바뀜|고침)\*\* \S/u;
const VERSION=/^## v(\d+\.\d+\.\d+) · (\d{4}-\d{2}-\d{2})(?: · (.+))?$/u;
// 사용자가 느낄 수 있는 변경이 들어가는 경로. 시험과 문서만 바꾼 PR은 기록이 없어도 된다.
const USER_FACING=/^(packages|platform|profiles|skills|contracts)\//u;
const RECENT=3;
// PR마다 changes/ 아래 자기 파일에 변경 기록을 적는다. 같은 줄을 여러 PR이 고치지 않으니 병합할 때마다 서로 충돌하지 않는다.
export const CHANGES="changes";
const fragmentName=/^[^.][^/\\]*\.md$/u;

const lf=text=>text.replace(/\r\n/gu,"\n");

// 버전 절과 다음 버전 절을 읽는다. 다른 ## 절(대시보드, 쓰는 방법)에서 멈춘다.
export function parse(changelog) {
  const lines=lf(changelog).split("\n");
  const sections=[];
  let current=null;
  for (const [index,line] of lines.entries()) {
    if (line.startsWith("## ")) {
      const match=line.match(VERSION);
      current=line===NEXT ? {next:true,heading:index,items:[]} : match ? {version:match[1],date:match[2],scope:match[3]||"",heading:index,items:[]} : null;
      if (current) sections.push(current);
    } else if (current && line.startsWith("- ")) current.items.push(line);
  }
  const next=sections.find(section=>section.next);
  if (!next) throw new Error(`CHANGELOG.md에 "${NEXT}" 절이 없습니다.`);
  const versions=sections.filter(section=>!section.next);
  for (const section of sections) for (const item of section.items)
    if (!LABEL.test(item)) throw new Error(`변경 기록 줄은 **새 기능**, **바뀜**, **고침** 중 하나로 시작해야 합니다: ${item}`);
  for (const section of versions) if (!section.items.length) throw new Error(`v${section.version}에 변경 내용이 없습니다.`);
  if (new Set(versions.map(section=>section.version)).size!==versions.length) throw new Error("같은 버전이 두 번 적혀 있습니다.");
  return {lines,next,versions};
}

// changes/의 파일들에서 변경 기록 줄을 모은다. 파일 이름 순서로 모으고, 줄이 없거나 모양이 틀린 파일은 거절한다.
export function fragments(files) {
  const items=[];
  for (const {name,text} of [...files].sort((a,b)=>a.name<b.name ? -1 : a.name>b.name ? 1 : 0)) {
    const lines=lf(text).split("\n").filter(line=>line.startsWith("- "));
    if (!lines.length) throw new Error(`${CHANGES}/${name}에 변경 기록 줄이 없습니다.`);
    for (const line of lines) if (!LABEL.test(line)) throw new Error(`변경 기록 줄은 **새 기능**, **바뀜**, **고침** 중 하나로 시작해야 합니다: ${CHANGES}/${name}: ${line}`);
    items.push(...lines);
  }
  return items;
}

const title=section=>`v${section.version} · ${section.date}${section.scope ? ` · ${section.scope}` : ""}`;

export function recentBlock(changelog) {
  const {versions}=parse(changelog);
  const parts=versions.slice(0,RECENT).map(section=>[`### ${title(section)}`,"",...section.items].join("\n"));
  return [START,"",...parts.flatMap(part=>[part,""]),"[전체 변경 기록 보기](CHANGELOG.md)","",END].join("\n");
}

export function syncReadme(readme,changelog) {
  const text=lf(readme);
  const start=text.indexOf(START), end=text.indexOf(END);
  if (start<0 || end<start || text.indexOf(START,start+1)>=0) throw new Error("README.md에 최근 업데이트 표시가 한 쌍 있어야 합니다.");
  return text.slice(0,start)+recentBlock(changelog)+text.slice(end+END.length);
}

export function notes(changelog,version) {
  const section=parse(changelog).versions.find(item=>item.version===version);
  if (!section) throw new Error(`CHANGELOG.md에 v${version}이 없습니다.`);
  return ["## 바뀐 점","",...section.items,"",
    "전체 변경 기록은 [CHANGELOG.md](https://github.com/YoonWoo87/Agent-One/blob/main/CHANGELOG.md)에 있습니다.",""].join("\n");
}

// 다음 버전에 모인 줄을 새 버전 절로 옮기고 빈 다음 버전 절을 남긴다.
export function release(changelog,version,{date,scope="",pending=[]}) {
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`버전은 1.2.3 모양이어야 합니다: ${version}`);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error(`날짜는 2026-12-31 모양이어야 합니다: ${date}`);
  const {lines,next,versions}=parse(changelog);
  if (versions.some(section=>section.version===version)) throw new Error(`v${version}은 이미 있습니다.`);
  const items=[...next.items,...pending];
  if (!items.length) throw new Error(`"${NEXT}"와 ${CHANGES}/에 적힌 변경이 없습니다.`);
  const end=lines.findIndex((line,index)=>index>next.heading && line.startsWith("## "));
  const body=lines.slice(next.heading+1,end<0 ? lines.length : end);
  const comments=body.filter(line=>line.startsWith("<!--"));
  const heading=`## ${title({version,date,scope})}`;
  const replaced=[NEXT,"",...comments,"",heading,"",...items,""];
  return [...lines.slice(0,next.heading),...replaced,...(end<0 ? [] : lines.slice(end))].join("\n");
}

// PR이 사용자 쪽 파일을 바꿨는데 다음 버전 절이 그대로이면 알려 준다.
export function missingEntry({changed,before,after,body="",added=[]}) {
  // PR 설명에 "변경 기록 없음"만 적힌 줄이 있으면 기록을 생략한다. 안내 문장 속 낱말은 세지 않는다.
  if (/^[ \t]*변경 기록 없음[ \t]*\r?$/mu.test(body)) return false;
  if (!changed.some(path=>USER_FACING.test(path))) return false;
  if (added.length) return false;
  const items=text=>{ try { return parse(text).next.items.join("\n"); } catch { return ""; } };
  // 출시 PR은 다음 버전 줄을 새 버전 절로 이미 옮겼으니, before에 없던 버전 절이 생겼으면 기록이 확정된 것으로 본다.
  const versions=text=>{ try { return parse(text).versions.map(section=>section.version); } catch { return []; } };
  const known=new Set(versions(before));
  if (versions(after).some(version=>!known.has(version))) return false;
  return items(before)===items(after);
}

const today=()=>new Date(Date.now()+9*3600_000).toISOString().slice(0,10);
const read=name=>readFileSync(`${root}/${name}`,"utf8");
const fragmentFiles=()=>{
  const dir=`${root}/${CHANGES}`;
  return existsSync(dir) ? readdirSync(dir).filter(name=>fragmentName.test(name) && name!=="README.md").map(name=>({name,text:read(`${CHANGES}/${name}`)})) : [];
};
const option=(args,name)=>{ const index=args.indexOf(name); return index<0 ? undefined : args[index+1]; };

function main([command,...args]) {
  if (command==="check") {
    parse(read("CHANGELOG.md"));
    fragments(fragmentFiles());
    if (syncReadme(read("README.md"),read("CHANGELOG.md"))!==lf(read("README.md")))
      throw new Error("README의 최근 업데이트가 CHANGELOG.md와 다릅니다. node release/changelog.mjs readme 를 실행하세요.");
    return;
  }
  if (command==="readme") return writeFileSync(`${root}/README.md`,syncReadme(read("README.md"),read("CHANGELOG.md")));
  if (command==="notes") return process.stdout.write(notes(read("CHANGELOG.md"),args[0]));
  if (command==="release") {
    const files=fragmentFiles();
    const updated=release(read("CHANGELOG.md"),args[0],{date:option(args,"--date")||today(),scope:option(args,"--scope")||"",pending:fragments(files)});
    writeFileSync(`${root}/CHANGELOG.md`,updated);
    for (const {name} of files) rmSync(`${root}/${CHANGES}/${name}`);
    writeFileSync(`${root}/README.md`,syncReadme(read("README.md"),updated));
    const output=notes(updated,args[0]), target=option(args,"--notes");
    return target ? writeFileSync(target,output) : process.stdout.write(output);
  }
  if (command==="require-entry") {
    // 사용법: require-entry <기준 커밋>. PR 설명은 PR_BODY 환경 변수로 받는다.
    const base=args[0], git=(...rest)=>execFileSync("git",rest,{cwd:root,encoding:"utf8",stdio:["ignore","pipe","ignore"]});
    const changed=git("diff","--name-only",base,"HEAD").split("\n").filter(Boolean);
    let before="";
    try { before=git("show",`${base}:CHANGELOG.md`); } catch {}
    const added=git("diff","--name-only","--diff-filter=AM",base,"HEAD","--",CHANGES).split("\n")
      .filter(path=>fragmentName.test(path.slice(CHANGES.length+1)) && !path.endsWith("/README.md"));
    fragments(fragmentFiles());
    if (missingEntry({changed,before,after:read("CHANGELOG.md"),body:process.env.PR_BODY||"",added}))
      throw new Error(`사용자 쪽 파일이 바뀌었는데 변경 기록이 없습니다. ${CHANGES}/<브랜치 이름>.md 파일에 한 줄을 적거나, 변경이 없으면 PR 설명에 "변경 기록 없음"만 있는 줄을 넣으세요.`);
    return;
  }
  throw new Error("사용법: node release/changelog.mjs check | readme | notes <버전> | release <버전> [--scope 글] [--date 날짜] [--notes 파일] | require-entry <기준 커밋>");
}

// 경로에 링크가 끼어 있어도 직접 실행을 알아보도록 실제 경로끼리 비교한다.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url))===realpathSync(process.argv[1])) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode=1; }
}
