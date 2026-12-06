// 등록한 Agent-One의 GitHub 검토 회신을 원래 Orca Item 대화에 한 번 전달한다.
import {execFileSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {isAbsolute} from "node:path";
import {DatabaseSync} from "node:sqlite";

const repository="YoonWoo87/Agent-One";
const repositoryId=1479445429;
const reviewerId=274031384;
const urlPrefix="https://github.com/"+repository+"/issues/";
const apiPrefix="https://api.github.com/repos/"+repository+"/issues/";
const positive=value=>Number.isSafeInteger(value)&&value>0;

export function receiveReview({issue,item,itemUid,chat,commentId,ledger}, {github,orca}) {
  if(![issue,item,commentId].every(positive)||typeof ledger!=="string"||!isAbsolute(ledger))
    throw Error("Use the registered issue, original Item, exact comment and an absolute ledger path");
  if(typeof itemUid!=="string"||!itemUid||typeof chat!=="string"||!chat)
    throw Error("Register the exact original Item and chat");
  using db=new DatabaseSync(ledger);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS review_receipt (
      repository INTEGER NOT NULL, comment INTEGER NOT NULL, issue INTEGER NOT NULL,
      item_uid TEXT NOT NULL, chat TEXT NOT NULL, source TEXT NOT NULL, request TEXT,
      PRIMARY KEY(repository,comment)
    ) STRICT`);
  const stored=()=>db.prepare("SELECT * FROM review_receipt WHERE repository=? AND comment=?").get(repositoryId,commentId);
  const report=(row,duplicate)=>({state:row.request?"received":"delivery_unconfirmed",
    item,commentId,source:row.source,requestId:row.request,duplicate});
  const replay=row=>{
    if(row.issue!==issue||row.item_uid!==itemUid||row.chat!==chat)
      throw Error("Review has already been bound to another Item or chat");
    return report(row,true);
  };
  const previous=stored();
  if(previous)return replay(previous);
  const mailbox=github("repos/"+repository);
  const ticket=github("repos/"+repository+"/issues/"+issue);
  const comment=github("repos/"+repository+"/issues/comments/"+commentId);
  const source=urlPrefix+issue+"#issuecomment-"+commentId;
  if(mailbox?.id!==repositoryId||mailbox.private!==true||ticket?.number!==issue||
      ticket.html_url!==urlPrefix+issue||!Array.isArray(ticket.assignees)||
      !ticket.assignees.some(person=>person.id===reviewerId)||comment?.id!==commentId||
      comment.user?.id!==reviewerId||comment.user?.type!=="User"||comment.issue_url!==apiPrefix+issue||
      comment.html_url!==source||typeof comment.body!=="string"||!comment.body.trim())
    throw Error("Review is outside the registered private Agent-One mailbox");

  const itemView=orca(["bot","item","show",String(item),"--environment","local","--json"]);
  const original=itemView?.ok&&itemView.result?.item;
  if(original?.number!==item||original.uid!==itemUid||original.chat?.id!==chat||original.chat.gone||
      original.owner?.name!=="Agent-One BISEO"||["done","canceled"].includes(original.status))
    throw Error("Original Agent-One Item and registered issue link could not be verified");

  const chatId=original.chat.id;
  const claim=db.prepare("INSERT INTO review_receipt VALUES(?,?,?,?,?,?,NULL) ON CONFLICT DO NOTHING")
    .run(repositoryId,commentId,issue,original.uid,chatId,source);
  if(!claim.changes)return replay(stored());

  const text=[
    `Agent-One 검토 수신 역할이 GitHub 원본에서 등록 Mac 담당자의 회신을 확인했습니다. Item ${item}, 이슈 #${issue}, 댓글 ID ${commentId}입니다.`,
    source,
    "원본과 최신 main을 읽고 무엇을 확인한 회신인지 대조하세요. 회신 한 건을 전체 서명·게재 승인으로 처리하지 마세요.",
    "원래 Item에 결과와 다음 실행 가능 작업을 연결하세요. Planned에서 진행할 조치가 있으면 같은 Item을 진행 중으로 옮겨 기존 담당과 작업을 이어가세요.",
    "이 전달에는 외부 게시나 추가 승인이 포함되지 않습니다.",
  ].join("\n");
  const delivered=orca(["agent","send","orca_session_id:"+chatId,text,"--environment","local","--json"]);
  const envelope=delivered?.ok&&delivered.result?.receipt;
  if(envelope?.orcaSessionId!==chatId||typeof envelope.requestId!=="string"||!envelope.requestId)
    return report(stored(),false);
  db.prepare("UPDATE review_receipt SET request=? WHERE repository=? AND comment=? AND request IS NULL")
    .run(envelope.requestId,repositoryId,commentId);
  return report(stored(),false);
}

if(import.meta.main){
  const [routePath,commentId,ledger]=process.argv.slice(2);
  if(typeof routePath!=="string"||!isAbsolute(routePath)) throw Error("Use the operator's registered route file");
  const route=JSON.parse(readFileSync(routePath,"utf8"));
  const read=(exe,args)=>JSON.parse(execFileSync(exe,args,{encoding:"utf8",timeout:30000,windowsHide:true,stdio:["ignore","pipe","ignore"]}));
  const result=receiveReview({...route,commentId:Number(commentId),ledger},{
    github:path=>read("gh",["api","--method","GET",path]),
    orca:args=>read("orca",args),
  });
  console.log(JSON.stringify(result));
  if(result.state!=="received") process.exitCode=2;
}
