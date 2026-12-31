import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fsyncSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const roleLabels = {
  secretary:"비서", software_pm:"개발", ui_ux_pm:"디자인", quant_pm:"퀀트",
  audit_pm:"감사", ot:"검수", technical_research:"조사", wiki:"도서관",
};
const digest = value => createHash("sha256").update(value).digest("hex");
const line = value => String(value ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu," ").trim();
const clip = (value,limit) => Array.from(line(value)).slice(0,limit).join("");
const separator = "\n## 최근 업무 기록\n";

export function formatSessionName(roleId,projectId,topic,discriminator) {
  const project=clip(projectId,28).replace(/^project:/i,"");
  const label=Object.hasOwn(roleLabels,roleId) ? roleLabels[roleId] : "상담";
  return "["+label+"] "+project+" · "+(clip(topic,64) || "프로젝트 상담")+" · "+digest(String(discriminator)).slice(0,8);
}

export function formatRoleSubject(roleId, topic, displayName) {
  const label=clip(displayName || roleLabels[roleId] || "상담",12);
  const summary=line(topic.split(/\r?\n/u,1)[0]).replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu,"").trim();
  const title=summary.slice(0,34-label.length-3).toWellFormed().replace(/\uFFFD$/u,"").trimEnd();
  return (title || "업무") + " · " + label;
}

function scopeHash(ownerId,projectId,projectRef) {
  return digest(JSON.stringify(projectRef ? [ownerId,projectId,projectRef] : [ownerId,projectId]));
}

function projectFolder(directory,ownerId,projectId,projectRef) {
  if(!directory || !line(ownerId) || !line(projectId))throw Error("Missing project identity");
  const root=realpathSync(resolve(directory));
  const parent=join(root,"project-briefs");
  const folder=join(parent,scopeHash(ownerId,projectId,projectRef));
  for(const path of [parent,folder]){
    try{mkdirSync(path,{mode:0o700});}catch(error){if(error.code!=="EEXIST")throw error;}
    if(!lstatSync(path).isDirectory() || realpathSync(path)!==path)throw Error("Unsafe project brief directory");
  }
  return folder;
}

function initialBrief(directory,projectId,ownerId,projectRef) {
  const lines=["# "+line(projectRef ?? projectId)+" 진행현황","<!-- project-scope "+scopeHash(ownerId,projectId,projectRef)+" -->","","## 인수인계","확정된 결정, 미결 사항, 다음 행동과 원본 위치를 이곳에 기록합니다."];
  const ledger=join(directory,"runtime.sqlite");
  if(!projectRef && existsSync(ledger)){
    const db=new DatabaseSync(ledger,{readOnly:true});
    try{
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_goal'").get()){
        const goals=db.prepare(`SELECT g.goal,g.revision,g.value FROM core_goal g
          WHERE owner=? AND project=? AND revision=(SELECT max(revision) FROM core_goal
            WHERE owner=g.owner AND project=g.project AND goal=g.goal)
          ORDER BY g.rowid DESC LIMIT 8`).all(ownerId,projectId);
        if(goals.length)lines.push("","초기 원장에서 확인한 목표 (등록 시점 정보)");
        for(const g of goals)lines.push("- "+clip(JSON.parse(g.value).objective,160)+" ("+line(g.goal)+", 판본 "+g.revision+")");
      }
    }finally{db.close();}
  }
  return lines.join("\n")+separator;
}

function readBriefFile(file){
  if(!lstatSync(file).isFile() || statSync(file).size>48*1024)throw Error("Project brief must be a regular file under 48 KiB");
  const fd=openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try{
    const body=readFileSync(fd,"utf8");
    if(!body.trim() || !body.includes(separator))throw Error("Invalid project brief format");
    return body;
  }finally{closeSync(fd);}
}

// All Agent-One processes serialize file updates with this project-local SQLite lock.
function withBrief(directory,ownerId,projectId,projectRef,apply) {
  const folder=projectFolder(directory,ownerId,projectId,projectRef);
  const file=join(folder,"PROJECT_STATUS.md");
  const lock=join(folder,"brief-lock.sqlite");
  if(existsSync(lock) && !lstatSync(lock).isFile())throw Error("Invalid project brief lock");
  const db=new DatabaseSync(lock);
  try{
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS brief_created(id INTEGER PRIMARY KEY)");
    let previous;
    try{previous=readBriefFile(file);}catch(error){if(error.code!=="ENOENT" || db.prepare("SELECT id FROM brief_created").get())throw error;}
    if(previous && previous.split("\n",2)[1]!=="<!-- project-scope "+scopeHash(ownerId,projectId,projectRef)+" -->")
      throw Error("Project brief belongs to a different scope");
    const body=apply(previous ?? initialBrief(directory,projectId,ownerId,projectRef));
    if(body!==previous){
      if(Buffer.byteLength(body)>48*1024)throw Error("Project brief is too long");
      const tmp=join(folder,".brief-"+randomUUID());
      const fd=openSync(tmp,"wx",0o600);
      try{writeFileSync(fd,body);fsyncSync(fd);}finally{closeSync(fd);}
      renameSync(tmp,file);
    }
    if(previous===undefined)db.exec("INSERT OR IGNORE INTO brief_created VALUES(1)");
    db.exec("COMMIT");
    return body;
  }finally{db.close();}
}

export function readProjectBrief(directory,ownerId,projectId,projectRef) {
  return withBrief(directory,ownerId,projectId,projectRef,body=>body);
}

export function updateProjectProgress(directory,ownerId,projectId,{goalId,revision,summary,next,evidence,initial=false,status,projectRef,existingOnly=false}) {
  if(!line(goalId) || !Number.isSafeInteger(revision) || revision<1 || !line(summary) || !line(next))
    throw Error("Invalid project progress");
  const marker=digest(String(goalId)).slice(0,20);
  return withBrief(directory,ownerId,projectId,projectRef,body=>{
    const split=body.indexOf(separator);
    const notes=body.slice(0,split);
    const records=body.slice(split+separator.length).split(/(?=^<!-- goal )/m).filter(item=>item.trim());
    const prefix="<!-- goal "+marker+" ";
    const prior=records.find(item=>item.startsWith(prefix));
    if (existingOnly && !prior?.startsWith(prefix+revision+" -->\n")) return body;
    let statusLine=status ? "- 원장 상태: "+clip(status,240)+"\n" : "";
    let preserved;
    if(prior){
      const savedRevision=Number(prior.slice(prefix.length).split(" ")[0]);
      if(savedRevision>revision || (initial && savedRevision===revision))return body;
      if(savedRevision===revision){
        const previousStatus=prior.match(/^- 원장 상태: .*\n/m)?.[0] ?? "";
        if (status && previousStatus===statusLine) return body;
        if(status)preserved=prior.replace(previousStatus,"").trimEnd()+"\n";
        else statusLine=previousStatus;
      }
    }
    const entry=prefix+revision+" -->\n### "+clip(goalId,100)+" · 판본 "+revision+"\n"
      +"- 진행: "+clip(summary,400)+"\n- 다음: "+clip(next,260)+"\n- 근거: "+clip(evidence,180)+"\n";
    return notes+separator+[(preserved ?? entry)+statusLine,...records.filter(item=>item!==prior)].slice(0,12).join("");
  });
}

// 같은 프로젝트를 다른 이름으로 적어 갈라진 진행현황을 한 파일로 모은다. 옛 파일은 그대로 두고, 이미 있는 목표는 옮기지 않는다.
export function mergeProjectBrief(directory,ownerId,projectId,from,to) {
  const old=readProjectBrief(directory,ownerId,projectId,from);
  const records=old.slice(old.indexOf(separator)+separator.length).split(/(?=^<!-- goal )/m).filter(item=>item.startsWith("<!-- goal "));
  if (!records.length) return;
  withBrief(directory,ownerId,projectId,to,body=>{
    const goalOf=item=>item.split(" ")[2], at=body.indexOf(separator)+separator.length;
    const kept=body.slice(at).split(/(?=^<!-- goal )/m).filter(item=>item.trim()), known=new Set(kept.map(goalOf));
    return body.slice(0,at)+[...kept,...records.filter(item=>!known.has(goalOf(item)))].slice(0,12).map(item=>item.trimEnd()+"\n").join("");
  });
}
