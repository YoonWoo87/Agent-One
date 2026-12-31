// 비서가 소유자에게 묻지 않고 정한 것, Item의 시간이 간 곳, 소유자만 할 수 있는 확인을 모아 하루 한 번 "Agent-One 업데이트 소식" 대화로 요약을 보낸다.
import { randomUUID } from "node:crypto";
import { sendLocal } from "./receive-github-review.mjs";
import { SUBJECT } from "./update-briefing.mjs";

const local = ["--environment", "local", "--json"];
const safeId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const day = 24 * 3600_000;
// 한 번에 싣는 결정 수. 남은 것은 다음 요약에 이어서 싣는다.
// 하루에 정하는 것이 40건을 넘어 요약이 며칠씩 밀렸다(2026-12-28: 133건). 줄은 짧게 하고 화면 결정만 볼 곳까지 싣는다.
const perDigest = 100, lineSize = 140;
const recheck = 10 * 60_000;
// 소유자만 할 수 있는 확인은 일을 막지 않는다. 이 기간 동안 하루 요약에 보여 주고, 답이 없으면 확인하지 않은 채로 내린다.
const checkKept = 7 * day;
const kinds = { close: "닫음", screen: "화면(먼저 만듦)" };
const flat = (value, size) => String(value ?? "").replace(/\s+/gu, " ").trim().slice(0, size);

// 같은 Item에 같은 결정이 되풀이되면 마지막 것 한 줄로 묶는다.
function merged(rows) {
  const lines = new Map();
  for (const row of rows) {
    const key = `${row.item}|${row.kind}|${row.text}`, count = (lines.get(key)?.count ?? 0) + 1;
    lines.delete(key);
    lines.set(key, { row, count });
  }
  return [...lines.values()];
}
// 정한 날을 적어 이미 끝난 일이 앞으로 할 일처럼 읽히지 않게 한다.
const when = (at) => { const date = new Date(at); return at ? ` (${date.getMonth() + 1}월 ${date.getDate()}일에 정함)` : ""; };

export function digestMessage(rows, date, checks = [], report = [], issues = [], memory = [], cycle = []) {
  return [
    `[비서 자율 결정 요약 ${date}] 지난 요약 뒤 비서가 소유자에게 묻지 않고 정한 것입니다.`,
    "이 목록을 소유자에게 짧게 그대로 보여 주세요. 바꾸고 싶은 것이 있으면 해당 Item에서 말해 달라고 한 줄 덧붙이고, 이 대화에서는 아래에 적힌 것 말고 다른 일을 하지 마세요.",
    "",
    ...(cycle.length ? ["매주 개선입니다. 소유자에게는 한 줄로만 알리고, 적힌 일은 비서가 이번 차례에 처리하세요.", ...cycle.map((line) => `- ${line}`), ""] : []),
    ...(rows.length > 20 ? ["많으므로 화면(먼저 만듦)은 하나씩 모두, 나머지는 Item마다 한 줄로 묶어 스무 줄 안으로 보여 주세요. 자세한 내용은 각 Item에 있다고 적으세요."] : []),
    ...(rows.length ? [] : ["- 새로 정한 것이 없습니다."]), ...merged(rows).map(({ row, count }) => `- Item ${row.item} · ${kinds[row.kind] ?? "결정"} · ${row.kind === "screen" || row.text.length <= lineSize ? row.text : row.text.slice(0, lineSize).toWellFormed() + "…"}${when(row.at)}${count > 1 ? ` (같은 결정 ${count}번)` : ""}`),
    ...(report.length ? ["", "지난 요약 뒤 Item의 시간이 간 곳입니다. 풀리지 않은 대기에 소유자의 답이나 조치가 필요한 것이 있으면 그 Item을 먼저 말해 주세요.",
      ...report.map((line) => `- ${line}`)] : []),
    ...(issues.length ? ["", "봇들이 지시에 낸 이의와 제안, 비서의 답입니다. 소유자가 비서와 다르게 정하면 issue_board의 answer에 그 말을 ownerSaid로 적고 해당 Item에 반영하세요. 이의는 모두, 제안은 같은 것끼리 묶어 도움이 클 것부터 다섯 가지 안으로 소유자에게 보여 주세요. 제안을 통째로 빼지 마세요.",
      ...(issues.some((line) => line.endsWith("비서가 아직 답하지 않음")) ? ["'비서가 아직 답하지 않음'이 붙은 것은 보여 주기 전에 이 대화에서 원인을 확인해 issue_board의 answer로 먼저 답하고, 그 답과 함께 보여 주세요."] : []),
      ...issues.map((line) => `- ${line}`)] : []),
    ...(memory.length ? ["", "봇들이 모든 배정에서 따르는 소유자의 작업 방식 가운데 바뀐 것입니다. '확인 필요'는 소유자에게 이렇게 기억할지 한 번에 묻고, 답을 owner_profile의 confirm이나 withdraw로 적으세요.",
      ...memory.map((line) => `- ${line}`)] : []),
    ...(checks.length ? ["", "소유자만 할 수 있는 확인입니다. 급하지 않으며 답이 없어도 일은 계속됩니다. 소유자가 이 대화에서 결과를 말하면 owner_checks의 settle로 적고, 안 된다고 하면 고칠 Item을 하나 만드세요.",
      ...checks.map((check) => `- 확인 ${check.id} · Item ${check.item} · ${check.text}`)] : []),
  ].join("\n");
}

export function openDecisionDigest({ db, scope, call, secretaryBot, timeReport = () => [], issueReport = () => [], memoryReport = () => [], cycleReport = () => [], send = (input) => sendLocal(input, call) }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_self_decision(
    scope TEXT NOT NULL, at INTEGER NOT NULL, item INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_decision_digest(
    scope TEXT PRIMARY KEY, chat TEXT, sent_at INTEGER NOT NULL DEFAULT 0, upto INTEGER NOT NULL DEFAULT 0,
    pending_request TEXT, pending_message TEXT, pending_upto INTEGER, pending_submitted INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_owner_check(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, item INTEGER NOT NULL, text TEXT NOT NULL,
    at INTEGER NOT NULL, result TEXT, settled_at INTEGER) STRICT;`);
  db.prepare("INSERT INTO runtime_decision_digest(scope) VALUES(?) ON CONFLICT DO NOTHING").run(scope);
  const state = db.prepare("SELECT * FROM runtime_decision_digest WHERE scope=?");
  const update = (fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE runtime_decision_digest SET ${keys.map((key) => key + "=?").join(",")} WHERE scope=?`)
      .run(...keys.map((key) => fields[key]), scope);
  };
  const insert = db.prepare("INSERT INTO runtime_self_decision(scope,at,item,kind,text) VALUES(?,?,?,?,?)");
  const unsent = db.prepare("SELECT rowid,at,item,kind,text FROM runtime_self_decision WHERE scope=? AND rowid>? ORDER BY rowid LIMIT ?");

  function record({ item, kind, text, at = Date.now() }) {
    insert.run(scope, at, item, kind, flat(text, 1200));
  }

  const openChecks = (now = Date.now()) => db.prepare("SELECT id,item,text FROM runtime_owner_check WHERE scope=? AND result IS NULL AND at>? ORDER BY id")
    .all(scope, now - checkKept).map((row) => ({ ...row }));
  // 실기기 확인처럼 소유자만 할 수 있지만 일을 막지 않는 확인을 적거나, 소유자가 말한 결과를 적는다.
  function ownerChecks({ add, settle, itemNumber }) {
    if (add !== undefined) {
      if (!Number.isSafeInteger(itemNumber) || itemNumber < 1 || !flat(add, 300)) throw Error("add needs itemNumber and one to 300 characters");
      const text = flat(add, 300);
      const same = db.prepare("SELECT 1 FROM runtime_owner_check WHERE scope=? AND item=? AND text=? AND result IS NULL").get(scope, itemNumber, text);
      if (!same) db.prepare("INSERT INTO runtime_owner_check(scope,item,text,at) VALUES(?,?,?,?)").run(scope, itemNumber, text, Date.now());
    }
    if (settle !== undefined && !(flat(settle?.result, 300) && db.prepare("UPDATE runtime_owner_check SET result=?,settled_at=? WHERE scope=? AND id=? AND result IS NULL")
      .run(flat(settle.result, 300), Date.now(), scope, settle.id).changes)) return { state: "check_not_found", open: openChecks() };
    return { state: "listed", open: openChecks() };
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
    const checks = pending ? [] : openChecks(now);
    // 오래 보내지 못했어도 최근 이틀만 본다.
    const report = pending ? [] : timeReport(Math.max(saved.sent_at, now - 2 * day), now);
    const issues = pending ? [] : issueReport(Math.max(saved.sent_at, now - 2 * day), now);
    const cycle = pending ? [] : cycleReport(Math.max(saved.sent_at, now - 2 * day), now);
    const memory = pending ? [] : memoryReport(Math.max(saved.sent_at, now - 2 * day));
    if ((!pending && !rows.length && !checks.length && !report.length && !issues.length && !memory.length && !cycle.length) || now < nextCheck) return { state: "idle" };
    nextCheck = now + recheck;
    const list = await call(["bot", "chats", "--bot", bot, ...local]);
    if (!list?.ok || !Array.isArray(list.result?.chats)) return { state: "unavailable" };
    // 소식 대화는 업데이트 브리핑이 연다. 아직 없으면 결정은 남겨 두고 다음에 보낸다.
    const open = list.result.chats.filter((chat) => !chat.closed && chat.title === SUBJECT);
    const chat = open.find((candidate) => candidate.id === saved.chat)
      ?? open.sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0];
    if (!chat || !safeId.test(chat.id ?? "")) return { state: "waiting_for_chat" };
    const sending = pending ?? {
      request: randomUUID(), message: digestMessage(rows, new Date(now).toISOString().slice(0, 10), checks, report, issues, memory, cycle), upto: rows.at(-1)?.rowid ?? saved.upto,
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
  return { record, tick, ownerChecks };
}
