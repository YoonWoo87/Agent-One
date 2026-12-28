// 소유자가 Item 질문에 한 답을 모아, 비슷한 질문을 다시 올리기 전에 지난 답을 보여 준다. 모델을 부르지 않는다.
import { chosenAnswers } from "./owner-approval.mjs";

const local = ["--environment", "local", "--json"];
const eventId = /^e[1-9]\d*$/u;
const minute = 60_000, day = 24 * 60 * minute;
// 답을 기다리는 질문은 5분 뒤 다시 보고, 오래될수록 드물게 본다. 석 달이 지나면 답이 없는 것으로 둔다.
const every = 5 * minute, perRun = 3, maxPages = 40, kept = 90 * day;
// 질문 둘이 이만큼 닮으면 같은 일을 묻는 것으로 보고 다시 읽게 한다. 찾기에서는 더 느슨하게 보여 준다.
const same = 0.5, related = 0.3;

// 띄어쓰기와 숫자, 부호를 뺀 두 글자 묶음. 한국어는 조사가 붙어 낱말로 견주면 놓친다.
const pairs = (value) => {
  const letters = [...String(value).toLowerCase().replace(/[^\p{L}]/gu, "")];
  return new Set(letters.slice(1).map((letter, index) => letters[index] + letter));
};
// 찾는 말의 묶음 가운데 지난 질문과 답에 들어 있는 비율. 찾는 말은 짧고 질문은 길어 서로 겹친 비율로 견주면 놓친다.
export function mentions(query, text) {
  const wanted = pairs(query), found = pairs(text);
  return wanted.size ? [...wanted].filter((pair) => found.has(pair)).length / wanted.size : 0;
}
// 두 질문이 서로 겹치는 비율.
export function likeness(a, b) {
  const one = pairs(a), two = pairs(b);
  if (!one.size || !two.size) return 0;
  return 2 * [...one].filter((pair) => two.has(pair)).length / (one.size + two.size);
}

export function openOwnerAnswers({ db, scope, call, kinds }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_owner_answer(
    scope TEXT NOT NULL, item TEXT NOT NULL, asked_at INTEGER NOT NULL, question TEXT NOT NULL, checked_at INTEGER NOT NULL,
    item_number INTEGER, kind TEXT, ask_event TEXT, answer TEXT, answered_at INTEGER, PRIMARY KEY(scope,item,asked_at)) STRICT`);
  const byLabel = new Map(Object.entries(kinds).map(([kind, label]) => [label, kind]));
  const waiting = db.prepare(`SELECT q.item,q.question,q.asked_at,a.ask_event,a.checked_at FROM runtime_item_question q
    LEFT JOIN runtime_owner_answer a ON a.scope=q.scope AND a.item=q.item AND a.asked_at=q.asked_at
    WHERE q.scope=? AND q.asked_at>? AND a.answer IS NULL ORDER BY q.asked_at DESC`);
  const save = db.prepare(`INSERT INTO runtime_owner_answer VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope,item,asked_at) DO UPDATE SET
    checked_at=excluded.checked_at,item_number=coalesce(excluded.item_number,item_number),kind=coalesce(excluded.kind,kind),
    ask_event=coalesce(excluded.ask_event,ask_event),answer=excluded.answer,answered_at=excluded.answered_at`);
  const answered = db.prepare("SELECT item,item_number,question,kind,answer,answered_at FROM runtime_owner_answer WHERE scope=? AND answer IS NOT NULL");

  async function read({ item: uid, question, ask_event }) {
    // 지난번에 찾은 질문이 있으면 그 바로 앞부터 읽는다.
    const start = Number(ask_event?.slice(1)) - 1;
    let after = start > 0 ? "e" + start : undefined, ask, number;
    const found = () => ({ number, kind: ask?.kind, askEvent: ask?.id });
    for (let page = 0; page < maxPages; page++) {
      const reply = await call(["bot", "item", "show", uid, ...(after ? ["--after", after] : []), ...local]);
      const view = reply?.ok && reply.result;
      if (view?.item?.uid !== uid || !Array.isArray(view.events)) return undefined;
      number = view.item.number;
      for (const event of view.events) {
        if (event.data?.ask?.questions?.some(({ prompt }) => String(prompt).trim() === question)) {
          const label = /^질문 종류 — (.+)$/mu.exec(String(event.data.ask.context ?? ""))?.[1].trim();
          ask = { id: event.id, kind: byLabel.get(label) ?? null, asked: event.data.ask };
        } else if (event.kind === "commented" && event.actor?.kind === "owner" && String(event.data?.text ?? "").trim() &&
            ask && (!eventId.test(event.data.answers ?? "") || event.data.answers === ask.id)) {
          // 카드에 질문이 여럿이면 이 질문의 답만 고른다. 카드 밖 댓글은 그대로 답으로 본다.
          const chosen = event.data.answers ? chosenAnswers(event, ask.asked) : [];
          const text = (chosen.find(({ prompt }) => prompt === question)?.label ?? event.data.text).replace(/\s+/gu, " ").trim().slice(0, 500);
          return { ...found(), answer: text, at: Number.isFinite(event.at) ? event.at : Date.now() };
        }
      }
      if (!view.nextCursor || view.nextCursor === after) break;
      after = view.nextCursor;
    }
    return found();
  }

  async function collect(now = Date.now()) {
    const due = waiting.all(scope, now - kept).filter((row) => row.checked_at === null || now - row.checked_at >= Math.max(every, (now - row.asked_at) / 10));
    for (const row of due.slice(0, perRun)) {
      const result = await read(row).catch(() => undefined);
      save.run(scope, row.item, row.asked_at, row.question, now, result?.number ?? null, result?.kind ?? null,
        result?.askEvent ?? null, result?.answer ?? null, result?.at ?? null);
    }
  }

  const similar = (score, least, { kind, notItem } = {}) => answered.all(scope)
    .filter((row) => row.item !== notItem && (!kind || row.kind === kind))
    .map((row) => ({ row, score: score(row) })).filter((entry) => entry.score >= least)
    .sort((a, b) => b.score - a.score || b.row.answered_at - a.row.answered_at).slice(0, 5).map(({ row }) => shown(row));
  const shown = (row) => ({ itemNumber: row.item_number, question: row.question, answer: row.answer, ...(row.kind ? { kind: row.kind } : {}),
      answeredAt: new Date(row.answered_at).toISOString() });
  // 낱말이 달라 찾지 못해도 비서가 직접 견줄 수 있게 최근 답을 따로 보여 준다(2026-12-28: 다른 프로젝트의 같은 설치 승인을 놓침).
  function find(query) {
    const answers = similar((row) => mentions(query ?? "", row.question + " " + row.answer), related);
    return answers.length ? { answers } : { answers, recent: answered.all(scope).sort((a, b) => b.answered_at - a.answered_at).slice(0, 5).map(shown),
      next: "비슷한 질문을 찾지 못해 최근 답을 보여 줍니다. 같은 종류의 결정이 있는지만 견주고, 관련이 없으면 지난 답이 없는 것으로 보세요." };
  }
  return { collect, find,
    sameAsked: (question, kind, notItem) => similar((row) => likeness(row.question, question), same, { kind, notItem }).slice(0, 3) };
}
