// Keep delivery receipts separate from the production goal ledger.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute } from "node:path";
import { compatibleOrca } from "../../packages/orca-adapter/cli.mts";

export function openWorkIntake(path, config, call = compatibleOrca(config.orcaExecutable)) {
  const { secretaryBot, runId, senderHandle } = config;
  if (!/^[a-z0-9-]{12,128}$/i.test(secretaryBot) || !/^run_[a-z0-9]+$/i.test(runId)
    || !/^term_[a-z0-9_-]+$/i.test(senderHandle) || !isAbsolute(config.orcaExecutable)) {
    throw new Error("Configure the registered Orca secretary and report Run");
  }
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS web_request(
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, title TEXT NOT NULL,
      created TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','sent','unknown')), receipt TEXT
    ) STRICT`);
  const insert = db.prepare("INSERT INTO web_request VALUES(?,?,?,?,'pending',NULL) ON CONFLICT DO NOTHING");
  const read = db.prepare("SELECT digest,state FROM web_request WHERE id=?");
  const update = db.prepare("UPDATE web_request SET state=?,receipt=? WHERE id=?");
  return {
    recent: () => db.prepare("SELECT id,title,created,state,receipt FROM web_request ORDER BY rowid DESC LIMIT 5").all(),
    async send(id, title, message, target = {bot:secretaryBot, chat:"new"}) {
      const digest = createHash("sha256").update(JSON.stringify(target.bot===secretaryBot && target.chat==="new" ? [title,message] : [title,message,target.bot,target.chat])).digest("hex");
      const subject = "[Agent-One 웹] "+title+" · "+id.slice(0,8);
      if (!insert.run(id,digest,subject,new Date().toISOString()).changes) {
        const prior=read.get(id);
        return prior?.digest !== digest ? "conflict" : prior.state === "sent" ? "duplicate" : prior.state;
      }
      try {
        const session = "orca_session_id:" + target.chat;
        const newChat = target.chat === "new";
        const response = newChat
          ? await call(["orchestration","send","--environment","local","--run",runId,"--from",senderHandle,
              "--to","bot:"+target.bot,"--chat","new","--type","handoff","--subject",subject,"--body-file","-","--json"],
              Buffer.from("사용자가 웹에서 시작한 새 대화입니다. 아래 메시지에 대한 답변을 이 대화에 사용자에게 직접 작성하세요. 봇 간 접수 회신은 필요하지 않습니다.\n\n" + message,"utf8"))
          : await call(["agent","send","--id",session,"--text="+message,"--environment","local","--json"]);
        const result = response?.result;
        const receipt = newChat
          ? (/^msg_[a-z0-9]+$/i.test(result?.messageId ?? "") ? result.messageId : null)
          : result?.status === "accepted" && result.receipt?.orcaSessionId === target.chat
            && /^[a-f0-9-]{36}$/i.test(result.receipt?.requestId ?? "") ? result.receipt.requestId : null;
        if (response?.ok && receipt) {
          update.run("sent",receipt,id);
          return "sent";
        }
      } catch { /* An uncertain delivery can already exist in Orca. */ }
      update.run("unknown",null,id);
      return "unknown";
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
    || !/^[a-f0-9-]{36}$/u.test(id ?? "") || !title || title.length>80 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)
    || !message || message.length>3000 || message.includes("\0")) return {status:400};
  const outcome = await intake.send(id,title,message);
  return outcome==="conflict" ? {status:409} : {status:303,location:"/?request="+id+"#requests"};
}
