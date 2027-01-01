// 고쳐서 검증한 Item을 다음 배포까지 모아 두는 배포 묶음 원장. 배포 Item 하나가 프로젝트의 묶음 하나를 맡는다.
const day=24*60*60_000;
const commitPattern=/^[a-f0-9]{40}$/u;
const line=(value,max)=>typeof value==="string" && value.trim()!=="" && value.isWellFormed() && value.length<=max;
const outcomes=new Set(["applied","excluded","rolled_back","carried"]);

// 화면이 바뀐 수정인데 소유자가 볼 곳이 회신에 없으면 비서에게 그 자리에서 적게 한다. 일은 막지 않는다.
export function screenNext(reply) {
  let release;
  try { release=JSON.parse(reply).requiredOutputs?.release; } catch { return {}; }
  if (!release || typeof release!=="object" || Array.isArray(release) || release.preview || /^no screen change/iu.test(release.previewSkipped ?? "")) return {};
  return {screenNext:(release.previewSkipped ? `미리보기를 띄우지 못한 까닭 — ${String(release.previewSkipped).slice(0,300)}. ` : "회신에 미리보기도, 띄우지 못한 까닭도 없습니다. ")+
    "사용자가 보는 화면이 바뀐 수정이면 배포 뒤 볼 수 있는 화면 이름을 whereToSee에 적어 record_decision으로 남기세요. 하루 요약에 실립니다. 화면이 그대로면 넘어가세요. 다시 맡기거나 기다리지 않습니다."};
}

export function openReleaseBundle({db,scope,transaction}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_release_bundle(
    scope TEXT NOT NULL,item TEXT NOT NULL,item_number INTEGER NOT NULL,project TEXT NOT NULL,state TEXT NOT NULL,
    candidate TEXT,requested_at INTEGER,PRIMARY KEY(scope,item)) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS runtime_release_open ON runtime_release_bundle(scope,project) WHERE state='open';
    CREATE TABLE IF NOT EXISTS runtime_release_entry(
    scope TEXT NOT NULL,bundle TEXT NOT NULL,item TEXT NOT NULL,item_number INTEGER NOT NULL,commit_id TEXT NOT NULL,
    change TEXT NOT NULL,post_check TEXT NOT NULL,extra TEXT,state TEXT NOT NULL,loaded_at INTEGER NOT NULL,
    note TEXT,follow_up INTEGER,PRIMARY KEY(scope,bundle,item)) STRICT`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_release_entry') WHERE name='applied_at'").get())
    db.exec("ALTER TABLE runtime_release_entry ADD COLUMN applied_at INTEGER");
  if (!db.prepare("SELECT 1 FROM pragma_table_info('runtime_release_entry') WHERE name='found_by_bots'").get())
    db.exec("ALTER TABLE runtime_release_entry ADD COLUMN found_by_bots INTEGER");
  const get=uid=>db.prepare("SELECT * FROM runtime_release_bundle WHERE scope=? AND item=?").get(scope,uid);
  const openFor=project=>db.prepare("SELECT * FROM runtime_release_bundle WHERE scope=? AND project=? AND state='open'").get(scope,project);
  const entries=uid=>db.prepare("SELECT * FROM runtime_release_entry WHERE scope=? AND bundle=? ORDER BY loaded_at,rowid").all(scope,uid);
  const setState=db.prepare("UPDATE runtime_release_bundle SET state=? WHERE scope=? AND item=?");

  function validate(release) {
    if (!release || !Number.isSafeInteger(release.releaseItem) || release.releaseItem<1 || !commitPattern.test(release.commit ?? "") ||
        !line(release.change,1000) || !line(release.postDeployCheck,1000) || release.extraWork!==undefined && !line(release.extraWork,500) ||
        release.foundByBots!==undefined && typeof release.foundByBots!=="boolean")
      throw Error("release needs releaseItem, the full 40-character commit, change and postDeployCheck (up to 1000 characters each) and optional extraWork and foundByBots");
  }

  // 담당 PM의 회신이 이 커밋을 묶음 브랜치에 합치고 시험을 통과했다고 적은 것만 싣는다. 회신은 불리언을 문자열로 적기도 한다.
  function ready(goals,commit) {
    const find=value=>{
      if (!value || typeof value!=="object") return false;
      return !Array.isArray(value) && value.commit===commit && [true,"true"].includes(value.testsPassed) || Object.values(value).some(find);
    };
    let rows=[];
    try {
      const select=db.prepare("SELECT reply FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND instr(reply,?)>0");
      rows=goals.flatMap(({goal,revision})=>select.all(scope,goal,revision,commit));
    } catch { return false; }
    return rows.some(({reply})=>{ try { return find(JSON.parse(reply)); } catch { return false; } });
  }

  // 닫기 예약과 같은 거래에서 부른다. 닫기가 확인되면 settle이 실린 것으로 바꾼다.
  function reserve(bundle,item,release) {
    if (get(bundle)?.state!=="open") return false;
    db.prepare(`INSERT INTO runtime_release_entry(scope,bundle,item,item_number,commit_id,change,post_check,extra,found_by_bots,state,loaded_at)
      VALUES(?,?,?,?,?,?,?,?,?,'pending',?) ON CONFLICT(scope,bundle,item) DO UPDATE SET commit_id=excluded.commit_id,change=excluded.change,
      post_check=excluded.post_check,extra=excluded.extra,found_by_bots=excluded.found_by_bots,state='pending',loaded_at=excluded.loaded_at,note=NULL,follow_up=NULL`)
      .run(scope,bundle,item.uid,item.number,release.commit,release.change.trim(),release.postDeployCheck.trim(),release.extraWork?.trim() ?? null,release.foundByBots ? 1 : 0,Date.now());
    return true;
  }
  const cancelPending=uid=>db.prepare("DELETE FROM runtime_release_entry WHERE scope=? AND item=? AND state='pending'").run(scope,uid);
  function settle(uid) {
    db.prepare("UPDATE runtime_release_entry SET state='loaded' WHERE scope=? AND item=? AND state='pending'").run(scope,uid);
    if (get(uid)) setState.run("done",scope,uid);
  }

  function open(item,project,previousClosed) {
    if (!line(project,80)) throw Error("project must be one to 80 characters");
    project=project.trim();
    const own=get(item.uid);
    if (own) return own.project===project && own.state==="open" ? {state:"open"} : {state:"rejected",reason:"already_bundle",project:own.project,bundleState:own.state};
    if (db.prepare("SELECT 1 FROM runtime_release_entry WHERE scope=? AND item=? AND state='pending'").get(scope,item.uid))
      return {state:"rejected",reason:"load_unconfirmed"};
    const previous=openFor(project);
    if (previous && !previousClosed) return {state:"rejected",reason:"bundle_exists",releaseItem:previous.item_number};
    transaction(()=>{
      if (previous) setState.run("done",scope,previous.item);
      db.prepare("INSERT INTO runtime_release_bundle(scope,item,item_number,project,state) VALUES(?,?,?,?,'open')").run(scope,item.uid,item.number,project);
      // 소유자가 Orca에서 배포 Item을 직접 닫았으면 아직 나가지 않은 수정을 새 묶음으로 옮긴다.
      if (previous) db.prepare("UPDATE runtime_release_entry SET bundle=? WHERE scope=? AND bundle=? AND state IN ('pending','loaded')").run(item.uid,scope,previous.item);
    });
    return {state:"open"};
  }

  // 배포가 밀리거나 다시 배포할 때, 잠근 뒤 끝나 다음 묶음에 실린 수정도 함께 내보낸다. 두고 갈 때는 takeIn을 빈 목록으로 밝힌다(2026-12-27 Item 270·276).
  function lock(uid,candidate,takeIn) {
    if (!commitPattern.test(candidate ?? "")) throw Error("candidate must be the full 40-character commit to deploy");
    if (takeIn!==undefined && (!Array.isArray(takeIn) || takeIn.length>50 || !takeIn.every(number=>Number.isSafeInteger(number) && number>0)))
      throw Error("takeIn lists up to 50 Item numbers");
    return transaction(()=>{
      const bundle=get(uid), rows=entries(uid);
      if (!bundle || bundle.state==="done") return {state:"rejected",reason:"not_open_bundle"};
      const pending=rows.filter(row=>row.state==="pending").map(row=>row.item_number);
      if (pending.length) return {state:"rejected",reason:"load_unconfirmed",items:pending,
        next:"이 Item들은 닫혔는지 확인되지 않았습니다. 각 Item의 대화에서 complete_existing_item을 같은 내용으로 다시 부르거나 record에서 excluded로 빼세요."};
      const next=openFor(bundle.project), later=next && next.item!==uid ? entries(next.item).filter(row=>row.state==="loaded") : [];
      const finished=later.map(row=>row.item_number);
      if (!takeIn && finished.length) return {state:"rejected",reason:"finished_fixes_waiting",releaseItem:next.item_number,items:finished,
        next:"잠근 뒤 끝난 수정이 다음 묶음에 있습니다. 함께 내보낼 수정이 들어간 묶음 브랜치 커밋을 candidate로, 그 Item 번호를 takeIn으로 넣어 다시 부르고 새로 들어간 부분만 다시 시험하세요. 이 배포를 크게 늦추는 수정만 빼고, 모두 두고 가려면 takeIn을 빈 목록으로 넣으세요."};
      const unknown=(takeIn ?? []).filter(number=>!finished.includes(number));
      if (unknown.length) return {state:"rejected",reason:"not_in_next_bundle",items:unknown};
      if (!takeIn?.length && !rows.some(row=>row.state!=="excluded")) return {state:"rejected",reason:"bundle_empty"};
      for (const row of later) if (takeIn.includes(row.item_number))
        db.prepare("UPDATE OR REPLACE runtime_release_entry SET bundle=? WHERE scope=? AND bundle=? AND item=?").run(uid,scope,next.item,row.item);
      if (later.length && later.every(row=>takeIn.includes(row.item_number)))
        db.prepare("UPDATE runtime_release_bundle SET requested_at=NULL WHERE scope=? AND item=?").run(scope,next.item);
      db.prepare("UPDATE runtime_release_bundle SET state='locked',candidate=?,requested_at=NULL WHERE scope=? AND item=?").run(candidate,scope,uid);
      return {state:"locked"};
    });
  }

  // 배포는 끝났고 휴대폰 확인 같은 것만 남은 묶음은, 같은 프로젝트에서 뒤에 나가 이미 켜진 배포가 그 확인을 이어받는다.
  // 확인은 가장 새 판에서 한 번만 하면 되는데 지난 묶음마다 따로 열려 있었다(2027-01-01 Item 270·280·290·303·310).
  const later=uid=>db.prepare(`SELECT n.item,n.item_number FROM runtime_release_bundle o JOIN runtime_release_bundle n ON n.scope=o.scope AND n.project=o.project
    WHERE o.scope=? AND o.item=? AND o.state='locked' AND n.state='locked' AND n.rowid>o.rowid ORDER BY n.rowid DESC`).all(scope,uid);
  const unchecked=uid=>entries(uid).filter(row=>row.state==="loaded").map(row=>row.item_number);
  const carryTo=(uid,isLive)=>unchecked(uid).length ? later(uid).find(row=>isLive(row.item))?.item_number : undefined;
  const carryFrom=uid=>db.prepare(`SELECT o.item,o.item_number FROM runtime_release_bundle o JOIN runtime_release_bundle n ON n.scope=o.scope AND n.project=o.project
    WHERE n.scope=? AND n.item=? AND n.state='locked' AND o.state='locked' AND o.rowid<n.rowid ORDER BY o.rowid`).all(scope,uid)
    .map(row=>({releaseItem:row.item_number,items:unchecked(row.item)})).filter(row=>row.items.length);

  function record(uid,results,isLive=()=>false) {
    if (!Array.isArray(results) || !results.length || results.length>50 || results.some(result=>!Number.isSafeInteger(result?.itemNumber) ||
        !outcomes.has(result.outcome) || !line(result.note,300) || result.followUpItem!==undefined && !(Number.isSafeInteger(result.followUpItem) && result.followUpItem>0)))
      throw Error("results lists up to 50 of itemNumber, outcome (applied, excluded, rolled_back or carried), note and optional followUpItem");
    return transaction(()=>{
      const bundle=get(uid);
      if (!bundle) return {state:"rejected",reason:"not_open_bundle"};
      const rows=new Map(entries(uid).map(row=>[row.item_number,row]));
      for (const {itemNumber,outcome,followUpItem} of results) {
        const row=rows.get(itemNumber);
        const reason=!row ? "not_in_bundle" : outcome!=="excluded" && bundle.state==="open" ? "bundle_not_locked" :
          outcome!=="excluded" && row.state==="pending" ? "load_unconfirmed" :
          outcome==="carried" && (row.state!=="loaded" || !later(uid).some(next=>next.item_number===followUpItem && isLive(next.item) &&
            !entries(next.item).some(entry=>entry.item===row.item))) ? "carry_target_required" :
          outcome==="excluded" && row.state!=="pending" && (followUpItem===undefined || followUpItem===itemNumber) ? "follow_up_required" : undefined;
        if (reason) return {state:"rejected",reason,item:itemNumber,
          ...(reason==="follow_up_required" ? {next:"뺀 수정은 원래 번호를 적은 새 Item으로 이어서 고치고 그 번호를 followUpItem에 넣으세요."} : {}),
          ...(reason==="carry_target_required" ? {next:"아직 확인하지 못한 수정만, 같은 프로젝트에서 이 묶음 뒤에 배포돼 이미 운영에 켜진 배포 Item으로 넘깁니다. 그 번호를 followUpItem에, 남은 확인을 note에 적으세요."} : {})};
      }
      for (const {itemNumber,outcome,note,followUpItem} of results) {
        if (outcome==="carried") db.prepare(`INSERT INTO runtime_release_entry(scope,bundle,item,item_number,commit_id,change,post_check,extra,found_by_bots,state,loaded_at)
          SELECT scope,?,item,item_number,commit_id,change,?,extra,found_by_bots,'loaded',loaded_at FROM runtime_release_entry WHERE scope=? AND bundle=? AND item_number=?`)
          .run(later(uid).find(next=>next.item_number===followUpItem).item,`배포 Item ${bundle.item_number}에서 넘어온 확인: ${note.trim()}`,scope,uid,itemNumber);
        db.prepare(`UPDATE runtime_release_entry SET applied_at=CASE WHEN ?<>'applied' THEN NULL WHEN state='applied' THEN applied_at ELSE ? END,
          state=?,note=?,follow_up=? WHERE scope=? AND bundle=? AND item_number=?`)
          .run(outcome,Date.now(),outcome,note.trim(),followUpItem ?? null,scope,uid,itemNumber);
      }
      return {state:"recorded"};
    });
  }

  // 배포 Item은 묶음을 잠그고 실린 수정마다 운영 결과를 적은 뒤에만 닫는다. 빈 묶음은 그대로 닫을 수 있다.
  function closeBlocked(uid) {
    const bundle=get(uid);
    if (!bundle || bundle.state==="done") return;
    const waiting=entries(uid).filter(row=>!["applied","excluded","carried"].includes(row.state)).map(row=>row.item_number);
    if (waiting.length) return {items:waiting,next:"실린 수정마다 운영에서 확인하고 release_bundle의 record로 결과를 적은 뒤 닫으세요. 확인만 남았고 뒤에 나간 배포가 이미 켜졌으면 carried로 그 배포 Item에 넘기고 닫으세요."};
  }

  const isRequested=row=>row.state==="loaded" && !row.found_by_bots;
  // 사람이 요청한 첫 수정이 실린 지 하루가 지났거나 지금 배포하기로 했으면 배포 Item의 대화를 깨운다. 잠그지 않으면 하루에 한 번 다시 알린다.
  function due(uid,now) {
    const bundle=get(uid);
    if (bundle?.state!=="open") return;
    const loaded=entries(uid).filter(row=>row.state==="loaded");
    if (!loaded.length) return;
    if (bundle.requested_at) return {key:`now:${bundle.requested_at}:${Math.floor((now-bundle.requested_at)/day)}`,reason:"release_requested",items:loaded.map(row=>row.item_number)};
    const first=loaded.find(isRequested), days=first ? Math.floor((now-first.loaded_at)/day) : 0;
    if (days>=1) return {key:`${first.loaded_at}:${days}`,reason:"release_due",items:loaded.map(row=>row.item_number)};
  }
  // 봇이 검수나 확인에서 스스로 찾은 수정만 실렸으면 배포를 따로 시작하지 않는다. 사람이 요청한 수정의 다음 배포에 함께 나간다.
  // 작은 수정마다 배포하느라 배포 준비와 확인이 하루 배정 비용의 약 41%였다(2027-01-01 소유자 결정).
  function request(uid,ownerAsked) {
    if (get(uid)?.state!=="open") return {state:"rejected",reason:"not_open_bundle"};
    const loaded=entries(uid).filter(row=>row.state==="loaded");
    if (!loaded.length) return {state:"rejected",reason:"bundle_empty"};
    if (!ownerAsked && !loaded.some(isRequested)) return {state:"rejected",reason:"only_bot_findings",
      next:"봇이 찾은 수정만 실려 있어 지금 배포하지 않습니다. 사람이 요청한 수정이 실리면 함께 나갑니다. 기다리는 동안 할 일은 없습니다. 소유자가 지금 배포하라고 했을 때만 ownerAsked를 넣어 다시 부르세요."};
    db.prepare("UPDATE runtime_release_bundle SET requested_at=coalesce(requested_at,?) WHERE scope=? AND item=?").run(Date.now(),scope,uid);
    return {state:"release_requested"};
  }

  function view(uid) {
    const bundle=get(uid);
    if (!bundle) return;
    const rows=entries(uid), first=rows.find(isRequested);
    return {project:bundle.project,state:bundle.state,...(bundle.candidate ? {candidate:bundle.candidate} : {}),
      ...(bundle.state==="open" && first ? {deployBy:new Date(first.loaded_at+day).toISOString()} : {}),
      items:rows.map(row=>({itemNumber:row.item_number,state:row.state,commit:row.commit_id,change:row.change,postDeployCheck:row.post_check,
        ...(row.extra ? {extraWork:row.extra} : {}),...(row.found_by_bots ? {foundByBots:true} : {}),...(row.note ? {note:row.note} : {}),...(row.follow_up ? {followUpItem:row.follow_up} : {})}))};
  }
  // 닫힌 수정이 아직 배포를 기다리면 그 배포 Item 번호를 돌려준다.
  const waitingIn=uid=>db.prepare(`SELECT b.item_number AS number FROM runtime_release_entry e JOIN runtime_release_bundle b
    ON b.scope=e.scope AND b.item=e.bundle WHERE e.scope=? AND e.item=? AND e.state IN ('loaded','rolled_back') ORDER BY e.loaded_at DESC LIMIT 1`).get(scope,uid)?.number;

  // 같은 프로젝트에서 잠갔지만 아직 닫히지 않은 배포 Item. 방금 끝난 수정을 함께 내보낼 수 있다.
  const lockedFor=project=>db.prepare("SELECT item_number AS number FROM runtime_release_bundle WHERE scope=? AND project=? AND state='locked' ORDER BY item_number DESC LIMIT 1").get(scope,project)?.number;
  // 어떤 방법으로 배포했든, 그 시각 뒤에 운영에서 확인된 첫 수정의 시각.
  const appliedSince=(uid,at)=>db.prepare("SELECT min(applied_at) AS at FROM runtime_release_entry WHERE scope=? AND bundle=? AND state='applied' AND applied_at>?").get(scope,uid,at).at;

  return {lockedFor,appliedSince,get,openFor,validate,ready,reserve,cancelPending,settle,open,lock,record,carryTo,carryFrom,closeBlocked,due,request,view,waitingIn};
}
