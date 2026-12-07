// Keep delivery receipts separate from the production goal ledger.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { compatibleOrca } from "../../packages/orca-adapter/cli.mts";
import { formatSessionName, readProjectBrief } from "../../packages/runtime/project-session.mjs";

export const chatIdentifier = /^[a-z0-9-]{12,128}$/i;
export const requestIdentifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha256 = value => createHash("sha256").update(value).digest("hex");
export function matchesWebSubject(title,subject) {
  return typeof title === "string" && (title === subject || title.endsWith(": " + subject));
}
export const webIntroduction = "사용자가 웹에서 시작한 새 대화입니다. 아래 메시지에 대한 답변을 이 대화에 사용자에게 직접 작성하세요. 봇 간 접수 회신은 필요하지 않습니다.";
const briefPrefix = "[Agent-One 프로젝트 브리프] ";

export function visibleWebQuestion(text) {
  if (text.startsWith(webIntroduction + "\n\n")) text = text.slice(webIntroduction.length + 2);
  if (!text.startsWith(briefPrefix)) return text;
  const end = text.indexOf("\n\n");
  if (end < 0) return text;
  try {
    if (typeof JSON.parse(text.slice(briefPrefix.length,end)) === "string") return text.slice(end + 2);
  } catch { /* Keep invalid frames visible as ordinary messages. */ }
  return text;
}

export const maxAttachmentBytes = 8 * 1024 * 1024;
export function readAttachments(input) {
  if (input===undefined) return [];
  if (!Array.isArray(input) || input.length>4) return null;
  let length=0;
  const files=[];
  for (const entry of input) {
    const {name,data}=entry ?? {};
    if (typeof name!=="string" || !name.trim() || name==="." || name===".." || Buffer.byteLength(name)>160 ||
      /[\p{Cc}\p{Zl}\p{Zp}\\/]/u.test(name) || typeof data!=="string" || !data.length || data.length%4) return null;
    if (process.platform==="win32" && (/[<>:"|?*]|[. ]$/u.test(name) ||
      /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(name.split(".",1)[0].trimEnd()))) return null;
    const bytes=Buffer.from(data,"base64");
    if (!bytes.length || bytes.toString("base64")!==data) return null;
    length+=bytes.length;
    if(length>maxAttachmentBytes)return null;
    files.push({name,bytes});
  }
  return files;
}

async function storeAttachments(ledger,id,files) {
  const root=join(dirname(ledger),"web-attachments");
  try {await mkdir(root,{mode:0o700});} catch(error) {if(error.code!=="EEXIST")throw error;}
  const dir=await lstat(root);
  if(!dir.isDirectory() || dir.isSymbolicLink() || await realpath(root)!==root ||
    (process.platform!=="win32" && (dir.uid!==process.getuid() || (dir.mode&0o077))))
    throw Error("Attachment storage unavailable");
  const request=join(root,id);
  await mkdir(request,{mode:0o700});
  return Promise.all(files.map(async ({name,bytes},index)=>{
    const folder=join(request,String(index+1));
    await mkdir(folder,{mode:0o700});
    const path=join(folder,name);
    await writeFile(path,bytes,{flag:"wx",mode:0o600});
    return {name,path};
  }));
}

export function openWorkIntake(path, config, call = compatibleOrca(config.orcaExecutable)) {
  const { secretaryBot, runId, senderHandle, ownerId, projectId, projectBriefDirectory } = config;
  if (!chatIdentifier.test(secretaryBot) || !/^run_[a-z0-9]+$/i.test(runId)
    || !/^term_[a-z0-9_-]+$/i.test(senderHandle) || !isAbsolute(config.orcaExecutable)
    || !ownerId || !projectId || !isAbsolute(projectBriefDirectory)) {
    throw new Error("Configure the registered Orca secretary, report Run and project brief directory");
  }
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS web_request(
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, title TEXT NOT NULL,
      created TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','sent','unknown')), receipt TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS web_project_chat(
      request TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, bot TEXT NOT NULL,
      subject TEXT NOT NULL, desired TEXT NOT NULL, chat TEXT, body_digest TEXT,
      renamed INTEGER NOT NULL DEFAULT 0 CHECK(renamed IN (0,1,2)),
      UNIQUE(owner,project,bot,chat)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS web_project_ref(
      request TEXT PRIMARY KEY REFERENCES web_project_chat(request), project_ref TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS web_brief_visit(
      owner TEXT NOT NULL, project TEXT NOT NULL, bot TEXT NOT NULL, chat TEXT NOT NULL,
      visit TEXT NOT NULL, brief TEXT NOT NULL, received INTEGER NOT NULL,
      PRIMARY KEY(owner,project,bot,chat,visit)
    ) STRICT`);
  const insert = db.prepare("INSERT INTO web_request VALUES(?,?,?,?,'pending',NULL) ON CONFLICT DO NOTHING");
  const read = db.prepare("SELECT digest,state,receipt FROM web_request WHERE id=?");
  const update = db.prepare("UPDATE web_request SET state=?,receipt=? WHERE id=?");
  const readChat = db.prepare(`SELECT * FROM web_project_chat WHERE owner=? AND project=? AND request=? AND bot=?`);
  const projectChat = db.prepare(`SELECT subject,desired,renamed,project_ref AS projectRef FROM web_project_chat LEFT JOIN web_project_ref USING(request) WHERE owner=? AND project=? AND bot=? AND chat=?`);
  const visitBrief = db.prepare(`SELECT brief FROM web_brief_visit WHERE owner=? AND project=? AND bot=? AND chat=? AND visit=?`);
  const storeVisit = db.prepare(`INSERT INTO web_brief_visit VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(owner,project,bot,chat,visit) DO UPDATE SET brief=excluded.brief,received=excluded.received`);
  const trimVisits = db.prepare(`DELETE FROM web_brief_visit WHERE owner=? AND project=? AND rowid IN (
      SELECT rowid FROM web_brief_visit WHERE owner=? AND project=? ORDER BY received DESC,rowid DESC LIMIT -1 OFFSET 256)`);
  const reconcileOperations = new Map();
  const localJson = ["--environment","local","--json"];

  async function listChats(bot) {
    const response = await call(["bot","chats","--bot",bot,...localJson]);
    if (!response?.ok || !Array.isArray(response.result?.chats)) throw Error("Orca chats are unavailable");
    return response.result.chats.filter(chat => !chat.closed && chatIdentifier.test(chat.id));
  }

  async function recoveredReceipt(record,chat) {
    if (!record.body_digest) return null;
    const target = "orca_session_id:" + chat;
    const response = await call(["orchestration","inbox","--run",runId,"--terminal",target,"--full","--limit","500",...localJson]);
    if (!response?.ok || !Array.isArray(response.result?.messages)) return null;
    const matches = response.result.messages.filter(message => message.run_id === runId && message.type === "handoff"
      && message.from_handle === senderHandle && message.to_handle === target && message.subject === record.subject
      && typeof message.body === "string" && sha256(message.body) === record.body_digest && /^msg_[a-z0-9]+$/i.test(message.id));
    return matches.length === 1 ? matches[0].id : null;
  }

  async function reconcile(id,bot,state) {
    const record = readChat.get(ownerId,projectId,id,bot);
    if (!record) return {state};
    let chatId = record.chat;
    let renamed = record.renamed;
    try {
      if (!renamed) {
        const matches = (await listChats(bot)).filter(chat => chatId ? chat.id === chatId : matchesWebSubject(chat.title,record.subject));
        if (matches.length === 1) {
          let chat = matches[0];
          if (!chatId) {
            const receipt = read.get(id).receipt ?? await recoveredReceipt(record,chat.id);
            if (!receipt) return {state:read.get(id).state,renamePending:true};
            db.prepare("UPDATE web_project_chat SET chat=? WHERE request=? AND chat IS NULL").run(chat.id,id);
            chatId = readChat.get(ownerId,projectId,id,bot).chat;
            if (chatId !== chat.id) return {state,chatId,renamePending:true};
            update.run("sent",receipt,id);
          }
          if (matchesWebSubject(chat.title,record.subject)) {
            try {
              await call(["chat","rename","--session",chatId,"--name",record.desired,...localJson]);
            } catch { /* The host can apply the rename before its response is lost. */ }
            chat = (await listChats(bot)).find(item=>item.id===chatId);
          }
          if (chat?.title === record.desired) renamed = 1;
          else if (chat && !matchesWebSubject(chat.title,record.subject)) renamed = 2;
          if (renamed) db.prepare("UPDATE web_project_chat SET renamed=? WHERE request=?").run(renamed,id);
        }
      }
    } catch { /* The exact persisted target can be checked again without sending. */ }
    return {state:read.get(id).state,...(chatId ? {chatId} : {}),renamePending:!renamed,
      ...(renamed===2?{renameState:"changed"}:{})};
  }

  async function resolveChat(id,bot,state) {
    const operation = reconcileOperations.get(id) ?? reconcile(id,bot,state);
    reconcileOperations.set(id,operation);
    try {
      const result = await operation;
      return state === "duplicate" ? {...result,state} : result;
    } finally {
      if (reconcileOperations.get(id) === operation) reconcileOperations.delete(id);
    }
  }

  return {
    recent: () => db.prepare("SELECT id,title,created,state,receipt FROM web_request ORDER BY rowid DESC LIMIT 5").all(),
    projectChat: (bot,chat) => projectChat.get(ownerId,projectId,bot,chat),
    async status(id,bot) {
      if (!readChat.get(ownerId,projectId,id,bot)) return null;
      return resolveChat(id,bot,read.get(id)?.state ?? "unknown");
    },
    async send(id, title, message, target = {bot:secretaryBot, chat:"new"}, files = []) {
      const newChat = target.chat === "new";
      const contents = target.bot===secretaryBot && newChat ? [title,message] : [title,message,target.bot,target.chat];
      if(newChat && target.projectRef)contents.push({projectRef:target.projectRef});
      if(files.length)contents.push(files.map(({name,bytes})=>[name,createHash("sha256").update(bytes).digest("hex")]));
      const digest=sha256(JSON.stringify(contents));
      const prior=read.get(id);
      if (prior) {
        if (prior.digest !== digest) return {state:"conflict"};
        const state = prior.state === "sent" ? "duplicate" : prior.state;
        return newChat ? resolveChat(id,target.bot,state) : {state,chatId:target.chat};
      }
      const role = target.roleId ?? (target.bot === secretaryBot ? "secretary" : "unassigned");
      const desired = newChat ? formatSessionName(role,target.projectRef ?? projectId,title,id) : title;
      // Orca can leave only 38 characters for a subject after adding the sender prefix.
      const subject = id;
      const brief = (newChat || target.projectOwned) ? await readProjectBrief(projectBriefDirectory,ownerId,projectId,target.projectRef) : null;
      if ((newChat || target.projectOwned) && (typeof brief !== "string" || !brief.trim())) throw Error("Project brief is unavailable");
      const visit = brief && !newChat && requestIdentifier.test(target.visit) ? [ownerId,projectId,target.bot,target.chat,target.visit] : null;
      const briefHash = visit ? sha256(brief) : null;
      const includeBrief = brief && (!visit || visitBrief.get(...visit)?.brief !== briefHash);
      db.exec("BEGIN IMMEDIATE");
      try {
        const fresh = insert.run(id,digest,desired,new Date().toISOString()).changes;
        if (fresh && newChat) db.prepare(`INSERT INTO web_project_chat(request,owner,project,bot,subject,desired)
          VALUES(?,?,?,?,?,?)`).run(id,ownerId,projectId,target.bot,subject,desired);
        if(fresh && newChat && target.projectRef)
          db.prepare("INSERT INTO web_project_ref VALUES(?,?)").run(id,target.projectRef);
        db.exec("COMMIT");
        if (!fresh) return this.send(id,title,message,target,files);
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      try {
        if(files.length){
          const stored=await storeAttachments(path,id,files);
          message=(message.trim() || "첨부를 확인해 주세요.")+"\n\n첨부 파일 경로\n"+
            stored.map(file=>"- "+JSON.stringify(file.path)).join("\n");
        }
        if (includeBrief) message = briefPrefix + JSON.stringify(brief) + "\n\n" + message;
        const body = webIntroduction + "\n\n" + message;
        if (newChat) db.prepare("UPDATE web_project_chat SET body_digest=? WHERE request=?").run(sha256(body),id);
        const response = newChat
          ? await call(["orchestration","send","--environment","local","--run",runId,"--from",senderHandle,
              "--to","bot:"+target.bot,"--chat","new","--type","handoff","--subject",subject,"--body-file","-","--json"],
              Buffer.from(body,"utf8"))
          : await call(["agent","send","--id","orca_session_id:"+target.chat,"--text="+message,...localJson]);
        const result = response?.result;
        const receipt = newChat
          ? (/^msg_[a-z0-9]+$/i.test(result?.messageId ?? "") ? result.messageId : null)
          : result?.status === "accepted" && result.receipt?.orcaSessionId === target.chat
            && /^[a-f0-9-]{36}$/i.test(result.receipt?.requestId ?? "") ? result.receipt.requestId : null;
        if (response?.ok && receipt) {
          update.run("sent",receipt,id);
          if (visit && includeBrief) {
            storeVisit.run(...visit,briefHash,Date.now());
            trimVisits.run(ownerId,projectId,ownerId,projectId);
          }
          return newChat ? resolveChat(id,target.bot,"sent") : {state:"sent",chatId:target.chat};
        }
      } catch { /* An uncertain delivery can already exist in Orca. */ }
      db.prepare("UPDATE web_request SET state='unknown' WHERE id=? AND state='pending'").run(id);
      return newChat ? resolveChat(id,target.bot,read.get(id).state) : {state:read.get(id).state,chatId:target.chat};
    },
    close: () => db.close(),
  };
}

export async function submitWorkRequest(request, authenticate, intake, readForm) {
  if (!await authenticate(request) || request.headers.get("origin") !== new URL(request.url).origin
    || request.headers.get("sec-fetch-site") === "cross-site") return {status:403};
  if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") return {status:415};
  const body = await readForm();
  if (body === undefined) return {status:413};
  const form = new URLSearchParams(body);
  const [id,title,message] = ["id","title","message"].map(name=>form.get(name)?.trim());
  if ([...form].length!==3 || ["id","title","message"].some(name=>form.getAll(name).length!==1)
    || !requestIdentifier.test(id ?? "") || !title || title.length>80 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)
    || !message || message.length>3000 || message.includes("\0")) return {status:400};
  const {state} = await intake.send(id,title,message);
  return state==="conflict" ? {status:409} : {status:303,location:"/?request="+id+"#requests"};
}
