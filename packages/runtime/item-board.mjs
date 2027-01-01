// 열린 Item이 어느 단계에 있고 누가 일하는지 5분마다 남긴 기록으로 보여 주는 읽기 전용 화면. Claude 사용량과 메모리만 열 때 읽는다. 모델과 Orca를 부르지 않는다.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { orcaData } from "./claude-models.mjs";
import { capacityLimits, pcLimits, readPc } from "./work-capacity.mjs";

const minute = 60_000, hour = 60 * minute;
// 5분마다 새로 확인하므로, 이만큼 지나면 화면의 상태를 지금 상태로 믿지 않게 알린다.
const staleAfter = 15 * minute;
const historySince = 48 * hour, historyRows = 12;
const deployed = new Set(["succeeded", "deployed"]), deployEnded = new Set([...deployed, "failed", "prepared", "needs_rebase", "recovery_required"]);
const roles = { secretary: "비서", software_pm: "개발 PM", ui_ux_pm: "디자인 PM", quant_pm: "퀀트 PM", audit_pm: "감사 PM", ot: "검수 봇", technical_research: "기술조사 봇", wiki: "도서관 봇" };
const spanNames = { assigned: "맡긴 봇이 움직이지 않음", owner: "내 답을 기다림", slot: "실행 자리나 NAS 차례를 기다림", bundle: "실을 수정을 모음", hold: "정한 시각이나 외부 일을 기다림", planned: "시작 전", empty: "맡긴 봇 없음" };
export const steps = ["접수", "작업", "검수", "배포", "확인"];
const requestStages = { new: "아직 시작하지 않음", next: "고침 끝, 다음 배포에 나감", shipping: "배포하고 확인하는 중", out: "배포에서 빠져 다시 고쳐야 함", check: "끝났지만 되는지 아직 확인하지 않음", later: "뒤로 미루심", works: "되는 것을 확인함" };
const groups = [
  ["me", "내 차례", "답하거나 확인하시면 이어집니다."],
  ["still", "움직임 없음", "맡긴 봇이 없거나, 맡긴 뒤 움직임이 보이지 않습니다. 비서가 다시 확인합니다."],
  ["go", "일하는 중", "Orca에서 봇이 실제로 움직이는 것을 본 Item입니다."],
  ["wait", "기다리는 중", "순서나 정해 둔 시각이 오면 이어집니다."],
  ["plan", "시작 전", "아직 시작하지 않았거나 뒤로 미룬 Item입니다."],
];

const two = (value) => String(value).padStart(2, "0");
const clock = (at) => { const d = new Date(at); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const when = (at, now) => sameDay(at, now) ? clock(at) : `${new Date(at).getMonth() + 1}월 ${new Date(at).getDate()}일 ${clock(at)}`;
const lasting = (ms) => ms < hour ? `${Math.max(1, Math.round(ms / minute))}분째` : ms < 24 * hour ? `${Math.floor(ms / hour)}시간째` : `${Math.floor(ms / 24 / hour)}일째`;
// 대화 이름 "[개발] 프로젝트 · 주제 · 식별값"에서 주제만 보인다.
const topic = (title) => String(title ?? "").replace(/^\[[^\]]*\]\s*/u, "").split(" · ")
  .filter((part) => part && !/^[0-9a-f]{8}$/u.test(part) && !/^(?:비서|개발|디자인|퀀트|감사|검수|조사|도서관)(?: PM| 봇)?$|^UI\/UX PM$/u.test(part)).at(-1) ?? "";

const cut = (text, most) => typeof text !== "string" ? "" : text.length > most ? `${text.slice(0, most).toWellFormed()}…` : text;

// Orca가 창이 앞에 있을 때 적어 두는 Claude 사용량과 이 PC의 메모리. 읽지 못한 값은 화면에서 뺀다.
export function readRoom({ dataDir = orcaData(), pc = readPc } = {}) {
  let series;
  try { series = JSON.parse(readFileSync(join(dataDir, "orca-usage-readings.json"), "utf8")).series; } catch { /* Orca가 아직 적지 않았다. */ }
  const usage = [["session", "5시간"], ["weekly", "주간"]].flatMap(([id, name]) => {
    const point = series?.[`local|claude|default|${id}`]?.points?.at(-1);
    return point ? [{ name, readAt: point[0] * 1000, percent: Math.round(point[1]), resetAt: point[2] * 1000 }] : [];
  });
  return { usage, freeMemory: pc().freeMemory };
}

export function openItemBoard({ db, scope, itemGoals, room = readRoom, requests = () => [] }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_item_board(
    scope TEXT NOT NULL, item TEXT NOT NULL, item_number INTEGER NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
    wait TEXT NOT NULL, question TEXT NOT NULL, chat TEXT NOT NULL, working TEXT NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY(scope,item)) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_item_board_more(scope TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT`);

  // 시간 장부가 Item 목록을 끝까지 읽었을 때 같은 트랜잭션에서 부른다.
  function save(items, workingOf, now, working = new Set()) {
    db.prepare("DELETE FROM runtime_item_board WHERE scope=?").run(scope);
    const add = db.prepare("INSERT OR REPLACE INTO runtime_item_board VALUES(?,?,?,?,?,?,?,?,?,?)");
    for (const item of items) {
      add.run(scope, item.uid, item.number, String(item.title ?? ""), String(item.status ?? ""), String(item.wait?.text ?? ""),
        cut(item.question?.text, 3000), String(item.chat?.id ?? ""), JSON.stringify(workingOf(item)), now);
    }
    // 실행 자리는 work-capacity와 같이 PC 전체에서 배정을 맡아 일하는 대화로 센다.
    const seats = new Set(query("SELECT chat FROM runtime_assignment WHERE sending=1").map((row) => row.chat).filter((chat) => working.has(chat))).size;
    db.prepare("INSERT OR REPLACE INTO runtime_item_board_more VALUES(?,?)").run(scope, JSON.stringify({ seats, items: Object.fromEntries(items.map((item) => [item.uid, {
      goal: cut(item.doneMeans, 2000),
      asks: (item.question?.decisions ?? []).map(({ question, replies }) => ({ question: cut(question, 600),
        replies: (replies ?? []).map(({ label, recommended }) => ({ label: cut(label, 200), recommended: recommended === true })) })) }])) }));
  }

  function query(sql, ...values) {
    try { return db.prepare(sql).all(...values); } catch { return []; /* 그 기능의 원장이 없는 설치 */ }
  }
  // Item에 묶인 목표와, 막힌 원인을 풀려고 따로 맡긴 배정.
  function assignmentsOf(uid) {
    const columns = "rowid AS id,role,title,chat,sending,sending_at,reply IS NOT NULL AS replied,replied_at";
    const rows = [...itemGoals(uid).flatMap(({ goal, revision }) => query(`SELECT ${columns} FROM runtime_assignment WHERE scope=? AND goal=? AND revision=?`, scope, goal, revision)),
      ...query("SELECT assignment,plan FROM runtime_item_repair WHERE scope=? AND item=? AND assigned=1", scope, uid).flatMap(({ assignment, plan }) => {
        const { goalId, revision } = JSON.parse(plan);
        return query(`SELECT ${columns} FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?`, scope, goalId, revision, assignment);
      })];
    return [...new Map(rows.filter((row) => row.sending).map((row) => [row.id, row])).values()].sort((a, b) => a.id - b.id);
  }

  // 마지막으로 맡긴 역할과 배포 기록으로만 정한다. 배포 기록 없이 확인만 남은 Item은 앞 단계로 보인다.
  function stepOf(uid, sent, now) {
    const requests = query("SELECT last_state,updated_at FROM runtime_nas_request WHERE scope=? AND item_uid=?", scope, uid);
    if (requests.some((row) => !deployEnded.has(row.last_state) && now - (row.updated_at ?? 0) < 2 * hour) ||
        query("SELECT 1 FROM runtime_nas_queue WHERE scope=? AND item_uid=?", scope, uid).length) return 3;
    const last = sent.at(-1);
    const live = Math.max(0, ...requests.filter((row) => deployed.has(row.last_state)).map((row) => row.updated_at ?? 0),
      ...query("SELECT applied_at FROM runtime_release_entry WHERE scope=? AND bundle=? AND state='applied'", scope, uid).map((row) => row.applied_at ?? 0));
    if (live && !(last?.role === "ot" && last.sending_at > live)) return 4;
    return !last ? 0 : last.role === "ot" ? 2 : 1;
  }

  function read(now = Date.now()) {
    const board = query("SELECT * FROM runtime_item_board WHERE scope=? ORDER BY item_number", scope);
    const more = JSON.parse(query("SELECT body FROM runtime_item_board_more WHERE scope=?", scope)[0]?.body ?? "{}");
    const open = new Map(query("SELECT * FROM runtime_item_time WHERE scope=? AND ended_at IS NULL", scope).map((row) => [row.item, row]));
    const cards = board.map((row) => {
      const time = open.get(row.item), state = time?.state, sent = assignmentsOf(row.item), working = JSON.parse(row.working);
      const active = sent.filter((entry) => working.includes(entry.chat) && !entry.replied);
      return { row, time, state, sent, active, working, step: stepOf(row.item, sent, now) };
    });
    // 비서 대화가 일하는 것은 대화의 사실이다. 그 대화의 Item이 하나일 때만 그 Item의 일로 본다.
    const secretaryOnly = (card) => card.state === "work" && !card.working.length;
    const shared = (card) => cards.filter((other) => secretaryOnly(other) && other.row.chat === card.row.chat).length > 1;
    const groupOf = new Map(cards.map((card) => [card, card.state === "owner" || card.state === "hold" && /소유자/u.test(card.row.wait) ? "me"
      : secretaryOnly(card) ? (shared(card) ? "still" : "go") : card.state === "work" ? "go"
      : ["item", "slot", "hold"].includes(card.state) ? "wait" : ["planned", "bundle"].includes(card.state) ? "plan" : "still"]));
    const nameOf = Object.fromEntries(groups.map(([id, name]) => [id, name]));
    const groupByNumber = new Map(cards.map((card) => [card.row.item_number, nameOf[groupOf.get(card)]]));

    // 화면에 쓰지 않아도 되는 앞머리와 ID를 대기 메모에서 뺀다.
    function waitText(card) {
      const text = card.row.wait, other = /^Agent-One \[item:(\d+):[^\]]*\] Item \d+(.*)$/su.exec(text);
      if (other) return { note: `${other[1]}번${other[2]}`, where: groupByNumber.get(Number(other[1])) };
      const paused = /^Agent-One 대기 · (?:(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})까지 · )?(.*)$/su.exec(text);
      if (!paused) return { note: text };
      return { note: (paused[1] ? `${when(new Date(`${paused[1]}T${paused[2]}`).getTime(), now)} · ` : "") + paused[3], reason: paused[3].trim() };
    }

    function line(card) {
      const { state, time, active, row } = card, since = time ? lasting(now - time.started_at) : "";
      if (active.length) return { who: [...new Set(active.map((entry) => roles[entry.role] ?? "담당 봇"))].join(", "),
        text: `${topic(active.at(-1).title)} · ${lasting(now - (active.at(-1).sending_at ?? time.started_at))}` };
      // 확인한 뒤에 회신이 왔다. 다음 확인 전까지는 비서가 받을 차례다.
      if (state === "work" && card.working.length) return { who: "비서", text: `${roles[card.sent.at(-1)?.role] ?? "담당 봇"}의 회신을 확인할 차례` };
      if (secretaryOnly(card)) return groupOf.get(card) === "go" ? { who: "비서", text: `처리 중 · ${lasting(now - Math.max(time.started_at, ...card.sent.map((entry) => entry.replied_at ?? 0)))}` } : { text: "비서 대화는 일하는 중이지만 이 Item의 일인지는 알 수 없음" };
      if (state === "owner") return { text: `질문에 답을 기다림 · ${since}` };
      if (state === "assigned") {
        const last = card.sent.filter((entry) => !entry.replied).at(-1);
        return { text: `${roles[last?.role] ?? "담당 봇"}에게 맡겼지만 움직임 없음 · ${since}` };
      }
      if (state === "slot") return { text: `실행 자리나 NAS 차례를 기다림 · ${since}` };
      if (state === "bundle") return { text: "실을 수정을 모으는 중" };
      if (state === "planned") return { text: card.sent.length ? "뒤로 미룸" : "아직 맡기지 않음" };
      if (row.wait && ["item", "hold"].includes(state)) { const { note, where } = waitText(card); return { text: note, where }; }
      if (state === "hold") return { text: `외부 문제나 예약된 시각을 기다림 · ${since}` };
      return { text: `지금 맡긴 봇 없음 · ${since}` };
    }

    function history(card) {
      const from = now - historySince;
      const spans = query("SELECT * FROM runtime_item_time WHERE scope=? AND item=? AND coalesce(ended_at,seen_at)>? ORDER BY started_at", scope, card.row.item, from)
        .filter((span) => span.state !== "work" && (span.ended_at === null || span.ended_at - span.started_at > 6 * minute))
        .map((span) => ({ at: span.started_at, to: span.ended_at, text: span.state === "item" ? `${span.detail}번을 기다림` : spanNames[span.state] }));
      const events = card.sent.flatMap((entry) => [
        ...(entry.sending_at > from ? [{ at: entry.sending_at, text: `${roles[entry.role] ?? "담당 봇"}에게 맡김 · ${topic(entry.title)}` }] : []),
        ...(entry.replied_at > from ? [{ at: entry.replied_at, text: `${roles[entry.role] ?? "담당 봇"}이 회신함` }] : [])]);
      return [...spans, ...events].sort((a, b) => a.at - b.at).slice(-historyRows)
        .map(({ at, to, text }) => ({ time: when(at, now) + (to === undefined ? "" : to === null ? "부터" : `~${sameDay(at, to) ? clock(to) : sameDay(to, now) ? `오늘 ${clock(to)}` : when(to, now)}`), text }));
    }

    function detail(card) {
      const { goal = "", asks = [] } = more.items?.[card.row.item] ?? {}, owner = card.state === "owner";
      return { goal, asks: owner ? asks : [], question: owner && !asks.some((ask) => ask.question === card.row.question) ? card.row.question : "",
        // 날짜만 다르고 이유가 같으면 소유자가 한 번에 풀 수 있다.
        reason: groupOf.get(card) === "me" && !owner ? waitText(card).reason : undefined };
    }

    // 요청은 Item이 닫혀도 확인할 때까지 남으므로 열린 Item 묶음과 따로 보인다.
    const asked = requests(now).map((request) => {
      const card = cards.find((entry) => entry.row.item_number === request.itemNumber), done = request.stage === "works";
      const at = request.stage !== "open" ? requestStages[request.stage] : card ? `${steps[card.step]} 단계 · ${nameOf[groupOf.get(card)]}` : "방금 연결함";
      return { words: request.words, number: request.itemNumber, done, by: request.askedBy, asked: `${new Date(request.at).getMonth() + 1}월 ${new Date(request.at).getDate()}일 요청`,
        text: done ? `${at} · ${request.note}` : request.stage === "new" && request.note ? `다시 고칠 차례 · ${request.note}` : at };
    });

    return { asked, room: { ...room(), seats: more.seats }, checkedAt: board.length ? Math.max(...board.map((row) => row.seen_at))
        : query("SELECT at FROM runtime_item_time_check WHERE scope=?", scope)[0]?.at,
      groups: groups.map(([id, name, about]) => ({ id, name, about, items: cards.filter((card) => groupOf.get(card) === id)
        .map((card) => ({ number: card.row.item_number, title: card.row.title, step: card.step, ...line(card), ...detail(card), history: history(card) })) })) };
  }
  return { save, read };
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/gu, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);

const style = `
:root{color-scheme:light dark;--bg:light-dark(#fff,#121312);--ink:light-dark(#111,#f2f4f2);--sub:light-dark(#565b58,#a9b0ac);--line:light-dark(#d9dddb,#343836);--on:light-dark(#b8f5d0,#1d5a3a);--off:light-dark(#e9eceb,#2a2e2c);--alert:light-dark(#b3261e,#ff9a90)}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 "Noto Sans KR","Malgun Gothic",system-ui,sans-serif;overflow-x:clip;word-break:keep-all;overflow-wrap:anywhere}
.in{max-width:1080px;margin:auto;padding:0 16px}
header{background:var(--on)}header .in{padding-block:22px 18px}
h1{font-size:32px;line-height:1.1;margin:0 0 6px}header p{margin:0}.old{font-weight:700;color:var(--alert)}
nav{display:grid;grid-template-columns:repeat(auto-fit,minmax(64px,1fr));gap:8px;margin-top:18px}
nav a{color:inherit;text-decoration:none;font-size:14px;min-height:44px}nav b{display:block;font-size:34px;line-height:1.1}
h2{font-size:21px;margin:30px 0 2px}h2+p{margin:0 0 8px;color:var(--sub);font-size:14px}
details{border-top:1px solid var(--line)}section details:last-child{border-bottom:1px solid var(--line)}
summary{list-style:none;cursor:pointer;padding:13px 0;display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:6px 24px;align-items:center}
summary::-webkit-details-marker{display:none}summary:focus-visible,a:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.t{font-weight:700}.t span{color:var(--sub);font-weight:500;margin-right:6px}.w{font-size:15px;margin-top:2px}
.w mark{background:var(--on);color:inherit;padding:1px 7px;border-radius:4px;font-weight:700}#still .w{color:var(--alert);font-weight:700}
ol{list-style:none;display:grid;grid-template-columns:repeat(5,1fr);gap:3px;margin:0;padding:0;font-size:13px;color:var(--sub);text-align:center}
ol li::before{content:"";display:block;height:8px;background:var(--off);margin-bottom:3px}
ol .d::before{background:var(--sub)}ol .n{color:var(--ink);font-weight:700}ol .n::before{background:var(--ink)}#go .n::before{background:light-dark(#19a35b,#4fe093)}
#me{background:light-dark(#111,#f2f4f2);color:light-dark(#fff,#111);padding:1px 0 22px;--sub:light-dark(#c4c9c6,#4c524f);--line:light-dark(#444,#c5cac7);--off:light-dark(#3c3f3d,#d3d7d5);--ink:light-dark(#fff,#111)}
ul{margin:0 0 14px;padding:0;list-style:none;font-size:15px}ul li{display:grid;grid-template-columns:150px minmax(0,1fr);gap:12px;padding:3px 0}time{color:var(--sub)}#asked li{padding:9px 0;border-top:1px solid var(--line)}
.q{white-space:pre-wrap;margin:0 0 10px;font-size:15px}.q b{display:block}.room{font-size:14px;margin-top:4px}
.ask{margin:0 0 12px}.ask ul{margin:4px 0 0}.ask li{display:block;padding:5px 0 5px 12px;border-left:3px solid var(--line)}.ask .r{border-color:var(--ink);font-weight:700}
.same>summary{grid-template-columns:minmax(0,1fr)}.same>details{margin-left:16px}.same>details:last-child{border-bottom:0}footer{color:var(--sub);font-size:14px;padding:24px 0 40px}
@media(max-width:700px){summary{grid-template-columns:minmax(0,1fr)}ul li{grid-template-columns:112px minmax(0,1fr)}}`;

// 1분마다, 그리고 화면을 다시 볼 때 내용만 바꾼다. 펴 둔 Item과 보던 자리는 그대로 둔다.
const refresh = `
const load=async()=>{if(document.hidden)return;try{const r=await fetch(location.href,{cache:"no-store"});if(!r.ok)throw 0;
const next=new DOMParser().parseFromString(await r.text(),"text/html").getElementById("page");if(!next)throw 0;
const open=new Set([...document.querySelectorAll("details[open]")].map(d=>d.id));next.querySelectorAll("details").forEach(d=>{d.open=open.has(d.id)});
document.getElementById("page").replaceWith(next)}catch{const p=document.getElementById("checked");p.textContent="연결이 끊겨 예전 상태를 보여 주고 있습니다.";p.className="old"}};
setInterval(load,60000);document.addEventListener("visibilitychange",load);`;

function roomLine({ usage = [], freeMemory, seats } = {}, now) {
  const mark = (text, low) => low ? `<b class="old">${text}</b>` : text;
  const parts = usage.map(({ name, percent, resetAt }) => resetAt <= now ? `${name} 한도는 ${when(resetAt, now)}에 초기화됨`
    : mark(`${name} ${percent}%${percent >= 80 ? ` (${when(resetAt, now)} 초기화)` : ""}`, percent >= 80));
  return [...(parts.length ? [`Claude 사용량 ${parts.join(", ")} · ${when(Math.min(...usage.map((entry) => entry.readAt)), now)}에 읽음`] : []),
    ...(freeMemory === undefined ? [] : [mark(`PC 메모리 ${(freeMemory / 1024 ** 3).toFixed(1)}GB 남음`, freeMemory < pcLimits.freeMemory)]),
    ...(seats === undefined ? [] : [`봇 자리 ${capacityLimits.total}개 중 ${seats}개 사용`])].join(" · ");
}

// 이유가 같은 Item을 처음 나온 자리에 한 장으로 모은다.
function together(items) {
  const sets = new Map();
  for (const item of items) sets.set(item.reason ?? item, [...(sets.get(item.reason ?? item) ?? []), item]);
  return [...sets.values()];
}

export function renderItemBoard({ checkedAt, room, asked = [], groups: shown }, now = Date.now(), nonce = "") {
  const listed = shown.filter((group) => group.items.length || group.id !== "still");
  const stale = !checkedAt || now - checkedAt > staleAfter;
  const checked = !checkedAt ? "아직 확인한 기록이 없습니다." : stale ? `${when(checkedAt, now)} 뒤로 새로 확인하지 못했습니다. 지금 상태와 다를 수 있습니다.` : `${clock(checkedAt)}에 확인한 상태 · 5분마다 새로 확인`;
  const card = (item) => `<details id="i${item.number}"><summary><div><div class="t"><span>${item.number}</span>${escapeHtml(item.title)}</div><div class="w">${item.who ? `<mark>${escapeHtml(item.who)}</mark> ` : ""}${escapeHtml(item.text)}${item.where ? ` (지금 ${escapeHtml(item.where)})` : ""}</div></div>
<ol>${steps.map((step, index) => `<li${index < item.step ? ' class="d"' : index === item.step ? ' class="n" aria-current="step"' : ""}>${step}</li>`).join("")}</ol></summary>${(item.asks ?? []).map((ask) => `<div class="ask"><b>${escapeHtml(ask.question)}</b><ul>${ask.replies.map((reply) => `<li${reply.recommended ? ' class="r"' : ""}>${escapeHtml(reply.label)}${reply.recommended ? " (추천)" : ""}</li>`).join("")}</ul></div>`).join("")}${item.question ? `<p class="q">${escapeHtml(item.question)}</p>` : ""}${item.goal ? `<p class="q"><b>이해한 목표</b>${escapeHtml(item.goal)}</p>` : ""}
<ul>${item.history.map((entry) => `<li><time>${escapeHtml(entry.time)}</time><span>${escapeHtml(entry.text)}</span></li>`).join("") || "<li><span></span><span>최근 이틀 동안 바뀐 것이 없습니다.</span></li>"}</ul></details>`;
  const set = (items) => items.length === 1 ? card(items[0]) : `<details class="same" id="g${items[0].number}"><summary><div><div class="t">${escapeHtml(items[0].reason)}</div><div class="w">Item ${items.length}개가 같은 이유로 기다림 · ${items.map((item) => item.number).join(", ")}</div></div></summary>${items.map(card).join("")}</details>`;
  const waiting = asked.filter((entry) => !entry.done).length;
  const requested = asked.length ? `<section id="asked"><div class="in"><h2>직접 요청하신 것</h2><p>앱이나 운영에서 되는 것을 확인할 때까지 여기 남습니다.</p><ul>${asked.map((entry) => `<li><time>${escapeHtml(entry.asked)}${entry.by ? `<br>${escapeHtml(entry.by)}` : ""}</time><div><div class="t">${entry.number ? `<span>${entry.number}</span>` : ""}${escapeHtml(entry.words)}</div><div class="w">${entry.done ? "✓ " : ""}${escapeHtml(entry.text)}</div></div></li>`).join("")}</ul></div></section>` : "";
  const spare = roomLine(room, now);
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>아이템 대시보드</title><style nonce="${nonce}">${style}</style></head><body><div id="page">
<header><div class="in"><h1>아이템 대시보드</h1><p id="checked"${stale ? ' class="old"' : ""}>${checked}</p>${spare ? `<p class="room">${spare}</p>` : ""}<nav>${asked.length ? `<a href="#asked"><b>${waiting}</b>요청</a>` : ""}${listed.map((group) => `<a href="#${group.id}"><b>${together(group.items).length}</b>${group.name}</a>`).join("")}</nav></div></header>
<main>${requested}${listed.filter((group) => group.items.length).map((group) => `<section id="${group.id}"><div class="in"><h2>${group.name}</h2><p>${group.about}</p>${together(group.items).map(set).join("")}</div></section>`).join("")}</main>
<div class="in"><footer>Item을 누르면 목표와 최근 이틀의 경과가 펴집니다. 이유가 같은 내 차례는 한 장으로 묶어 셉니다. 단계는 마지막에 맡긴 봇과 배포 기록으로 정합니다.</footer></div></div><script nonce="${nonce}">${refresh}</script></body></html>`;
}

// 원문 뷰어와 같은 소유자 확인을 거친 요청에만 답한다.
export function itemBoardPage({ authenticate, allows, read }) {
  return async (request) => {
    const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
    const caller = await authenticate(request);
    if (!caller || !allows(caller)) return new Response(null, { status: 401, headers });
    const nonce = randomBytes(16).toString("base64"), body = renderItemBoard(read(), Date.now(), nonce);
    return new Response(request.method === "HEAD" ? null : body, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` } });
  };
}
