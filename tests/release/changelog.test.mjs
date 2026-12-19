// 변경 기록, README 최근 업데이트, 출시 노트, PR 변경 기록 검사가 서로 맞는지 확인한다.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {END,NEXT,START,fragments,missingEntry,notes,parse,recentBlock,release,syncReadme} from "../../release/changelog.mjs";

const repo=name=>readFileSync(new URL(`../../${name}`,import.meta.url),"utf8");
const prTemplate=readFileSync(new URL("../../.github/pull_request_template.md",import.meta.url),"utf8");
const sample=`# 변경 기록

${NEXT}

<!-- 안내 -->
- **새 기능** 비서가 업데이트를 브리핑합니다.

## v1.0.1 · 2026-12-02 · Windows 전용

- **고침** 둘째 수정입니다.

## v1.0.0 · 2026-12-01

- **새 기능** 첫 판입니다.

## 대시보드 (선택 설치)

- **dashboard v0.1.0 · 2026-12-01** 따로 셉니다.
`;

test("the README recent updates match CHANGELOG.md",()=>{
  assert.equal(syncReadme(repo("README.md"),repo("CHANGELOG.md")),repo("README.md").replace(/\r\n/gu,"\n"));
});

test("versions are read until the next non-version section",()=>{
  const {next,versions}=parse(sample);
  assert.deepEqual(next.items,["- **새 기능** 비서가 업데이트를 브리핑합니다."]);
  assert.deepEqual(versions.map(item=>[item.version,item.scope]),[["1.0.1","Windows 전용"],["1.0.0",""]]);
});

test("lines without a label and versions without changes are refused",()=>{
  assert.throws(()=>parse(sample.replace("- **고침** 둘째","- 둘째")),/새 기능/u);
  assert.throws(()=>parse(sample.replace("- **고침** 둘째 수정입니다.\n","")),/v1\.0\.1/u);
  assert.throws(()=>parse(sample.replace(NEXT,"## 곧")),/다음 버전/u);
});

test("a release moves the pending lines under the new version and keeps an empty pending section",()=>{
  const updated=release(sample,"1.0.2",{date:"2026-12-03",scope:"Windows 전용"});
  const {next,versions}=parse(updated);
  assert.deepEqual(next.items,[]);
  assert.equal(versions[0].version,"1.0.2");
  assert.deepEqual(versions[0].items,["- **새 기능** 비서가 업데이트를 브리핑합니다."]);
  assert.ok(updated.includes("<!-- 안내 -->"));
  assert.ok(updated.includes("## 대시보드 (선택 설치)"));
  assert.match(notes(updated,"1.0.2"),/^## 바뀐 점\n\n- \*\*새 기능\*\* 비서가/u);
  assert.throws(()=>release(updated,"1.0.3",{date:"2026-12-04"}),/변경이 없습니다/u);
  assert.throws(()=>release(sample,"1.0.1",{date:"2026-12-04"}),/이미 있습니다/u);
});

test("the README block shows the newest three releases",()=>{
  const readme=`앞\n\n${START}\n옛 내용\n${END}\n\n뒤\n`;
  const block=recentBlock(release(release(sample,"1.0.2",{date:"2026-12-03"}).replace(`${NEXT}\n`,`${NEXT}\n\n- **바뀜** 넷째\n`),"1.0.3",{date:"2026-12-04"}));
  assert.deepEqual([...block.matchAll(/^### (v\S+)/gmu)].map(match=>match[1]),["v1.0.3","v1.0.2","v1.0.1"]);
  const synced=syncReadme(readme,sample);
  assert.ok(synced.startsWith("앞\n\n"+START) && synced.endsWith(END+"\n\n뒤\n"));
  assert.ok(!synced.includes("옛 내용"));
});

test("a pull request that changes user-facing files needs a pending line",()=>{
  const after=sample.replace("<!-- 안내 -->","<!-- 안내 -->\n- **고침** 새 줄");
  assert.equal(missingEntry({changed:["packages/runtime/a.mjs"],before:sample,after:sample}),true);
  assert.equal(missingEntry({changed:["packages/runtime/a.mjs"],before:sample,after}),false);
  assert.equal(missingEntry({changed:["packages/runtime/a.mjs"],before:sample,after:sample,body:"설명\r\n변경 기록 없음\r\n"}),false);
  assert.equal(missingEntry({changed:["packages/runtime/a.mjs"],before:sample,after:sample,body:prTemplate}),true);
  assert.equal(missingEntry({changed:["tests/a.test.mjs","docs/a.md"],before:sample,after:sample}),false);
});

test("a release pull request with a new version section is not missing an entry",()=>{
  const changed=["packages/runtime/a.mjs"];
  const released=release(sample,"1.0.2",{date:"2026-12-03"}).replace(/\n- \*\*새 기능\*\* 비서가[^\n]*\n(?=\n## v1\.0\.2)/u,"\n");
  const emptyNext=sample.replace("- **새 기능** 비서가 업데이트를 브리핑합니다.\n","");
  assert.equal(missingEntry({changed,before:emptyNext,after:release(sample,"1.0.2",{date:"2026-12-03"})}),false);
  assert.equal(missingEntry({changed,before:emptyNext,after:emptyNext}),true);
  assert.equal(missingEntry({changed,before:released,after:released}),true);
});

// PR마다 changes/의 자기 파일에 적으면 병합 때마다 서로 충돌하지 않는다. 출시 때 한 버전 절로 모인다.
test("pending lines from changes/ files join the release, in file-name order, and are validated",()=>{
  const files=[{name:"b-fix.md",text:"- **고침** 둘째 조각입니다.\r\n"},{name:"a-feature.md",text:"- **새 기능** 첫 조각입니다.\n"}];
  const pending=fragments(files);
  assert.deepEqual(pending,["- **새 기능** 첫 조각입니다.","- **고침** 둘째 조각입니다."]);
  const updated=release(sample,"1.0.2",{date:"2026-12-03",pending});
  assert.deepEqual(parse(updated).versions[0].items,["- **새 기능** 비서가 업데이트를 브리핑합니다.",...pending]);
  const empty=release(sample,"1.0.2",{date:"2026-12-03"}).replace(/\n- \*\*새 기능\*\* 비서가[^\n]*\n(?=\n## v1\.0\.2)/u,"\n");
  assert.equal(parse(release(empty,"1.0.3",{date:"2026-12-04",pending})).versions[0].items.length,2);
  assert.throws(()=>fragments([{name:"x.md",text:"- 라벨 없음\n"}]),/changes\/x\.md/u);
  assert.throws(()=>fragments([{name:"x.md",text:"설명만\n"}]),/줄이 없습니다/u);
});

test("a pull request that adds a changes/ file has its pending line",()=>{
  assert.equal(missingEntry({changed:["packages/runtime/a.mjs","changes/my-branch.md"],before:sample,after:sample,added:["changes/my-branch.md"]}),false);
  assert.equal(missingEntry({changed:["packages/runtime/a.mjs"],before:sample,after:sample,added:[]}),true);
});
