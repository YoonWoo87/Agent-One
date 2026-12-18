// 비서가 소유자에게 묻지 않고 정한 것을 모아 하루 한 번 "Agent-One 업데이트 소식" 대화로 요약을 보낸다.
import { randomUUID } from "node:crypto";
import { sendLocal } from "./receive-github-review.mjs";
import { SUBJECT } from "./update-briefing.mjs";

const local = ["--environment", "local", "--json"];
const safeId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const day = 24 * 3600_000;
// 한 번에 싣는 결정 수. 남은 것은 다음 요약에 이어서 싣는다.
const perDigest = 40;
const recheck = 10 * 60_000;
const flat = (value, size) => String(value ?? "").replace(/\s+/gu, " ").trim().slice(0, size);

export function digestMessage(rows, date) {
  return [
    `[비서 자율 결정 요약 ${date}] 지난 요약 뒤 비서가 소유자에게 묻지 않고 정한 것입니다.`,
    "이 목록을 소유자에게 짧게 그대로 보여 주세요. 바꾸고 싶은 것이 있으면 해당 Item에서 말해 달라고 한 줄 덧붙이고, 이 대화에서는 다른 일을 하지 마세요.",
    "",
    ...rows.map((row) => `- Item ${row.item} · ${row.kind === "close" ? "닫음" : "결정"} · ${row.text}`),
  ].join("\n");
}

export function openDecisionDigest({ db, scope, call, secretaryBot, send = (input) => sendLocal(input, call) }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_self_decision(
    scope TEXT NOT NULL, at INTEGER NOT NULL, item INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_decision_digest(
    scope TEXT PRIMARY KEY, chat TEXT, sent_at INTEGER NOT NULL DEFAULT 0, upto INTEGER NOT NULL DEFAULT 0,
    pending_request TEXT, pending_message TEXT, pending_upto INTEGER, pending_submitted INTEGER NOT NULL DEFAULT 0) STRICT;`);
  db.prepare("INSERT INTO runtime_decision_digest(scope) VALUES(?) ON CONFLICT DO NOTHING").run(scope);
  const state = db.prepare("SELECT * FROM runtime_decision_digest WHERE scope=?");
  const update = (fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE runtime_decision_digest SET ${keys.map((key) => key + "=?").join(",")} WHERE scope=?`)
      .run(...keys.map((key) => fields[key]), scope);
  };
  const insert = db.prepare("INSERT INTO runtime_self_decision(scope,at,item,kind,text) VALUES(?,?,?,?,?)");
  const unsent = db.prepare("SELECT rowid,item,kind,text FROM runtime_self_decision WHERE scope=? AND rowid>? ORDER BY rowid LIMIT ?");

  function record({ item, kind, text, at = Date.now() }) {
    insert.run(scope, at, item, kind, flat(text, 300));
  }

  let nextCheck = 0;
  // now는 시험에서 바꿔 넣는다. 하루가 지나지 않았거나 실을 결정이 없으면 Orca를 부르지 않는다.
  async function tick(now = Date.now()) {
    const bot = secretaryBot();
    if (!safeId.test(bot ?? "")) return { state: "idle" };
    const saved = state.get(scope);
    if (now - saved.sent_at < day) return { state: "idle" };
    // 응답을 잃은 요약이 있으면 같은 목록·같은 요청 ID로 다시 보낸다.
    const pending = saved.pending_request && saved.pending_message
      ? { request: saved.pending_request, message: saved.pending_message, upto: saved.pending_upto } : null;
    const rows = pending ? [] : unsent.all(scope, saved.upto, perDigest);
    if ((!pending && !rows.length) || now < nextCheck) return { state: "idle" };
    nextCheck = now + recheck;
    const list = await call(["bot", "chats", "--bot", bot, ...local]);
    if (!list?.ok || !Array.isArray(list.result?.chats)) return { state: "unavailable" };
    // 소식 대화는 업데이트 브리핑이 연다. 아직 없으면 결정은 남겨 두고 다음에 보낸다.
    const open = list.result.chats.filter((chat) => !chat.closed && chat.title === SUBJECT);
    const chat = open.find((candidate) => candidate.id === saved.chat)
      ?? open.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0];
    if (!chat || !safeId.test(chat.id ?? "")) return { state: "waiting_for_chat" };
    const sending = pending ?? {
      request: randomUUID(), message: digestMessage(rows, new Date(now).toISOString().slice(0, 10)), upto: rows.at(-1).rowid,
    };
    if (!pending) update({ pending_request: sending.request, pending_message: sending.message, pending_upto: sending.upto, pending_submitted: 0 });
    const target = "orca_session_id:" + chat.id;
    let reply;
    if (saved.pending_submitted && pending) {
      reply = await call(["agent", "send", target, sending.message, "--retry-request", sending.request, ...local]);
      if (reply?.error?.code === "retry_not_replayable" && reply.error.data?.effectsApplied === false) {
        update({ pending_submitted: 0 });
        nextCheck = now;
      }
    } else {
      reply = await send({ target, text: sending.message, requestId: sending.request,
        begin: () => { update({ pending_submitted: 1 }); return true; } });
    }
    if (!reply?.ok) return { state: "unavailable" };
    update({ chat: chat.id, sent_at: now, upto: sending.upto, pending_request: null, pending_message: null, pending_upto: null, pending_submitted: 0 });
    return { state: "sent", chat: chat.id, upto: sending.upto };
  }
  return { record, tick };
}
