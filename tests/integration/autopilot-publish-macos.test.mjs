// Mac 자동 게시가 검사·빌드 기록·매니페스트·서명을 확인한 뒤에만 Mac 전용판을 게시하는지 가짜 gh로 시험한다.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdirSync,mkdtempDisposableSync,writeFileSync,copyFileSync,readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {publishMac} from "../../release/autopilot-publish-macos.mjs";

const COMMIT="e".repeat(40), SHORT=COMMIT.slice(0,7), ARCHIVE=`Agent-One-macos-arm64-${SHORT}.tar.gz`;
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const passed={check_runs:[{name:"macos",status:"completed",conclusion:"success"},{name:"windows",status:"completed",conclusion:"success"}]};

function fake(folder,{checks=passed,existing=null,manifestCommit=COMMIT}={}) {
  const archiveBytes=Buffer.from("mac package");
  const manifest=Buffer.from(JSON.stringify({commit:manifestCommit}));
  const record={commit:COMMIT,sha256:sha(archiveBytes),manifestSha256:sha(manifest)};
  const uploads={}, calls=[];
  let published=false;
  const run=(file,args)=>{
    calls.push([file,...args]);
    const [a,b]=args;
    if (file==="gh" && a==="release" && b==="view") {
      if (args.includes("url")) return "https://example/release\n";
      if (args.includes("isDraft,url,targetCommitish")) { if (!existing) throw new Error("release not found"); return JSON.stringify(existing); }
      return JSON.stringify({targetCommitish:COMMIT});
    }
    if (file==="gh" && a==="api" && b.includes("check-runs")) return JSON.stringify(checks);
    if (file==="gh" && a==="run" && b==="list") return JSON.stringify([{databaseId:9,conclusion:"success",headSha:COMMIT}]);
    if (file==="gh" && a==="run" && b==="download") {
      const dir=args[args.indexOf("--dir")+1];
      writeFileSync(join(dir,ARCHIVE),archiveBytes);
      writeFileSync(join(dir,"macos-core.json"),JSON.stringify(record));
      return "";
    }
    if (file==="tar") {
      const dir=args[args.indexOf("-C")+1];
      mkdirSync(join(dir,"Agent-One","package"),{recursive:true});
      writeFileSync(join(dir,"Agent-One","package","manifest.json"),manifest);
      writeFileSync(join(dir,"Agent-One","manifest.sha256"),sha(manifest)+"\n");
      return "";
    }
    if (file==="ssh-keygen" && a==="-Y" && b==="sign") { writeFileSync(args.at(-1)+".sig","sig"); return ""; }
    if (file==="ssh-keygen") return "";
    if (file==="gh" && a==="api" && b.includes("contents/")) return Buffer.from("x").toString("base64");
    if (file==="gh" && a==="release" && b==="create") { for (const path of args.slice(-3)) uploads[path.split(/[\\/]/u).at(-1)]=path; return ""; }
    if (file==="gh" && a==="release" && b==="download") { const dir=args[args.indexOf("--dir")+1]; for (const [name,path] of Object.entries(uploads)) copyFileSync(path,join(dir,name)); return ""; }
    if (file==="gh" && a==="release" && b==="edit") { published=true; return ""; }
    if (file==="gh" && a==="api" && b.startsWith("repos/YoonWoo87/Agent-One/commits/agent-one")) return COMMIT+"\n";
    return "";
  };
  return {run,calls,isPublished:()=>published};
}

function setup(t) {
  const folder=mkdtempDisposableSync(join(tmpdir(),"macpub-"));
  t.after(()=>folder.remove());
  const key=join(folder.path,"key.pub");
  writeFileSync(key,"ssh-ed25519 AAAA");
  return {folder:folder.path,options:{version:"1.1.24",commit:COMMIT,workRoot:join(folder.path,"work"),gh:"gh",sshKeygen:"ssh-keygen",key,tar:"tar"}};
}

test("a verified Mac package is signed, re-checked and published as the Mac-only release",t=>{
  const {options}=setup(t);
  const gh=fake(options.workRoot);
  const result=publishMac({...options,discussion:"Announcements",run:gh.run});
  assert.equal(result.state,"published");
  const edit=gh.calls.find(call=>call[1]==="release" && call[2]==="edit");
  assert.deepEqual(edit.slice(-2),["--discussion-category","Announcements"]);
  // 게시판 글을 열지 못해도 글 없이 게시한다.
  const second=setup(t).options;
  const other=fake(second.workRoot);
  assert.equal(publishMac({...second,discussion:"Announcements",run:(file,args,options)=>{ if (args.includes("--discussion-category")) throw new Error("denied"); return other.run(file,args,options); }}).state,"published");
  assert.ok(other.isPublished());
  // 다른 OS가 그사이 글을 열었으면 열지 않는다.
  const third=setup(t).options, late=fake(third.workRoot);
  publishMac({...third,discussion:"Announcements",run:(file,args,options)=>args[1]?.endsWith?.("releases/tags/agent-one-windows-x64-v1.1.24") ? "https://github.com/YoonWoo87/Agent-One/discussions/9\n" : late.run(file,args,options)});
  assert.ok(!late.calls.some(call=>call.includes("--discussion-category")));
  assert.equal(result.tag,"agent-one-macos-arm64-v1.1.24");
  assert.ok(gh.isPublished());
  const create=gh.calls.find(call=>call[1]==="release" && call[2]==="create");
  assert.ok(create.includes("--draft") && create.includes(COMMIT));
  assert.ok(gh.calls.some(call=>call.includes("--latest=false")));
  assert.ok(gh.calls.some(call=>call[0]==="ssh-keygen" && call.includes("agent-one-release") && call.includes("sign")));
});

test("running checks wait, and an already published release from the same commit is accepted",t=>{
  const {options}=setup(t);
  const waiting=fake(options.workRoot,{checks:{check_runs:[{name:"macos",status:"in_progress"}]}});
  assert.equal(publishMac({...options,run:waiting.run}).state,"waiting");
  assert.ok(!waiting.calls.some(call=>call[2]==="create"));
  const done=fake(options.workRoot,{existing:{isDraft:false,url:"u",targetCommitish:COMMIT}});
  assert.deepEqual(publishMac({...options,run:done.run}),{state:"published",tag:"agent-one-macos-arm64-v1.1.24",url:"u"});
  const other=fake(options.workRoot,{existing:{isDraft:false,url:"u",targetCommitish:"f".repeat(40)}});
  assert.throws(()=>publishMac({...options,run:other.run}),/another commit/u);
});

test("a missing key or a package bound to another commit stops before anything is uploaded",t=>{
  const {options,folder}=setup(t);
  assert.throws(()=>publishMac({...options,key:join(folder,"none.pub"),run:fake(options.workRoot).run}),/macReleaseKey/u);
  const wrong=fake(options.workRoot,{manifestCommit:"f".repeat(40)});
  assert.throws(()=>publishMac({...options,run:wrong.run}),/not bound/u);
  assert.ok(!wrong.calls.some(call=>call[2]==="create"));
  assert.ok(readdirSync(options.workRoot).length>=1);
});
