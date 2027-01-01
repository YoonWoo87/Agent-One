// 프로젝트마다 끝난 배포, 지금 하는 일, 다음 일이 어떻게 이어지는지 5분마다 남긴 기록으로 보여 주는 읽기 전용 화면. Claude 사용량과 메모리만 열 때 읽는다. 모델과 Orca를 부르지 않는다.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { orcaData } from "./claude-models.mjs";
import { capacityLimits, pcLimits, readPc } from "./work-capacity.mjs";

const minute = 60_000, hour = 60 * minute, day = 24 * hour;
// 5분마다 새로 확인하므로, 이만큼 지나면 화면의 상태를 지금 상태로 믿지 않게 알린다.
const staleAfter = 15 * minute;
const roles = { secretary: "비서", software_pm: "개발 PM", ui_ux_pm: "디자인 PM", quant_pm: "퀀트 PM", audit_pm: "감사 PM", ot: "검수 봇", technical_research: "기술조사 봇", wiki: "도서관 봇" };
const entryStates = { applied: "✓ 확인됨", excluded: "이번에 뺌", rolled_back: "되돌림" };
// 요청 없이 실린 수정은 이만큼까지만 펴 놓는다.
const listed = 4;

const two = (value) => String(value).padStart(2, "0");
const clock = (at) => { const d = new Date(at); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const date = (at) => `${new Date(at).getMonth() + 1}월 ${new Date(at).getDate()}일`;
const when = (at, now) => sameDay(at, now) ? clock(at) : sameDay(at, now + day) ? `내일 ${clock(at)}` : `${date(at)} ${clock(at)}`;
const lasting = (ms) => ms < hour ? `${Math.max(1, Math.round(ms / minute))}분째` : ms < day ? `${Math.floor(ms / hour)}시간째` : `${Math.floor(ms / day)}일째`;
// 대화 이름 "[개발] 프로젝트 · 주제 · 식별값"에서 주제만 보인다.
const topic = (title) => String(title ?? "").replace(/^\[[^\]]*\]\s*/u, "").split(" · ")
  .filter((part) => part && !/^[0-9a-f]{8}$/u.test(part) && !/^(?:비서|개발|디자인|퀀트|감사|검수|조사|도서관)(?: PM| 봇)?$|^UI\/UX PM$/u.test(part)).at(-1) ?? "";
// 프로젝트 제목 아래에 놓이므로 앞에 되풀이된 프로젝트 이름은 뺀다.
function plain(title, project) {
  const text = String(title ?? "").replace(/^\[[^\]]*\]\s*/u, "");
  return text.startsWith(project) ? text.slice(project.length).replace(/^[\s:]+/u, "") || text : text;
}
// "[배포 묶음] V3 (8차)"를 "V3 8차 배포"로 읽는다. 괄호에 Item 번호만 있으면 뺀다.
function releaseName(title, project) {
  const mark = /\(([^)]*)\)\s*$/u.exec(title ?? "")?.[1] ?? "";
  return `${project} ${mark && !/^\d+ 다음$/u.test(mark) ? `${mark} ` : ""}배포`;
}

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

export function openItemBoard({ db, scope, itemGoals, canonical = (project) => project, room = readRoom, requests = () => [] }) {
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
      // 배포 Item은 닫힌 뒤에도 이름으로 보인다.
      query("UPDATE runtime_release_bundle SET title=? WHERE scope=? AND item=? RETURNING item", String(item.title ?? ""), scope, item.uid);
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
  // Item에 묶인 목표의 배정.
  function assignmentsOf(uid) {
    const columns = "rowid AS id,role,title,chat,sending,sending_at,reply IS NOT NULL AS replied,replied_at";
    const rows = [...itemGoals(uid).flatMap(({ goal, revision }) => query(`SELECT ${columns} FROM runtime_assignment WHERE scope=? AND goal=? AND revision=?`, scope, goal, revision))];
    return [...new Map(rows.filter((row) => row.sending).map((row) => [row.id, row])).values()].sort((a, b) => a.id - b.id);
  }

  const projectOf = (uid) => itemGoals(uid).flatMap(({ goal }) => query("SELECT project_ref FROM runtime_goal_project WHERE scope=? AND goal=?", scope, goal))[0]?.project_ref;
  const finishedAt = (uid) => query("SELECT max(ended_at) AS at FROM runtime_item_time WHERE scope=? AND item=?", scope, uid)[0]?.at ?? undefined;

  function read(now = Date.now()) {
    const board = query("SELECT * FROM runtime_item_board WHERE scope=? ORDER BY item_number", scope);
    const more = JSON.parse(query("SELECT body FROM runtime_item_board_more WHERE scope=?", scope)[0]?.body ?? "{}");
    const times = new Map(query("SELECT * FROM runtime_item_time WHERE scope=? AND ended_at IS NULL", scope).map((row) => [row.item, row]));
    const bundles = query("SELECT * FROM runtime_release_bundle WHERE scope=? ORDER BY item_number", scope).map((row) => ({ ...row, project: canonical(row.project) }));
    const asked = requests(now).map((request) => ({ ...request, name: request.name ?? cut(request.words, 40), project: canonical(request.project) }));
    const entriesOf = (uid) => query("SELECT * FROM runtime_release_entry WHERE scope=? AND bundle=? AND state<>'carried' ORDER BY loaded_at,rowid", scope, uid);
    const all = board.map((row) => {
      const time = times.get(row.item), sent = assignmentsOf(row.item), working = JSON.parse(row.working), bundle = bundles.find((entry) => entry.item === row.item);
      return { row, time, state: time?.state, sent, working, bundle, active: sent.filter((entry) => working.includes(entry.chat) && !entry.replied), entries: bundle ? entriesOf(row.item) : [],
        project: bundle?.project ?? asked.find((request) => request.itemNumber === row.item_number)?.project ?? canonical(projectOf(row.item)) ?? "그 밖의 일" };
    });
    // 실린 것도 맡긴 일도 없는 묶음은 아직 알릴 것이 없다.
    const cards = all.filter((card) => card.bundle?.state !== "open" || card.entries.length || card.sent.length);
    // 비서 대화가 일하는 것은 대화의 사실이다. 그 대화의 Item이 하나일 때만 그 Item의 일로 본다.
    const secretaryOnly = (card) => card.state === "work" && !card.working.length;
    const shared = (card) => all.filter((other) => secretaryOnly(other) && other.row.chat === card.row.chat).length > 1;
    const statusOf = new Map(cards.map((card) => [card, card.state === "owner" ? "ask" : ["item", "slot", "hold"].includes(card.state) ? "wait" : ["planned", "bundle"].includes(card.state) ? "plan" : "go"]));

    // 화면에 쓰지 않아도 되는 앞머리와 ID를 대기 메모에서 뺀다.
    function waitText(text) {
      const other = /^Agent-One \[item:(\d+):[^\]]*\] Item \d+(.*)$/su.exec(text);
      if (other) return `${other[1]}번${other[2]}`;
      const paused = /^Agent-One 대기 · (?:(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})까지 · )?(.*)$/su.exec(text);
      return paused ? (paused[1] ? `${when(new Date(`${paused[1]}T${paused[2]}`).getTime(), now)} · ` : "") + paused[3] : text;
    }
    // 지금 누가 무엇을 하거나 무엇을 기다리는지 한 줄. still은 움직임이 보이지 않아 살펴봐야 하는 것이다.
    function line(card) {
      const { state, time, active, row, sent } = card, since = time ? lasting(now - time.started_at) : "", still = !time || now - time.started_at >= staleAfter;
      if (active.length) return { text: `${[...new Set(active.map((entry) => roles[entry.role] ?? "담당 봇"))].join(", ")} · ${topic(active.at(-1).title)} · ${lasting(now - (active.at(-1).sending_at ?? time.started_at))}` };
      // 확인한 뒤에 회신이 왔다. 다음 확인 전까지는 비서가 받을 차례다.
      if (state === "work" && card.working.length) return { text: `비서가 ${roles[sent.at(-1)?.role] ?? "담당 봇"}의 회신을 확인할 차례` };
      if (secretaryOnly(card)) return shared(card) ? { text: "비서 대화는 일하는 중이지만 이 Item의 일인지는 알 수 없음", still }
        : { text: `비서가 처리 중 · ${lasting(now - Math.max(time.started_at, ...sent.map((entry) => entry.replied_at ?? 0)))}` };
      if (state === "owner") return { text: `답을 기다림 · ${since}` };
      if (state === "slot") return { text: `실행 자리나 NAS 차례를 기다림 · ${since}` };
      if (state === "bundle") return { text: "실을 수정을 모으는 중" };
      if (state === "planned") return { text: "차례가 오면 시작" };
      if (row.wait && ["item", "hold"].includes(state)) return { text: waitText(row.wait) };
      if (state === "hold") return { text: `외부 문제나 예약된 시각을 기다림 · ${since}` };
      if (state === "assigned") return { text: `${roles[sent.filter((entry) => !entry.replied).at(-1)?.role] ?? "담당 봇"}에게 맡겼지만 움직임 없음 · ${since}`, still };
      return { text: `지금 맡긴 봇 없음 · ${since}`, still };
    }

    // 요청은 그 일이 보이는 카드에 한 번만 놓는다. 어느 카드에도 없으면 아래에서 따로 모은다.
    const placed = new Set();
    function rows(number, entries, collecting, project) {
      const mine = (wanted) => asked.filter((request) => !placed.has(request.id) && request.stage !== "later" && request.itemNumber === wanted);
      const show = (request, state) => { placed.add(request.id); return { id: request.id, name: request.name, words: request.words, asked: date(request.at), by: request.askedBy, state }; };
      const stateOf = (entry) => entryStates[entry.state] ?? (collecting ? "고침 끝" : "확인 전");
      const own = mine(number).map((request) => show(request, request.stage === "works" ? entryStates.applied : request.stage === "check" ? "확인 남음" : "확인 전"));
      const carried = entries.map((entry) => ({ entry, requests: mine(entry.item_number) }));
      const requested = carried.flatMap(({ entry, requests: from }) => from.map((request) => show(request, request.stage === "works" ? entryStates.applied : entry.state === "applied" ? "확인 남음" : stateOf(entry))));
      const others = carried.filter((part) => !part.requests.length && !(own.length && part.entry.item_number === number)).map(({ entry }) => ({ name: plain(entry.title, project) || cut(entry.change, 60), state: stateOf(entry) }));
      return { requests: [...own, ...requested], fixes: others };
    }
    function cardView(card) {
      const { goal = "", asks = [] } = more.items?.[card.row.item] ?? {}, status = statusOf.get(card);
      const question = status === "ask" && !asks.some((ask) => ask.question === card.row.question) ? card.row.question : "";
      const { requests: from, fixes } = rows(card.row.item_number, card.entries, card.bundle?.state === "open", card.project);
      // 요청 하나를 하는 Item은 요청 이름이 곧 제목이다.
      const single = !card.bundle && from.length === 1 ? from[0] : undefined;
      return { number: card.row.item_number, title: card.bundle ? releaseName(card.row.title, card.project) : single?.name ?? plain(card.row.title, card.project), status, ...line(card), goal,
        ...(status === "ask" ? { asks, question } : {}), from: single, requests: single ? [] : from, fixes };
    }

    const lanes = [...new Set([...cards.map((card) => card.project), ...asked.filter((request) => ["new", "out"].includes(request.stage)).map((request) => request.project)])].map((project) => {
      const own = cards.filter((card) => card.project === project), is = (card, ...wanted) => wanted.includes(statusOf.get(card));
      const collecting = own.filter((card) => card.bundle?.state === "open");
      const next = own.filter((card) => !card.bundle && (is(card, "plan") || card.state === "item"));
      const now_ = own.filter((card) => !card.bundle && is(card, "go", "ask"));
      const aside = own.filter((card) => !card.bundle && is(card, "wait") && card.state !== "item");
      const last = bundles.filter((bundle) => bundle.project === project && bundle.state === "done" && !board.some((row) => row.item === bundle.item)).at(-1);
      const at = last && finishedAt(last.item);
      // 왼쪽부터 끝난 배포, 나가는 배포, 지금 하는 일, 모으는 배포, 다음 일이다. link는 앞 칸과 어떻게 이어지는지다.
      const columns = [
        ...(last ? [{ cards: [{ number: last.item_number, title: releaseName(last.title, project), status: "done", text: at ? `${sameDay(at, now) ? "오늘 " : ""}${when(at, now)}에 끝남` : "끝남", ...rows(last.item_number, entriesOf(last.item), false, project) }] }] : []),
        ...own.filter((card) => card.bundle && card.bundle.state !== "open").map((card) => ({ link: "다음 배포", cards: [cardView(card)] })),
        ...(now_.length ? [{ link: "이어서", cards: now_.map(cardView) }] : []),
        ...collecting.map((card) => ({ link: "다음 배포", cards: [cardView(card)] })),
        ...(next.length ? [{ link: next.every((card) => card.state === "item") ? "끝나면 시작" : "그다음", cards: next.map(cardView) }] : [])];
      const waiting = aside.map(cardView);
      const fresh = asked.filter((request) => request.project === project && !placed.has(request.id) && !["check", "later", "works"].includes(request.stage)).map((request) => { placed.add(request.id);
        return { title: request.name, status: "plan", text: request.stage === "out" ? "배포에서 빠져 다시 고쳐야 함" : request.note ? `다시 고칠 차례 · ${request.note}` : "아직 시작하지 않음", requests: [], fixes: [] }; });
      if (fresh.length && next.length) columns.at(-1).cards.push(...fresh);
      else if (fresh.length) columns.push({ link: "그다음", cards: fresh });
      return { project, columns, waiting };
    });
    const rest = asked.filter((request) => !placed.has(request.id));
    return { lanes, unconfirmed: rest.filter((request) => request.stage === "check"), later: rest.filter((request) => request.stage === "later"), works: rest.filter((request) => request.stage === "works"),
      room: { ...room(), seats: more.seats }, checkedAt: board.length ? Math.max(...board.map((row) => row.seen_at)) : query("SELECT at FROM runtime_item_time_check WHERE scope=?", scope)[0]?.at };
  }
  return { save, read };
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/gu, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
const names = { ask: "확인 필요", go: "진행 중", wait: "대기", plan: "예정", done: "완료" };

const style = `
:root{color-scheme:light dark;--bg:light-dark(#fff,#121312);--ink:light-dark(#111,#f2f4f2);--sub:light-dark(#565b58,#a9b0ac);--line:light-dark(#d9dddb,#343836);--on:light-dark(#b8f5d0,#173f2a);--go:light-dark(#0f7a42,#5fe09b);--off:light-dark(#f1f3f2,#1f2321);--dash:light-dark(#7b827e,#7f8783);--alert:light-dark(#b3261e,#ff9a90)}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 "Noto Sans KR","Malgun Gothic",system-ui,sans-serif;overflow-x:clip;word-break:keep-all;overflow-wrap:anywhere}
.in{max-width:1280px;margin:auto;padding-left:max(clamp(16px,3vw,40px),env(safe-area-inset-left));padding-right:max(clamp(16px,3vw,40px),env(safe-area-inset-right))}
header{background:var(--on);padding-top:env(safe-area-inset-top)}header .in{padding-block:16px;display:flex;flex-wrap:wrap;gap:4px 24px;align-items:baseline;justify-content:space-between}
h1{font-size:24px;line-height:1.2;margin:0}header div div{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:baseline}header p{margin:0;font-size:14px}.back{display:none;color:inherit;font-weight:700;padding:6px 10px;border:2px solid;border-radius:8px;text-decoration:none}.app .back{display:block}.old{font-weight:700;color:var(--alert)}
#sum{border-bottom:1px solid var(--line)}#sum .in{padding-block:20px;display:flex;flex-wrap:wrap;gap:12px 32px;align-items:center;justify-content:space-between}
.me{display:flex;gap:14px;align-items:center}.me>b{font-size:40px;line-height:1}.me strong{display:block;font-size:18px;line-height:1.3}
.n{display:flex;gap:24px;margin:0}.n div{display:flex;gap:6px;align-items:baseline}.n dt{font-size:15px}.n dd{margin:0;font-size:26px;font-weight:700;line-height:1}
#me{background:light-dark(#111,#f2f4f2);color:light-dark(#fff,#111);padding:24px 0;--ink:light-dark(#fff,#111);--sub:light-dark(#d3d7d5,#4c524f)}#me .in{display:flex;flex-wrap:wrap;gap:16px 32px}#me .me{align-self:start}#me .q{flex:1 1 320px}
.q article+article{margin-top:20px}.q h3{margin:0;font-size:20px;line-height:1.35}.q p{margin:4px 0 0;white-space:pre-wrap}.q small{display:block;font-size:15px;margin-top:8px;color:var(--sub)}
section{padding-top:28px}h2{font-size:24px;line-height:1.3;margin:0}
.flow{display:flex;align-items:center;margin-top:14px}.col{flex:1 1 0;display:grid;gap:12px}.col.done,.col.plan{flex:0 1 250px}.col.done{flex-basis:210px}
.to{flex:0 0 84px;display:flex;flex-direction:column;align-items:center;gap:6px;font-size:14px;font-weight:700;text-align:center}.to i{width:64px;height:2px;background:var(--ink);position:relative}.to i::after{content:"";position:absolute;right:0;top:-4px;width:8px;height:8px;border:solid var(--ink);border-width:2px 2px 0 0;transform:rotate(45deg)}
.card{padding:16px 18px;border-radius:10px;border:2px solid var(--ink)}.card.go{background:var(--on);border-color:var(--go)}.card.still{background:none}.card.plan{border:2px dashed var(--dash)}.card.done{background:var(--off);border-color:var(--off)}
.top{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:14px;color:var(--sub)}
.chip{display:inline-block;justify-self:start;font-size:14px;font-weight:700;line-height:1.4;padding:1px 10px;border-radius:999px;white-space:nowrap;border:2px solid var(--ink);color:var(--ink)}.chip.go{background:var(--go);border-color:var(--go);color:light-dark(#fff,#111)}.chip.ask{background:var(--ink);color:var(--bg)}.chip.plan{border:2px dashed var(--dash);color:var(--sub)}.chip.done{border-color:transparent;color:var(--sub);padding-left:0}
.t{font-size:20px;font-weight:700;line-height:1.35;margin-top:10px}.plan .t,.done .t{font-size:18px}.w{font-size:15px;margin-top:4px}.still .w{color:var(--alert);font-weight:700}
ul{list-style:none;margin:12px 0 0;padding:0;font-size:15px}li,li summary{display:flex;gap:12px;justify-content:space-between}li{border-top:1px solid color-mix(in srgb,var(--ink) 18%,transparent)}li>div,li summary{padding:6px 0;width:100%}li>div{display:flex;gap:12px;justify-content:space-between}li details{width:100%}li span+span{flex:none;color:var(--sub)}li .ok{font-weight:700;color:var(--go)}li p{margin:0 0 10px;color:var(--sub);white-space:pre-wrap}
summary{cursor:pointer}li summary{list-style:none}li summary::-webkit-details-marker{display:none}li summary span:first-child{text-decoration:underline dotted;text-underline-offset:4px}summary:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
.more{font-size:15px;margin-top:8px}.more summary{font-weight:700;padding:6px 0}.more p{margin:0;white-space:pre-wrap}.more ul{margin-top:4px}
.side{margin:18px 0 0;border-bottom:1px solid var(--line)}.side>div{display:grid;grid-template-columns:76px minmax(0,1fr) minmax(0,1fr);gap:4px 16px;align-items:center;padding:12px 0;border-top:1px solid var(--line)}.side b small{font-weight:400;font-size:14px;color:var(--sub)}.side .w{margin:0}.side ul,.side .more{grid-column:2/-1;margin:0}
footer{padding-block:28px 32px;padding-bottom:max(32px,env(safe-area-inset-bottom))}footer details{margin:0;padding:8px 0;border-top:1px solid var(--line)}footer details:last-of-type{border-bottom:1px solid var(--line)}footer li details{border:0;padding:0}
@media(max-width:820px){.flow{flex-direction:column;align-items:stretch}.col,.col.done,.col.plan{flex:none}.to{flex:none;flex-direction:row-reverse;justify-content:flex-end;gap:16px;padding:6px 0 6px 26px}.to i{width:2px;height:28px}.to i::after{right:-4px;top:auto;bottom:0;transform:rotate(135deg)}.side>div{grid-template-columns:minmax(0,1fr)}.side ul,.side .more{grid-column:auto}}`;

// 1분마다, 그리고 화면을 다시 볼 때 내용만 바꾼다. 펴 둔 것과 보던 자리는 그대로 둔다.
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
  return [...(parts.length ? [`Claude ${parts.join(" · ")} (${when(Math.min(...usage.map((entry) => entry.readAt)), now)})`] : []),
    ...(freeMemory === undefined ? [] : [mark(`메모리 ${(freeMemory / 1024 ** 3).toFixed(1)}GB`, freeMemory < pcLimits.freeMemory)]),
    ...(seats === undefined ? [] : [`봇 ${seats}/${capacityLimits.total}`])].join(" · ");
}

const askedText = (request) => `${escapeHtml(request.asked)} 요청${request.by ? ` · ${escapeHtml(request.by)}` : ""}\n${escapeHtml(request.words)}`;
const requestRow = (request) => `<li><details id="r${request.id}"><summary><span>${escapeHtml(request.name)}</span><span${request.state?.startsWith("✓") ? ' class="ok"' : ""}>${escapeHtml(request.state ?? "")}</span></summary><p>${askedText(request)}${request.note ? `\n${escapeHtml(request.note)}` : ""}</p></details></li>`;
const fixRow = (fix) => `<li><div><span>${escapeHtml(fix.name)}</span><span${fix.state.startsWith("✓") ? ' class="ok"' : ""}>${escapeHtml(fix.state)}</span></div></li>`;
function rowsHtml({ number, status, requests, fixes }) {
  const open = status !== "done" && requests.length + fixes.length <= listed ? fixes : [], folded = open.length ? [] : fixes;
  return (requests.length + open.length ? `<ul>${requests.map(requestRow).join("")}${open.map(fixRow).join("")}</ul>` : "") +
    (folded.length ? `<details class="more" id="f${number}"><summary>${requests.length ? "함께 실린" : "실린"} 수정 ${folded.length}건</summary><ul>${folded.map(fixRow).join("")}</ul></details>` : "");
}
const why = ({ number, goal, from }) => goal || from ? `<details class="more" id="g${number}"><summary>${from ? goal ? "요청과 목표" : "요청" : "목표"}</summary><p>${[from && askedText(from), goal && escapeHtml(goal)].filter(Boolean).join("\n\n")}</p></details>` : "";
const chip = (status) => `<span class="chip ${status}">${names[status]}</span>`;
const cardHtml = (card) => `<article class="card ${card.status}${card.still ? " still" : ""}"><div class="top">${chip(card.status)}<span>${card.number ?? ""}</span></div><div class="t">${escapeHtml(card.title)}</div><div class="w">${escapeHtml(card.text)}</div>${rowsHtml(card)}${why(card)}</article>`;
function questionHtml(card) {
  const asks = card.asks.map((ask) => {
    const best = ask.replies.find((reply) => reply.recommended), others = ask.replies.filter((reply) => reply !== best).map((reply) => escapeHtml(reply.label)).join(", ");
    return `<h3>${escapeHtml(ask.question)}</h3>${best ? `<p>추천: ${escapeHtml(best.label)}</p>` : ""}${others ? `<p>${best ? "다른 답" : "고를 답"}: ${others}</p>` : ""}`;
  }).join("");
  return `<article>${asks || `<h3>${escapeHtml(card.title)}</h3>`}${card.question ? asks ? `<details class="more" id="q${card.number}"><summary>자세한 설명</summary><p>${escapeHtml(card.question)}</p></details>` : `<p>${escapeHtml(card.question)}</p>` : ""}<small>${card.number} ${escapeHtml(card.title)} · ${escapeHtml(card.text)}</small></article>`;
}

export function renderItemBoard({ checkedAt, room, lanes, unconfirmed = [], later = [], works = [] }, now = Date.now(), nonce = "") {
  const cards = lanes.flatMap((lane) => [...lane.columns.flatMap((column) => column.cards), ...lane.waiting]), count = (status) => cards.filter((card) => card.status === status).length;
  const asks = cards.filter((card) => card.status === "ask");
  const stale = !checkedAt || now - checkedAt > staleAfter;
  const checked = !checkedAt ? "아직 확인한 기록이 없습니다." : stale ? `${when(checkedAt, now)} 뒤로 새로 확인하지 못했습니다. 지금 상태와 다를 수 있습니다.` : `${clock(checkedAt)} 확인`;
  const spare = roomLine(room, now);
  const lane = ({ project, columns, waiting }) => `<section><h2>${escapeHtml(project)}</h2>${columns.length ? `<div class="flow">${columns.map((column, index) => `${index ? `<div class="to"><span>${column.link}</span><i></i></div>` : ""}<div class="col ${column.cards.every((card) => card.status === column.cards[0].status) ? column.cards[0].status : ""}">${column.cards.map(cardHtml).join("")}</div>`).join("")}</div>` : ""}
${waiting.length ? `<div class="side">${waiting.map((card) => `<div>${chip(card.status)}<b>${escapeHtml(card.title)} <small>${card.number}</small></b><div class="w">${escapeHtml(card.text)}</div>${card.requests.length ? `<ul>${card.requests.map(requestRow).join("")}</ul>` : ""}${why(card)}</div>`).join("")}</div>` : ""}</section>`;
  const fold = (id, title, requests, state) => requests.length ? `<details class="more" id="${id}"><summary>${title} ${requests.length}</summary><ul>${requests.map((request) => requestRow({ ...request, id: `${request.id}-${id}`, asked: date(request.at), by: request.askedBy, state })).join("")}</ul></details>` : "";
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>아이템 대시보드</title>
<link rel="manifest" href="items/app.webmanifest" crossorigin="use-credentials"><link rel="icon" href="items/icon.png"><link rel="apple-touch-icon" href="items/icon.png"><meta name="apple-mobile-web-app-title" content="아이템"><meta name="theme-color" content="#b8f5d0" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#173f2a" media="(prefers-color-scheme: dark)"><style nonce="${nonce}">${style}</style></head><body><div id="page">
<header><div class="in"><div><a class="back" href="/">‹ 대화</a><h1>아이템 대시보드</h1><p id="checked"${stale ? ' class="old"' : ""}>${checked}</p></div>${spare ? `<p class="room">${spare}</p>` : ""}</div></header>
${asks.length ? `<div id="me"><div class="in"><div class="me"><b>${asks.length}</b><strong>내 차례</strong></div><div class="q">${asks.map(questionHtml).join("")}</div></div></div>` : ""}
<div id="sum"><div class="in">${asks.length ? "" : '<div class="me"><b>0</b><div><strong>내 차례</strong>지금 하실 일이 없습니다.</div></div>'}<dl class="n">${["go", "wait", "plan"].map((status) => `<div><dt>${names[status]}</dt><dd>${count(status)}</dd></div>`).join("")}</dl></div></div>
<main class="in">${lanes.map(lane).join("")}</main>
<footer class="in">${fold("check", "끝났지만 되는지 확인이 남은 요청", unconfirmed, "확인 남음")}${fold("works", "되는 것을 확인한 요청", works, "✓ 확인됨")}${fold("later", "뒤로 미룬 요청", later, "")}</footer></div><script nonce="${nonce}">${refresh}if(location.hash==="#app")document.documentElement.classList.add("app");navigator.serviceWorker?.register("items/worker.js", { scope: "items" }).catch(() => {});</script></body></html>`;
}

// 휴대폰 홈 화면에 추가하면 주소창 없이 열리게 하는 앱 정보.
const manifest = JSON.stringify({ name: "아이템 대시보드", short_name: "아이템", lang: "ko", start_url: "../items", scope: "../items", display: "standalone", background_color: "#b8f5d0", theme_color: "#b8f5d0",
  icons: [{ src: "icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" }, { src: "icon.png", sizes: "512x512", type: "image/png", purpose: "any" }, { src: "icon.png", sizes: "512x512", type: "image/png", purpose: "maskable" }] });
const icon = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAgAAAAIAAgMAAACJFjxpAAAACVBMVEW49dAPekIRERE7M4KGAAAA70lEQVR42u3cOw6AIBBAQTVeEQ4Jl7SgNIjEQsGZ0l9e3GZj4bIAAAAAAAAAAAAAAAAAAAAAAAAAAH+39t8SLs7l7qdtb78BAQIECBAgQIAAAQIECBAgQIAAAQIECBAgQMBeP5VOR+LNh/bcaQQCBAgQIECAAAFf3gkfitUF0QgECBAgQIAAAQNvRGW5yc0rjECAAAECBAgQIGDenbB8+ArNK5IRCBAgQIAAAQKm3Yi6JCMQIECAAAECBAgYJMD/iAQIECBAgAABAgQIECBAgAABAgQIECBAgAABAAAAAAAAAAAAAAAAAAAAAAAAAAAHGEMK3RwJXb8AAAAASUVORK5CYII=", "base64");
const smallIcon = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAMAAAADAAgMAAAAvsoSUAAAACVBMVEW49dAPekIRERE7M4KGAAAAhElEQVR42u3WMQ5AMBiG4Y+YHKXnkcZodooexSjiEE7hEnYrW6vB0EEt7zOheSP52wgJAAAAQA7Fw6PGX27LbbVMfQMBAUFQhXSUJO1dtF4PkqTVMdZM+/BmdTKOKcXq6Zj9jek5Sz8Fu20vJ9V2TOmbj4CZmFJywF8lAUHOAAAAAEAeJ5JeEY7RKAI+AAAAAElFTkSuQmCC", "base64");
// 삼성 인터넷은 서비스 워커가 있어야 주소창에 앱 설치를 보인다. 아무것도 저장하지 않고 늘 새로 받아 온다.
const worker = 'self.addEventListener("fetch", (event) => { if (event.request.mode === "navigate") event.respondWith(fetch(event.request)); });';
const assets = { "app.webmanifest": [manifest, "application/manifest+json"], "icon.png": [icon, "image/png"], "icon-192.png": [smallIcon, "image/png"],
  "worker.js": [worker, "text/javascript; charset=utf-8", { "Service-Worker-Allowed": "/" }] };

// 원문 뷰어와 같은 소유자 확인을 거친 요청에만 답한다.
export function itemBoardPage({ authenticate, allows, read }) {
  return async (request) => {
    const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" };
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
    const caller = await authenticate(request);
    if (!caller || !allows(caller)) return new Response(null, { status: 401, headers });
    const asset = assets[/^\/items\/(.+)$/u.exec(new URL(request.url).pathname)?.[1]];
    if (asset) return new Response(request.method === "HEAD" ? null : asset[0], { headers: { ...headers, "Content-Type": asset[1], ...asset[2] } });
    const nonce = randomBytes(16).toString("base64"), body = renderItemBoard(read(), Date.now(), nonce);
    return new Response(request.method === "HEAD" ? null : body, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` } });
  };
}
