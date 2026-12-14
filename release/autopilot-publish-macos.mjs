// 병합된 정확한 커밋의 Mac 패키지를 확인하고 Mac 키로 서명해 Mac 전용 정식판으로 게시한다. Windows에 게시를 요청하지 않는다.
// 마지막 줄에 결과 JSON 한 줄을 쓴다. 검사가 아직 끝나지 않았으면 {"state":"waiting"}을 쓰고 아무것도 바꾸지 않는다.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync,mkdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {notes as changelogNotes} from "./changelog.mjs";

export const IDENTITY="agent-one-release";
const sha=path=>createHash("sha256").update(readFileSync(path)).digest("hex");

// run(file,args,options)은 표준 출력을 돌려준다. 시험에서는 가짜를 넣는다.
export function publishMac({version,commit,workRoot,gh,sshKeygen,key,notesFile,discussion,repo="YoonWoo87/Agent-One",tar="/usr/bin/tar",run}) {
  if (!/^\d+\.\d+\.\d+$/u.test(version||"") || !/^[0-9a-f]{40}$/u.test(commit||"")) throw new Error("Use an exact version and commit");
  if (!key || !existsSync(key)) throw new Error("Mac release key is not set. Put the public key path in macReleaseKey of the updater settings.json");
  const tag=`agent-one-macos-arm64-v${version}`, short=commit.slice(0,7);
  const archiveName=`Agent-One-macos-arm64-${short}.tar.gz`, sumsName=`SHA256SUMS-${short}.txt`;
  const ghJson=args=>JSON.parse(run(gh,args)||"null");

  // 1. 같은 태그가 이미 게시돼 있으면 같은 커밋인지만 확인한다. 앞선 시도가 남긴 초안은 지우고 다시 만든다.
  let existing=null;
  try { existing=ghJson(["release","view",tag,"--repo",repo,"--json","isDraft,url,targetCommitish"]); } catch {}
  if (existing && !existing.isDraft) {
    if (existing.targetCommitish!==commit) throw new Error(`Release ${tag} is already published from another commit`);
    return {state:"published",tag,url:existing.url};
  }
  if (existing) run(gh,["release","delete",tag,"--repo",repo,"--yes","--cleanup-tag"]);

  // 2. main에 들어간 이 커밋의 검사가 모두 끝나고 통과해야 한다.
  const checks=ghJson(["api",`repos/${repo}/commits/${commit}/check-runs?per_page=100`]).check_runs||[];
  if (!checks.length || checks.some(c=>c.status!=="completed")) return {state:"waiting",reason:"checks running"};
  const bad=checks.filter(c=>!["success","neutral","skipped"].includes(c.conclusion));
  if (bad.length) throw new Error(`Checks failed on ${short}: ${bad.map(c=>c.name).join(", ")}`);
  for (const name of ["macos","windows"]) if (!checks.some(c=>c.name===name)) return {state:"waiting",reason:`${name} check missing`};

  // 3. 새 작업 폴더에 CI 산출물을 받아 빌드 기록, 해시, 커밋, 매니페스트를 대조한다.
  const work=join(workRoot,`v${version}-${short}-mac`);
  rmSync(work,{recursive:true,force:true});
  const artifact=join(work,"artifact");
  mkdirSync(artifact,{recursive:true});
  const runs=ghJson(["run","list","--repo",repo,"--workflow","release-assets.yml","--branch","main","--event","push","--json","databaseId,conclusion,headSha","--limit","30"]);
  const build=runs.find(r=>r.headSha===commit);
  if (!build || build.conclusion!=="success") throw new Error(`No successful release-assets run for ${short}`);
  run(gh,["run","download",String(build.databaseId),"--repo",repo,"--name",`agent-one-macos-${commit}`,"--dir",artifact]);
  const archive=join(artifact,archiveName);
  const core=JSON.parse(readFileSync(join(artifact,"macos-core.json"),"utf8"));
  const digest=sha(archive);
  if (core.commit!==commit || core.sha256!==digest) throw new Error("Mac package differs from its build record");
  const expanded=join(work,"expanded");
  mkdirSync(expanded);
  run(tar,["-xzf",archive,"-C",expanded]);
  const manifestBytes=readFileSync(join(expanded,"Agent-One","package","manifest.json"));
  const manifest=readFileSync(join(expanded,"Agent-One","manifest.sha256"),"utf8").trim().split(/\s+/u)[0];
  if (createHash("sha256").update(manifestBytes).digest("hex")!==manifest || manifest!==core.manifestSha256 || JSON.parse(manifestBytes).commit!==commit)
    throw new Error("Mac package manifest is not bound to this commit");

  // 4. Mac 패키지 한 줄만 담은 체크섬에 Mac 키로 서명하고, 이 커밋의 허용 서명자 목록으로 검증한다.
  const outbox=join(work,"outbox");
  mkdirSync(outbox);
  writeFileSync(join(outbox,archiveName),readFileSync(archive));
  const sums=join(outbox,sumsName);
  writeFileSync(sums,`${digest}  ${archiveName}\n`);
  try { run(sshKeygen,["-Y","sign","-f",key,"-n",IDENTITY,sums]); }
  catch { throw new Error("Signing failed. Is the Mac key loaded in ssh-agent?"); }
  if (!existsSync(`${sums}.sig`)) throw new Error("Signing produced no signature");
  const signers=join(work,"allowed_signers");
  writeFileSync(signers,Buffer.from(run(gh,["api",`repos/${repo}/contents/release/allowed_signers?ref=${commit}`,"--jq",".content"]).replace(/\s/gu,""),"base64"));
  const verify=file=>{
    try { run(sshKeygen,["-Y","verify","-f",signers,"-I",IDENTITY,"-n",IDENTITY,"-s",`${file}.sig`],{input:readFileSync(file)}); }
    catch { throw new Error(`Signature check failed for ${file}`); }
  };
  verify(sums);

  // 5. 초안에 올리고, 다시 내려받은 파일로 검증한 뒤 게시한다. 태그가 같은 커밋을 가리키는지 확인한다.
  let changes="";
  if (notesFile && existsSync(notesFile)) changes=readFileSync(notesFile,"utf8");
  else {
    try { changes=changelogNotes(Buffer.from(run(gh,["api",`repos/${repo}/contents/CHANGELOG.md?ref=${commit}`,"--jq",".content"]).replace(/\s/gu,""),"base64").toString("utf8"),version); }
    catch {}
  }
  const body=["macOS arm64 전용 정식판입니다. Windows는 같은 번호의 Windows 전용판을 Windows가 직접 게시합니다.","",...(changes ? [changes,""] : []),
    "## 확인","",`- 커밋 \`${commit}\``,"- 독립 검수 승인, Mac·Windows 필수 검사 통과(Agent-One 자동 처리가 병합 전에 확인)",
    `- 패키지 해시 \`${digest}\`, 매니페스트 \`${manifest}\``,`- 서명 신원과 영역은 \`${IDENTITY}\`, 공개키는 \`release/allowed_signers\`에 있습니다.`,"","_Agent-One 자동 출시가 게시했습니다._"].join("\n");
  const notesPath=join(work,"notes.md");
  writeFileSync(notesPath,body);
  run(gh,["release","create",tag,"--repo",repo,"--draft","--target",commit,"--title",`Agent-One Core v${version} (macOS arm64)`,"--notes-file",notesPath,
    join(outbox,archiveName),sums,`${sums}.sig`]);
  const check=join(work,"check");
  mkdirSync(check);
  run(gh,["release","download",tag,"--repo",repo,"--dir",check]);
  if (sha(join(check,archiveName))!==digest) throw new Error("Uploaded package differs");
  verify(join(check,sumsName));
  if (ghJson(["release","view",tag,"--repo",repo,"--json","targetCommitish"]).targetCommitish!==commit) throw new Error("Draft points at another commit");
  // 게시판 글은 판본마다 하나다. 서명·확인 사이에 다른 OS가 먼저 글을 열었으면 열지 않는다. 글 때문에 출시가 막히지 않게 실패하면 글 없이 게시한다.
  const announced=discussion && [`agent-one-v${version}`,`agent-one-windows-x64-v${version}`].some(other=>{
    try { return !!run(gh,["api",`repos/${repo}/releases/tags/${other}`,"--jq",'.discussion_url // ""']).trim(); } catch { return false; }
  });
  const publishArgs=["release","edit",tag,"--repo",repo,"--draft=false","--latest=false"];
  if (discussion && !announced) {
    try { run(gh,[...publishArgs,"--discussion-category",discussion]); }
    catch { run(gh,publishArgs); }
  } else run(gh,publishArgs);
  const tagCommit=run(gh,["api",`repos/${repo}/commits/${tag}`,"--jq",".sha"]).trim();
  if (tagCommit!==commit) throw new Error(`Published tag points at ${tagCommit}`);
  const url=run(gh,["release","view",tag,"--repo",repo,"--json","url","--jq",".url"]).trim();
  rmSync(expanded,{recursive:true,force:true});
  return {state:"published",tag,url,sha256:digest,manifest};
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url))===realpathSync(process.argv[1])) {
  // 사용법: autopilot-publish-macos.mjs --version X.Y.Z --commit <sha> --work-root <폴더> --gh <gh> --ssh-keygen <경로> --key <공개키> [--notes <파일>] [--discussion-category <게시판 분류>]
  const args=process.argv.slice(2), option=name=>{ const i=args.indexOf(name); return i>=0 ? args[i+1] : undefined; };
  const run=(file,list,options={})=>execFileSync(file,list,{encoding:"utf8",timeout:20*60_000,maxBuffer:256*1024*1024,stdio:[options.input ? "pipe" : "ignore","pipe","pipe"],...options});
  try {
    const result=publishMac({version:option("--version"),commit:option("--commit"),workRoot:option("--work-root"),gh:option("--gh"),
      sshKeygen:option("--ssh-keygen")||"/usr/bin/ssh-keygen",key:option("--key"),notesFile:option("--notes"),discussion:option("--discussion-category"),run});
    process.stdout.write(JSON.stringify(result)+"\n");
  } catch (error) { process.stderr.write(String(error.stderr||error.message)); process.exitCode=1; }
}
