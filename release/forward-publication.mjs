// Agent-One의 로컬 접수를 기존 비공개 GitHub 검토 담당자에게 전달한다.
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {existsSync, mkdtempDisposableSync, readFileSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {isAbsolute, join} from "node:path";

const repository="YoonWoo87/Agent-One";
const reviewer="YoonWoo87";
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const hex256=/^[a-f0-9]{64}$/u;
const sha=/^[a-f0-9]{40}$/u;
const gh=(...args)=>execFileSync("gh",args,{encoding:"utf8",timeout:35000,stdio:["ignore","pipe","pipe"]}).trim();
const bodyFor=(row,bundle,evidence)=>[
  "## Agent-One 공동 정식판 검토 요청",
  "",
  "Agent-One 기존 검토·서명 담당자에게 전달된 후보입니다. 아래의 기준과 후보를 확인한 뒤 원래 요청 ID로 검토 및 서명 릴리스 결과를 기록해 주세요.",
  "",
  "- 요청 ID `"+row.id+"`",
  "- 대상 `"+row.targetRef+"`",
  "- 현재 기준 `"+row.base+"`",
  "- 후보 `"+row.head+"`",
  "- Git 번들 SHA-256 `"+row.bundleSha256+"`",
  "- 검증 근거 SHA-256 `"+row.evidenceSha256+"`",
  "",
  "번들 코드 블록을 bundle.b64로 저장한 후 macOS에서 `base64 -D -i bundle.b64 -o candidate.bundle`를 실행합니다. `shasum -a 256 candidate.bundle` 결과를 위 지문과 대조하고 기준 커밋이 있는 Agent-One checkout에서 `git bundle verify candidate.bundle`로 확인합니다.",
  "",
  "```text",
  bundle.toString("base64"),
  "```",
  "",
  evidence.toString("utf8"),
].join("\n");

export function forwardPublication(directory,{preview=false}={}) {
  if(typeof directory!=="string" || !isAbsolute(directory))throw Error("Use an absolute request directory");
  const row=JSON.parse(readFileSync(join(directory,"request.json"),"utf8"));
  if(row.repository!==repository || row.targetRef!=="refs/heads/main" || row.state!=="pending_review"
    || !sha.test(row.base) || !sha.test(row.head) || !hex256.test(row.id) || !hex256.test(row.bundleSha256)
    || !hex256.test(row.evidenceSha256)
    || digest([repository,row.targetRef,row.base,row.head].join("\n"))!==row.id)throw Error("Invalid Agent-One intake request");
  const bundle=readFileSync(join(directory,"candidate.bundle"));
  const evidence=readFileSync(join(directory,"verification.md"));
  if(digest(bundle)!==row.bundleSha256 || digest(evidence)!==row.evidenceSha256)throw Error("Intake payload failed hash verification");
  const body=bodyFor(row,bundle,evidence);
  if(Buffer.byteLength(body)>60_000)throw Error("Candidate exceeds one GitHub intake issue");
  if(preview)return {id:row.id,body};
  const repo=JSON.parse(gh("repo","view",repository,"--json","visibility,owner,hasIssuesEnabled"));
  if(repo.visibility!=="PRIVATE" || repo.owner?.login!==reviewer || !repo.hasIssuesEnabled)
    throw Error("The registered private Agent-One issue mailbox is unavailable");

  const title="Agent-One 배포 접수 "+row.id;
  const claim=join(directory,"github-delivery.json");
  if(existsSync(claim)){
    const existing=JSON.parse(readFileSync(claim,"utf8"));
    if(existing.id!==row.id)throw Error("Delivery receipt belongs to another request");
    if(existing.url)return existing;
    const tickets=JSON.parse(gh("issue","list","--repo",repository,"--state","all","--search",row.id+" in:title",
      "--json","title,url,body"));
    const matching=tickets.filter(ticket=>ticket.title===title && ticket.body?.replace(/\r\n/gu,"\n").trimEnd()===body.replace(/\r\n/gu,"\n").trimEnd());
    if(matching.length!==1)throw Error("Original delivery is unresolved. Look up the existing issue before retrying.");
    return saveDelivery(claim,row.id,matching[0].url);
  }

  writeFileSync(claim,JSON.stringify({id:row.id,state:"sending"})+"\n",{flag:"wx"});
  using temp=mkdtempDisposableSync(join(tmpdir(),"agent-one-intake-"));
  const bodyFile=join(temp.path,"issue.md");
  writeFileSync(bodyFile,body,{flag:"wx"});
  const url=gh("issue","create","--repo",repository,"--title",title,"--assignee",reviewer,"--body-file",bodyFile);
  return saveDelivery(claim,row.id,url);
}

function saveDelivery(claim,id,url){
  if(!/^https:\/\/github\.com\/YoonWoo87\/Agent-One\/issues\/\d+$/u.test(url))throw Error("Invalid intake issue URL");
  const receipt={id,state:"delivered_for_review",url};
  writeFileSync(claim,JSON.stringify(receipt,null,2)+"\n");
  return receipt;
}

if(import.meta.main){
  const [directory,mode]=process.argv.slice(2);
  if(mode!==undefined && mode!=="--preview")throw Error("Use: node release/forward-publication.mjs <request-directory> [--preview]");
  console.log(JSON.stringify(forwardPublication(directory,{preview:mode==="--preview"})));
}
