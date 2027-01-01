// 되풀이되는 증상을 세어 매주 비서가 원인 하나를 골라 고치게 하고, 4주 뒤 같은 증상이 줄었는지 판정한다. 모델을 부르지 않는다.
import { timeOver, overNames } from "./time-allotment.mjs";

const hour = 3600_000, day = 24 * hour, week = 7 * day, judgeAfter = 28 * day;
// 회신이 이보다 적은 주는 한도나 휴일로 멈춘 주일 수 있어 원인을 고르지 않는다. 네 번 시범한 뒤에는 소유자가 계속할지 정한다.
const enough = 50, trial = 4;
// 회신 100건당 횟수가 이만큼으로 줄어야 줄었다고 본다.
const reducedTo = 0.8;
const flat = (value, size) => typeof value === "string" ? value.replace(/\s+/gu, " ").trim().slice(0, size).toWellFormed() : "";
const parsed = (value) => { try { return JSON.parse(value); } catch { return undefined; } };
const waits = { item: ["앞 Item을 2시간 넘게 기다림", 2 * hour], empty: ["할 일 없이 30분 넘게 멈춤", hour / 2], owner: ["소유자 답을 4시간 넘게 기다림", 4 * hour], slot: ["실행 자리를 1시간 넘게 기다림", hour] };
export const symptomNames = {
  ...Object.fromEntries(Object.entries(waits).map(([state, [name]]) => ["wait_" + state, name])),
  ...Object.fromEntries(Object.entries(overNames).map(([cause, name]) => ["over_" + cause, "시간 초과: " + name])),
  blocked: "막혀서 돌아온 회신", needs_owner: "소유자가 필요하다고 돌아온 회신", rework: "실패해서 다시 맡김", objection: "지시가 틀렸다는 이의",
};
export const locked = "합격 기준, 검수·승인 규칙, 판정 코드, 비서의 지침, 이 개선 절차는 이 순환에서 바꾸지 않습니다. 바꿔야 풀리면 소유자에게 먼저 묻습니다.";

// 일을 줄이는 바뀐 방식을 2주 동안 재는 사이에는 새로 고치지 않는다(2027-01-01 소유자 결정). 날짜가 지나면 저절로 다시 시작한다.
const measuring = Date.parse("2027-01-15T00:00+09:00");

export function openImprovementCycle({ db, scope, pausedUntil = measuring, wayProposals = () => [], settleProposals = () => 0 }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_improvement(id INTEGER PRIMARY KEY, scope TEXT NOT NULL, symptom TEXT NOT NULL, cause TEXT NOT NULL, change TEXT NOT NULL,
    common_cause TEXT, chosen_at INTEGER NOT NULL, applied TEXT, applied_at INTEGER, before_rate REAL, after_rate REAL, judged_at INTEGER, conclusion TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS runtime_improvement_extended(scope TEXT NOT NULL, at INTEGER NOT NULL, said TEXT NOT NULL) STRICT`);
  const rounds = () => db.prepare("SELECT * FROM runtime_improvement WHERE scope=? ORDER BY id").all(scope);

  function count(from, to) {
    const found = Object.fromEntries(Object.keys(symptomNames).map((name) => [name, 0]));
    for (const row of db.prepare("SELECT state,coalesce(ended_at,seen_at)-started_at AS took FROM runtime_item_time WHERE scope=? AND started_at>=? AND started_at<?").all(scope, from, to))
      if (waits[row.state] && row.took >= waits[row.state][1]) found["wait_" + row.state]++;
    const replies = db.prepare("SELECT reply,defect FROM runtime_assignment WHERE scope=? AND replied_at>=? AND replied_at<?").all(scope, from, to);
    for (const { reply, defect } of replies) {
      const { disposition } = parsed(reply) ?? {}, over = timeOver(reply);
      if (over) found["over_" + over.cause]++;
      if (disposition === "blocked" || disposition === "needs_owner") found[disposition]++;
      if (defect) found.rework++;
    }
    found.objection = db.prepare("SELECT count(*) AS n FROM runtime_issue WHERE scope=? AND kind='objection' AND at>=? AND at<?").get(scope, from, to).n;
    return { replies: replies.length, found };
  }
  const rate = (from, to, symptom) => { const { replies, found } = count(from, to); return replies ? Math.round(found[symptom] / replies * 1000) / 10 : null; };
  // 세기 시작하기 전의 주는 0건이라 고치기 전 값을 낮춰 보이게 하므로 뺀다.
  function rateBefore(at, symptom) {
    let from = at - judgeAfter;
    while (at - from > week && !count(from, from + week).found[symptom]) from += week;
    return rate(from, at, symptom);
  }
  const allowed = () => trial * (1 + db.prepare("SELECT count(*) AS n FROM runtime_improvement_extended WHERE scope=?").get(scope).n);

  function judge(now) {
    for (const row of rounds()) if (row.applied_at !== null && row.judged_at === null && now - row.applied_at >= judgeAfter) {
      const before = rateBefore(row.applied_at, row.symptom), after = rate(row.applied_at, row.applied_at + judgeAfter, row.symptom), reduced = after !== null && before !== null && after <= before * reducedTo;
      db.prepare("UPDATE runtime_improvement SET before_rate=?,after_rate=?,judged_at=?,conclusion=? WHERE id=?").run(before, after, now, reduced ? "줄어서 유지" : null, row.id);
    }
  }
  const compared = (row) => `100건당 ${row.before_rate ?? "기록 없음"} → ${row.after_rate ?? "기록 없음"}`;
  // 담당이 더 살피게 하는 고침은 이의를 늘리면서 실패를 줄일 수 있으므로, 줄지 않았을 때는 다시 맡긴 횟수도 함께 보인다.
  const reworked = (row) => row.symptom === "rework" ? "" : `, 실패해서 다시 맡김은 100건당 ${rateBefore(row.applied_at, "rework") ?? "기록 없음"} → ${rate(row.applied_at, row.applied_at + judgeAfter, "rework") ?? "기록 없음"}`;
  const ranked = (now) => {
    const last = count(now - week, now), before = count(now - 2 * week, now - week);
    return { replies: last.replies, symptoms: Object.entries(last.found).filter(([, n]) => n).sort((a, b) => b[1] - a[1])
      .map(([symptom, n]) => ({ symptom, name: symptomNames[symptom], thisWeek: n, lastWeek: before.found[symptom] })) };
  };
  // 이번에 할 일. 고친 것을 아직 반영하지 않았으면 새로 고르지 않는다.
  function state(now) {
    judge(now);
    const all = rounds(), last = all.at(-1);
    if (last && last.applied_at === null) return { step: "apply", last };
    if (all.length >= allowed()) return { step: all.every((row) => row.conclusion !== null) ? "ask_owner" : "waiting" };
    if (now < pausedUntil || last && now - last.chosen_at < week) return { step: "waiting" };
    const { replies, symptoms } = ranked(now);
    return replies >= enough && symptoms.length ? { step: "choose", symptoms } : { step: "waiting" };
  }

  // 하루 요약에 싣는 줄. 할 일이 끝날 때까지 매일 실리므로 순환이 조용히 멈추지 않는다.
  function report(since, now = Date.now()) {
    const { step, last, symptoms } = state(now), number = rounds().length;
    return [
      ...rounds().flatMap((row, index) => row.judged_at === null ? [] : row.conclusion === null
        ? [`${index + 1}회 "${symptomNames[row.symptom]}"은 고친 뒤에도 줄지 않았습니다(${compared(row)}${reworked(row)}). 되돌릴지 둘지 정해 improvement_cycle의 conclude로 적으세요.`]
        : row.judged_at > since ? [`${index + 1}회 "${symptomNames[row.symptom]}" 판정: ${row.conclusion} (${compared(row)}).`] : []),
      ...(step === "apply" ? [`${number}회 "${symptomNames[last.symptom]}" 고침이 아직 반영되지 않았습니다(고른 지 ${Math.floor((now - last.chosen_at) / day)}일). 반영됐으면 improvement_cycle의 applied로 적고, 멈췄으면 그 Item을 이어 가세요.`] : []),
      ...(step === "ask_owner" ? [`매주 개선 시범 ${number}회가 끝났습니다. 위 판정과 함께 소유자에게 계속할지 물으세요. 계속하자고 하면 그 말을 improvement_cycle의 extend로 적습니다.`] : []),
      ...(step === "choose" ? [`이번 주 고칠 원인 하나를 고를 차례입니다(${number + 1}회). 많은 증상: ${symptoms.slice(0, 5).map((one) => `${one.name} ${one.thisWeek}건(지난주 ${one.lastWeek}건)`).join(", ")}. improvement_cycle을 인자 없이 불러 봇들의 제안과 함께 보고, 이 대화에서 choose로 고르세요.`] : []),
    ];
  }

  function cycle({ choose, applied, conclude, dismiss, extend } = {}, now = Date.now()) {
    let next;
    if (dismiss) {
      if (!flat(dismiss.reason, 300) || !settleProposals(dismiss.proposals, "reject", flat(dismiss.reason, 300))) throw Error("dismiss needs open proposal ids and a reason");
    }
    if (choose) {
      if (state(now).step !== "choose") throw Error("No cause is due now: finish the current round first, or wait for the next week");
      const { symptom } = choose, cause = flat(choose.cause, 500), change = flat(choose.change, 500), common = flat(choose.commonCause, 500);
      if (!Object.hasOwn(symptomNames, symptom ?? "") || !cause || !change) throw Error("choose needs symptom, cause and change");
      if (rounds().filter((row) => row.symptom === symptom).length >= 2 && !common)
        throw Error("This symptom was fixed twice already. State in commonCause what the earlier fixes share and why this one is different");
      db.prepare("INSERT INTO runtime_improvement(scope,symptom,cause,change,common_cause,chosen_at) VALUES(?,?,?,?,?,?)").run(scope, symptom, cause, change, common || null, now);
      if (choose.proposals?.length) settleProposals(choose.proposals, "accept", `매주 개선 ${rounds().length}회에서 고침`);
      next = "Item을 하나 만들어 개발 PM에게 맡기세요. 코드나 봇 지침·스킬을 고치면 Agent-One 저장소에 improve/로 시작하는 브랜치로 dev 대상 PR을 올립니다. 이 브랜치는 dev라도 독립 검수를 통과해야 병합됩니다. " +
        "저장소가 공개라 PR에는 증상 이름과 건수만 적습니다. " + locked + " 반영되면 applied로 적으세요. 4주 뒤 같은 증상을 코드가 다시 셉니다.";
    }
    if (applied) {
      const row = rounds().at(-1);
      if (!row || row.applied_at !== null || !flat(applied.reference, 200)) throw Error("applied needs an unapplied round and the merged pull request or changed instruction");
      db.prepare("UPDATE runtime_improvement SET applied=?,applied_at=?,before_rate=? WHERE id=?").run(flat(applied.reference, 200), now, rateBefore(now, row.symptom), row.id);
    }
    if (conclude) {
      const row = rounds()[conclude.round - 1];
      if (row?.judged_at == null || row.conclusion !== null || !flat(conclude.decision, 300)) throw Error("conclude needs a judged round without a conclusion and the decision with its reason");
      db.prepare("UPDATE runtime_improvement SET conclusion=? WHERE id=?").run(flat(conclude.decision, 300), row.id);
    }
    if (extend) {
      if (state(now).step !== "ask_owner" || !flat(extend.ownerWords, 500)) throw Error("extend needs the owner's words after the trial ended");
      db.prepare("INSERT INTO runtime_improvement_extended VALUES(?,?,?)").run(scope, now, flat(extend.ownerWords, 500));
    }
    const { step } = state(now), week1 = ranked(now);
    return { step, ...week1, rounds: rounds().map((row, index) => ({ round: index + 1, symptom: row.symptom, name: symptomNames[row.symptom], cause: row.cause, change: row.change,
      ...(row.applied && { applied: row.applied }), ...(row.judged_at && { result: compared(row) }), ...(row.conclusion && { conclusion: row.conclusion }) })),
      proposals: wayProposals(), ...(next && { next }) };
  }
  return { cycle, report };
}
