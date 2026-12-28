// 다른 Item을 기다릴 때 필요한 결과를 적게 하고, 결과가 이미 있거나 혼자 할 일이 남은 대기를 거절하는 규칙.
const line=(value,max)=>typeof value==="string" && value.trim()!=="" && value.isWellFormed() && value.length<=max;
const kinds={code:"의 수정이 묶음 브랜치에 실리면",deployed:"의 배포가 운영에 켜지면",redeployed:"의 다음 배포가 운영에 켜지면",closed:"이 끝나면"};
// 배포 스크립트 사이의 짧은 틈을 끝난 것으로 보지 않게, 마지막 성공 뒤 이만큼 다음 실행이 없을 때만 켜진 것으로 본다.
const scriptQuiet=30*60_000;

export function openItemWait({db,scope,releases,deployedSince}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_item_wait(
    scope TEXT NOT NULL,item TEXT NOT NULL,item_number INTEGER NOT NULL,other TEXT NOT NULL,result TEXT NOT NULL,what TEXT NOT NULL,
    PRIMARY KEY(scope,item)) STRICT`);
  const get=db.prepare("SELECT * FROM runtime_item_wait WHERE scope=? AND item=?");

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

  // 대기를 막아야 하면 그 이유와 다음 행동을 돌려준다.
  function refuse({waitResult,remainingWork},other,slotWaiting) {
    if (!waitResult || !Object.hasOwn(kinds,waitResult.result ?? "") || !line(waitResult.what,150) || !Array.isArray(remainingWork) || !remainingWork.length ||
        remainingWork.length>20 || !remainingWork.every(entry=>line(entry?.work,200) && typeof entry.needsResult==="boolean"))
      return {reason:"wait_result_required",
        next:"waitResult에 필요한 결과의 종류(code, deployed, redeployed, closed)와 무엇인지(what)를, remainingWork에 이 Item에 남은 일을 하나씩 나눠 그 결과가 있어야만 할 수 있는지(needsResult)를 적으세요."};
    const now=remainingWork.filter(entry=>!entry.needsResult).map(entry=>entry.work);
    if (now.length) return {reason:"independent_work_first",startNow:now,
      next:"결과 없이 할 수 있는 일이 남아 있어 기다리지 않습니다. startNow의 일을 지금 하거나 배정하고, 끝난 뒤에도 결과가 필요하면 그때 기다리세요."};
    if (slotWaiting) return {reason:"slot_wait_is_automatic",
      next:"이 Item의 배정은 이미 자리를 기다리는 줄에 있습니다. 다른 Item을 기다리게 하지 마세요. 자리가 나면 Agent-One이 이 대화를 깨웁니다."};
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
    const live=liveSince(uid,item.wait.at ?? 0);
    return live && {status:"deployed",key:"deployed:"+live};
  }
  const waitedBy=uid=>db.prepare("SELECT item_number AS itemNumber,result,what FROM runtime_item_wait WHERE scope=? AND other=? ORDER BY item_number").all(scope,uid).map(row=>({...row}));
  const reason=uid=>get.get(scope,uid)?.what;
  return {refuse,note,save,clear,ready,waitedBy,reason};
}
