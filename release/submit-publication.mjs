// Agent-One의 정확 Git 후보를 독립 운영자 검토용 로컬 수신함에 등록한다.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync, mkdtempDisposableSync, readFileSync, realpathSync, renameSync, writeFileSync} from "node:fs";
import {isAbsolute, join} from "node:path";

const repository="YoonWoo87/Agent-One";
const targetRef="refs/heads/main";
const sha=/^[a-f0-9]{40}$/u;
const keyOf=(base,head)=>createHash("sha256").update([repository,targetRef,base,head].join("\n")).digest("hex");
const hash=path=>createHash("sha256").update(readFileSync(path)).digest("hex");

export function submitPublication({checkout,inbox,branch,base,head,evidence}) {
  if(![checkout,inbox,evidence].every(path=>typeof path==="string" && isAbsolute(path)) || !sha.test(base) || !sha.test(head) || base===head
    || !/^refs\/heads\/work\/[A-Za-z0-9][A-Za-z0-9./_-]*$/u.test(branch)) throw Error("Use absolute paths, exact SHAs and a work branch");
  const git=(...args)=>execFileSync("git",args,{cwd:checkout,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  const origin=git("remote","get-url","origin");
  if(!["https://github.com/"+repository+".git","https://github.com/"+repository,"git@github.com:"+repository+".git"].includes(origin))
    throw Error("The checkout does not belong to Agent-One");
  if(git("show-ref","--verify","--hash",branch)!==head) throw Error("The candidate branch moved");
  git("merge-base","--is-ancestor",base,head);

  const root=realpathSync(inbox);
  const id=keyOf(base,head);
  const destination=join(root,id);
  const evidenceSha256=hash(evidence);
  function known() {
    const row=JSON.parse(readFileSync(join(destination,"request.json"),"utf8"));
    if(row.id!==id || row.repository!==repository || row.targetRef!==targetRef || row.base!==base || row.head!==head
      || row.evidenceSha256!==evidenceSha256 || hash(join(destination,"verification.md"))!==row.evidenceSha256
      || hash(join(destination,"candidate.bundle"))!==row.bundleSha256) throw Error("Existing request conflicts or is incomplete");
    return row;
  }
  if(existsSync(destination))return known();
  if(git("show-ref","--verify","--hash",branch)!==head) throw Error("The candidate branch moved");
  const live=git("ls-remote","--exit-code","origin",targetRef).split(/\s+/u);
  if(live.length!==2 || live[0]!==base || live[1]!==targetRef) throw Error("Agent-One main no longer matches the supplied baseline");

  using stage=mkdtempDisposableSync(join(root,".candidate-"));
  const bundle=join(stage.path,"candidate.bundle");
  git("bundle","create",bundle,branch,"^"+base);
  if(git("bundle","list-heads",bundle)!==head+" "+branch) throw Error("Bundle has a different candidate");
  const verification=join(stage.path,"verification.md");
  writeFileSync(verification,readFileSync(evidence),{flag:"wx"});
  if(hash(verification)!==evidenceSha256) throw Error("Verification file changed during intake");
  const row={id,repository,targetRef,base,head,branch,evidenceSha256,bundleSha256:hash(bundle),createdAt:new Date().toISOString(),state:"pending_review"};
  writeFileSync(join(stage.path,"request.json"),JSON.stringify(row,null,2)+"\n",{flag:"wx"});
  try {renameSync(stage.path,destination);}
  catch(error){if(!existsSync(destination))throw error;return known();}
  return row;
}

if(import.meta.main){
  const [checkout,inbox,branch,base,head,evidence]=process.argv.slice(2);
  if(process.argv.length!==8)throw Error("Use: node release/submit-publication.mjs <checkout> <existing-inbox> <branch-ref> <main-sha> <candidate-sha> <verification.md>");
  console.log(JSON.stringify(submitPublication({checkout,inbox,branch,base,head,evidence})));
}
