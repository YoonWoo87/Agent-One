// 소유자가 처음에 모두 승인하고 결과까지 가라고 한 Item을 묻지 않고 끝까지 진행하는 길의 원장. 엇나가거나 헛돌면 멈춰 세운다.
const line = (value, max) => typeof value === "string" && value.trim() !== "" && value.isWellFormed() && value.length <= max;
const flat = (value) => String(value ?? "").replace(/\s+/gu, " ").trim();
// 소유자가 묻지 말고 결과까지 가라고 한 말인지 본다. "끝까지 확인해 줘" 같은 말로는 켜지 않는다.
const goAhead = /묻지\s*(?:말|않)|물어보지\s*(?:말|않)|(?:모두|전부|다|미리)\s*승인|무조건.*(?:결과|끝|완료)|(?:결과|끝|완료).*무조건|알아서\s*끝까지/u;
// 봇이 보낸 메일과 Agent-One의 안내도 대화에는 사용자 글로 보인다. 소유자의 말로 치지 않는다.
const machine = /orca_session_id:|orca orchestration|Agent-One이 |"assignment"\s*:/u;
// 인용구만 떼어 보면 "모두 승인하지는 않아"도 승인이 되므로, 인용구가 걸친 문장 전체가 부정·조건·질문이 아니어야 한다. 애매하면 묻는 쪽이 안전하다.
const noAsking = /(?:묻지|물어\s*보지)\s*(?:말고|말아\s*(?:줘|주세요)?|마(?:세요|라)?(?![가-힣])|않고|않아도\s*(?:돼|된다|됨|좋아))/gu;
// 멈추지 말라거나 안 물어봐도 된다는 말은 부정형이지만 승인하는 쪽이다.
const keepGoing = /(?:멈추지|중단하지)\s*(?:말고|마(?:세요|라)?(?![가-힣]))|(?<![가-힣])안\s*물어\s*봐도\s*(?:돼|된다|됨|되니(?:까)?|좋아|괜찮아)/gu;
const doubt = [
  /않|아니|없|말고|말아|말라|마라|마세요|마십|마시|말자|금지|보류|취소|중지|멈춰|아직|기다려|확인\s*받|(?<![가-힣])(?:안(?=\s|돼|되|된|됨|해|한|할|함|하)|못)|지(?:는|도)?\s*마(?:요)?(?![가-힣])/u,
  /(?<![화정측반장표전국당])면(?:은|만)?(?=\s|[,.!~]|$)|경우|때(?:에)?만|어야|야만|한해/u,
  /어렵|어려[워운울움]|곤란|힘들|힘든|싫|나중|다음에|글쎄|불가|거절|고민|생각\s*(?:해\s*(?:볼|보)|중)|려나/u,
  /[?？]|(?:까|까요|나요|가요|는지|ㄹ래|을래|할래)\s*[.!~…]*$/u,
  /\b(?:not|no|never|if|unless|whether|until|stop)\b|n['’]t\b/iu,
];
function plain(text, quote) {
  const sentences = [...text.matchAll(/.*?(?:[.!?。？！…]+(?=\s|$)|$)/gu)].filter((match) => match[0]);
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    const spoken = sentences.filter((match) => match.index < at + quote.length && match.index + match[0].length > at).map((match) => match[0].trim());
    if (spoken.some((sentence) => doubt.some((pattern) => pattern.test(sentence.replace(noAsking, " ").replace(keepGoing, " ").trim())))) return false;
  }
  return text.includes(quote);
}
export const reviewRoles = ["audit_pm", "ot"];

export function saidByOwner(entries, words) {
  const quote = flat(words);
  return goAhead.test(quote) && entries.some((entry) => entry?.role === "user" && typeof entry.text === "string" && !machine.test(entry.text) && plain(flat(entry.text), quote));
}

export function openFinishTrack({ db, scope }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_finish_track(
    scope TEXT NOT NULL, item TEXT NOT NULL, item_number INTEGER NOT NULL, words TEXT NOT NULL, units TEXT NOT NULL, held TEXT NOT NULL DEFAULT '[]',
    base_minutes INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, extended INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, ended_at INTEGER,
    PRIMARY KEY(scope,item)) STRICT;`);
  const get = (uid) => {
    const row = db.prepare("SELECT * FROM runtime_finish_track WHERE scope=? AND item=?").get(scope, uid);
    return row && { ...row, units: JSON.parse(row.units), held: JSON.parse(row.held) };
  };
  const save = (track) => db.prepare("UPDATE runtime_finish_track SET units=?,held=?,state=?,reason=?,extended=?,ended_at=? WHERE scope=? AND item=?")
    .run(JSON.stringify(track.units), JSON.stringify(track.held), track.state, track.reason ?? null, track.extended, track.ended_at ?? null, scope, track.item);
  const running = (uid) => ["running", "paused"].includes(get(uid)?.state);
  // 할당 시간 합의 두 배까지 쓴다. 방향을 다시 확인하고 이어가면 한 번만 합만큼 늘린다.
  const limit = (track) => track.base_minutes * (2 + track.extended);

  function start(item, { ownerWords, units }) {
    if (!Array.isArray(units) || !units.length || units.length > 12 || !units.every((unit) => line(unit?.name, 120) && Number.isSafeInteger(unit.minutes) && unit.minutes > 0 && unit.minutes <= 1440) ||
        new Set(units.map((unit) => unit.name.trim())).size !== units.length)
      throw Error("units lists 1 to 12 steps with different names and minutes (1 to 1440 each)");
    if (running(item.uid)) return { state: "rejected", reason: "already_on_track" };
    db.prepare("INSERT OR REPLACE INTO runtime_finish_track(scope,item,item_number,words,units,base_minutes,state,started_at) VALUES(?,?,?,?,?,?,'running',?)")
      .run(scope, item.uid, item.number, ownerWords.trim(), JSON.stringify(units.map((unit) => ({ name: unit.name.trim(), minutes: unit.minutes }))),
        units.reduce((sum, unit) => sum + unit.minutes, 0), Date.now());
    return view(item.uid);
  }

  // checked는 이 Item의 배정 가운데 checkedBy를 읽은 것이다. 만든 봇이 아닌 검수 봇이 소유자의 말과 결과를 대조한 회신만 인정한다.
  function reviewed(track, checkedBy, checked) {
    if (!checked || !reviewRoles.includes(checked.role) || checked.disposition !== "ready" || !(checked.repliedAt > track.started_at)) return "independent_check_required";
    if (track.units.some((unit) => unit.checkedBy === checkedBy) || track.reason?.includes(checkedBy)) return "check_already_used";
  }
  function unitDone(uid, { unit, result, checkedBy }, checked) {
    const track = get(uid), found = track.units.find((entry) => entry.name === unit?.trim?.());
    if (!found || !line(result, 500)) throw Error("unit must be one of the recorded names and result one to 500 characters");
    if (found.done) return view(uid);
    const refused = reviewed(track, checkedBy, checked);
    if (refused) return { state: "rejected", reason: refused, next: `이 단계의 결과가 소유자의 말과 맞는지 ${reviewRoles.join(" 또는 ")}에 맡겨 대조하고, 그 배정 ID를 checkedBy에 적으세요. 단계마다 새로 확인합니다.` };
    Object.assign(found, { done: true, result: result.trim(), checkedBy });
    save(track);
    return view(uid);
  }
  function hold(uid, { step, prepared }) {
    if (!line(step, 300) || !line(prepared, 500)) throw Error("step is one to 300 characters and prepared one to 500 characters");
    const track = get(uid);
    if (!track.held.some((entry) => entry.step === step.trim())) track.held.push({ step: step.trim(), prepared: prepared.trim() });
    save(track);
    return view(uid);
  }
  function resume(uid, { checkedBy, reason }, checked) {
    const track = get(uid);
    if (track.state !== "paused") return view(uid);
    if (track.extended) return { state: "rejected", reason: "already_extended", next: "더 늘리지 않습니다. report로 지금까지의 결과와 남은 일을 소유자에게 한 번에 보고하세요." };
    if (!line(reason, 500)) throw Error("reason is one to 500 characters");
    const refused = reviewed(track, checkedBy, checked);
    if (refused) return { state: "rejected", reason: refused };
    Object.assign(track, { state: "running", extended: 1, reason: `${reason.trim()} (${checkedBy})` });
    save(track);
    return view(uid);
  }
  function pause(uid, reason) {
    const track = get(uid);
    if (track?.state !== "running") return false;
    save({ ...track, state: "paused", reason });
    return true;
  }
  function end(uid, state, reason) {
    save({ ...get(uid), state, reason, ended_at: Date.now() });
    return view(uid);
  }
  function view(uid) {
    const track = get(uid);
    return track && { state: track.state, ownerWords: track.words, units: track.units, held: track.held, limitMinutes: limit(track), ...(track.reason && { reason: track.reason }) };
  }
  return { get, running, limit, start, unitDone, hold, resume, pause, end, view };
}
