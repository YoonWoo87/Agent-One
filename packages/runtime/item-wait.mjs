// 다른 Item을 기다릴 때 필요한 결과를 적게 하고, 결과가 이미 있거나 혼자 할 일이 남은 대기를 거절하는 규칙.
const line=(value,max)=>typeof value==="string" && value.trim()!=="" && value.isWellFormed() && value.length<=max;
const kinds={code:"의 수정이 묶음 브랜치에 실리면",deployed:"의 배포가 운영에 켜지면",redeployed:"의 다음 배포가 운영에 켜지면",replied:"에서 맡긴 일의 회신이 오면",closed:"이 끝나면"};
// 배포 스크립트 사이의 짧은 틈을 끝난 것으로 보지 않게, 마지막 성공 뒤 이만큼 다음 실행이 없을 때만 켜진 것으로 본다.
const scriptQuiet=30*60_000;

// 일하는 담당이 없는 Item은 Orca에서 '진행 중' 대신 이 메모를 단 '대기'로 보인다. 런타임 안에서는 예전처럼 진행 중으로 다룬다(2026-12-28: 진행 중 10개 가운데 8개가 쉬고 있었다).
const pausedNote=/^Agent-One 대기 · (?:(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})까지 · )?/u;
export const isPaused=item=>item?.status==="waiting" && pausedNote.test(item.wait?.text ?? "");
export const pauseNote=(why,until)=>{
  const two=value=>String(value).padStart(2,"0"), at=until && new Date(until);
  return `Agent-One 대기 · ${at ? `${at.getFullYear()}-${two(at.getMonth()+1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}까지 · ` : ""}${why.replace(/\s+/gu," ").trim()}`;
};
// 비서가 정한 대기면 그 시각을, 담당이 없어 저절로 바뀐 대기면 undefined를 돌려준다.
export const pausedUntil=wait=>{ const [,day,time]=pausedNote.exec(wait?.text ?? "") ?? []; return day && new Date(`${day}T${time}`).getTime(); };

export function openItemWait({db,scope,releases,deployedSince,repliedSince,workedSince}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_item_wait(
    scope TEXT NOT NULL,item TEXT NOT NULL,item_number INTEGER NOT NULL,other TEXT NOT NULL,result TEXT NOT NULL,what TEXT NOT NULL,
    PRIMARY KEY(scope,item)) STRICT`);
  const get=db.prepare("SELECT * FROM runtime_item_wait WHERE scope=? AND item=?");
  // 새로 한 일 없이 날짜만 미루며 오지 않을 결과를 기다리지 않게, 시각을 정한 대기가 헛되이 끝난 횟수를 센다(2026-12-31 Item 292).
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_item_timed_wait(
    scope TEXT NOT NULL,item TEXT NOT NULL,since INTEGER NOT NULL,until INTEGER NOT NULL,misses INTEGER NOT NULL,PRIMARY KEY(scope,item)) STRICT`);
  function missed(uid,now=Date.now()) {
    const row=db.prepare("SELECT * FROM runtime_item_timed_wait WHERE scope=? AND item=?").get(scope,uid);
    return !row || workedSince(uid,row.since) ? 0 : row.misses+(row.until<=now ? 1 : 0);
  }
  const saveUntil=(uid,until,now=Date.now())=>db.prepare("INSERT OR REPLACE INTO runtime_item_timed_wait VALUES(?,?,?,?,?)").run(scope,uid,now,until,missed(uid,now));

  // 접수를 거친 배포, 배포 Item이 적은 운영 확인, 끝난 NAS 스크립트 순으로 그 시각 뒤에 운영에 켜진 증거를 찾는다.
  function liveSince(uid,at=0,now=Date.now()) {
    const deployed=deployedSince(uid,at);
    if (deployed) return deployed;
    const applied=releases.appliedSince(uid,at);
    if (applied) return "applied-"+applied;
    try {
      if (db.prepare("SELECT 1 FROM runtime_nas_request WHERE scope=? AND item_uid=? AND (last_state IS NULL OR last_state NOT IN ('failed','succeeded','deployed')) AND updated_at>?")
        .get(scope,uid,now-2*60*60_000)) return;
    } catch { /* NAS 배포 원장이 없는 설치는 진행 중인 배포도 없다. */ }
    try {
      const run=db.prepare("SELECT state,result,finished_at FROM runtime_nas_script_run WHERE scope=? AND item_uid=? ORDER BY started_at DESC LIMIT 1").get(scope,uid);
      if (run?.state==="completed" && run.finished_at>at && now-run.finished_at>=scriptQuiet && JSON.parse(run.result).exit_code===0) return "script-"+run.finished_at;
    } catch { /* NAS 스크립트 원장이 없는 설치는 그 배포가 없다. */ }
  }

  const validWork=work=>Array.isArray(work) && work.length>0 && work.length<=20 && work.every(entry=>line(entry?.work,200) && typeof entry.needsResult==="boolean");
  function workFirst(remainingWork,slotWaiting) {
    const now=remainingWork.filter(entry=>!entry.needsResult).map(entry=>entry.work);
    if (now.length) return {reason:"independent_work_first",startNow:now,
      next:"결과 없이 할 수 있는 일이 남아 있어 기다리지 않습니다. startNow의 일을 지금 하거나 배정하고, 끝난 뒤에도 결과가 필요하면 그때 기다리세요."};
    if (slotWaiting) return {reason:"slot_wait_is_automatic",
      next:"이 Item의 배정은 이미 자리를 기다리는 줄에 있습니다. 따로 기다리게 하지 마세요. 자리가 나면 Agent-One이 이 대화를 깨웁니다."};
  }
  // 정해진 시각을 기다리는 대기. 너무 멀면 잊히므로 7일 안에서만 받는다.
  function refuseUntil({waitUntil,remainingWork},slotWaiting,uid,now=Date.now()) {
    const at=Date.parse(waitUntil?.at ?? "");
    if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(waitUntil?.at ?? "") || !(at>now+60_000 && at<=now+7*24*60*60_000) || !line(waitUntil.what,120) || !validWork(remainingWork))
      return {reason:"wait_until_required",
        next:"waitUntil의 at에 다시 볼 시각을 시간대까지 적은 형식(예 2026-12-29T09:05:00+09:00, 7일 안)으로, what에 무엇을 기다리는지를, remainingWork에 이 Item에 남은 일과 그 일이 정말 그때까지 시작할 수 없는지(needsResult)를 적으세요."};
    const early=workFirst(remainingWork,slotWaiting);
    if (early) return early;
    // 텔레그램 메뉴를 누가 쓴 기록을 세 번 이어 기다렸다(2027-01-02 Item 361). 그 시각이 된다고 생기는 결과가 아니다.
    if (waitUntil.happensBy!=="schedule") return {reason:"nobody_will_do_it",
      next:"누가 써 봐야 생기는 결과는 시각을 정해 기다리지 않습니다. 시험 계정으로 지금 직접 해 보고 결과를 적으세요. 소유자의 기기나 계정으로만 할 수 있으면 approvalQuestion과 approvalKind owner_action으로 지금 한 번 물으세요. 예약 작업, 장 시작, 날짜처럼 그 시각에 저절로 생기는 결과면 happensBy를 schedule로 적으세요."};
    if (missed(uid,now)>=3) return {reason:"result_never_came",
      next:"이 Item은 새로 한 일 없이 세 번 기다렸지만 결과가 오지 않았습니다. 날짜만 다시 미루지 않습니다. 그 결과를 내는 일이 없으면 지금 배정하고, 할 수 없으면 그 결과 없이 정해 record_decision으로 남기세요."};
  }
  // 대기를 막아야 하면 그 이유와 다음 행동을 돌려준다.
  function refuse({waitResult,remainingWork},other,slotWaiting) {
    if (!waitResult || !Object.hasOwn(kinds,waitResult.result ?? "") || !line(waitResult.what,150) || !validWork(remainingWork))
      return {reason:"wait_result_required",
        next:"waitResult에 필요한 결과의 종류(code, deployed, redeployed, replied, closed)와 무엇인지(what)를, remainingWork에 이 Item에 남은 일을 하나씩 나눠 그 결과가 있어야만 할 수 있는지(needsResult)를 적으세요."};
    const early=workFirst(remainingWork,slotWaiting);
    if (early) return early;
    const bundle=releases.get(other.uid), {result}=waitResult;
    if (bundle && ["code","closed"].includes(result)) return {reason:"wait_for_release_result",
      next:"배포 Item은 배포 뒤 확인 때문에 오래 열려 있어 닫히기를 기다리지 않습니다. 실린 코드는 묶음 브랜치에 있으니 지금 이어가고, 운영에 켜져야만 할 수 있으면 result를 deployed로 적으세요."};
    if (result==="code" && releases.waitingIn(other.uid)) return {reason:"result_ready",next:"그 수정은 이미 묶음 브랜치에 있습니다. 기다리지 말고 거기서 이어가세요."};
    if (result==="deployed" && liveSince(other.uid)) return {reason:"result_ready",
      next:"그 Item의 배포는 이미 운영에 켜졌습니다. 닫히기를 기다리지 말고 지금 이어가세요. 앞으로 나갈 다음 배포가 꼭 필요하면 result를 redeployed로 적으세요."};
  }
  const note=(other,{result,what})=>`Agent-One [item:${other.number}:${other.uid}] Item ${other.number}${kinds[result]} 재개 · ${what.replace(/\s+/gu," ").trim()}`.slice(0,200).toWellFormed().trimEnd();
  const save=(item,other,{result,what})=>db.prepare(`INSERT INTO runtime_item_wait VALUES(?,?,?,?,?,?) ON CONFLICT(scope,item) DO UPDATE SET
    other=excluded.other,result=excluded.result,what=excluded.what`).run(scope,item.uid,item.number,other.uid,result,what.trim());
  const clear=uid=>db.prepare("DELETE FROM runtime_item_wait WHERE scope=? AND item=?").run(scope,uid);
  // 예전 판이 건 대기에는 필요한 결과가 적혀 있지 않으므로 배포로도 깨운다.
  function ready(item,uid) {
    const want=get.get(scope,item.uid), result=want?.other===uid ? want.result : undefined;
    if (result==="closed") return;
    if (result==="code") { const bundle=releases.waitingIn(uid); return bundle && {status:"loaded",key:"loaded:"+bundle}; }
    if (result==="replied") return repliedSince(uid,item.wait.at ?? 0) && {status:"replied",key:"replied:"+item.wait.at};
    const live=liveSince(uid,item.wait.at ?? 0);
    return live && {status:"deployed",key:"deployed:"+live};
  }
  const waitedBy=uid=>db.prepare("SELECT item_number AS itemNumber,result,what FROM runtime_item_wait WHERE scope=? AND other=? ORDER BY 1").all(scope,uid).map(row=>({...row}));
  const reason=uid=>get.get(scope,uid)?.what;
  return {saveUntil,refuse,refuseUntil,note,save,clear,ready,waitedBy,reason};
}
