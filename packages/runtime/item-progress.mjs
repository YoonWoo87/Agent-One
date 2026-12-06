// 원래 Orca 대화의 Item 진행·차단·재개를 실제 등록 사건으로 검증한다.

const safeId = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const managedWait = /^Agent-One \[automation:([a-z0-9][a-z0-9_-]{0,127})\]/i;
const defaultWaitLifetime = 30 * 24 * 60 * 60 * 1000; // Orca one-shot event without a deadline.
const local = ["--environment","local","--json"];
const isWorking = status => status === "in_progress" || status === "working";
const text = value => typeof value === "string" && value.trim() && value.isWellFormed() && value.length <= 500;
const list = value => Array.isArray(value) && value.length <= 10 && value.every(text);
const linked = (item,id) => item.links.find(link => link.kind === "automation" && link.ref === id);
const summary = item => ({itemNumber:item.number,version:item.version});
const rejected = (item,reason) => ({state:"rejected",reason,...summary(item),itemStatus:item.status});

export function openItemProgress({db,scope,call,nativeSession,secretary}) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_item_block (
    scope TEXT, item TEXT, version INTEGER, details TEXT NOT NULL,
    PRIMARY KEY(scope,item)) STRICT`);
  const getBlock = db.prepare("SELECT version,details FROM runtime_item_block WHERE scope=? AND item=?");
  const saveBlock = db.prepare(`INSERT INTO runtime_item_block VALUES(?,?,?,?)
    ON CONFLICT(scope,item) DO UPDATE SET version=excluded.version,details=excluded.details
    WHERE excluded.version>runtime_item_block.version`);

  async function show(itemNumber, after) {
    if (!nativeSession) throw Error("Use the authenticated Orca secretary chat");
    if (!Number.isSafeInteger(itemNumber) || itemNumber < 1) throw Error("Invalid Orca Item number");
    const result = await call(["bot","item","show",String(itemNumber),...(after ? ["--after",after] : []),...local]);
    const view = result?.ok === true && result.result;
    const item = view?.item;
    if (!item || item.number !== itemNumber || !safeId.test(item.uid ?? "") ||
        !Number.isSafeInteger(item.version) || !Array.isArray(item.links) || !Array.isArray(view.events))
      throw Error("Orca Item lookup unavailable");
    const botId = secretary().botId;
    if (item.owner?.botId !== botId || item.assignee?.botId !== botId || item.chat?.id !== nativeSession || item.chat?.gone)
      throw Error("Orca Item outside the authenticated secretary chat");
    return view;
  }

  async function move(item,status,bodyFlag,body,wakeId) {
    let response;
    try {
      response = await call(["bot","item","set",item.uid,"--expected-version",String(item.version),
        "--status",status,...(wakeId ? ["--wake-id",wakeId] : []),...(bodyFlag ? [bodyFlag,"-"] : []),...local],
        bodyFlag ? Buffer.from(body) : undefined);
    } catch {
      // An uncertain write is never replayed automatically.
    }
    const receipt = response?.ok && response.result?.item;
    const eventId = response?.result?.eventId;
    const reachedStatus = status === "in-progress" ? isWorking(receipt?.status) : receipt?.status === status;
    if (receipt?.uid === item.uid && reachedStatus && receipt.version > item.version &&
        /^e\d+$/u.test(eventId ?? "") && receipt.lastEventId === eventId &&
        (status !== "waiting" || receipt.wait?.text === body)) return {item:receipt};
    let latest;
    try { latest = (await show(item.number)).item; } catch { latest = item; }
    return {error:rejected(latest,response?.error?.code ?? "write_unconfirmed")};
  }

  async function runs(id) {
    const reply = await call(["automations","runs","--id",id,"--limit","25",...local]);
    if (!reply?.ok || reply.result?.nextCursor || !Array.isArray(reply.result?.runs) ||
        reply.result.runs.some(run => run.automationId !== id || typeof run.status !== "string"))
      throw Error("Incomplete Orca wake history");
    return reply.result.runs;
  }

  async function verifyWake(item,id) {
    const link = linked(item,id);
    if (!link) return {reason:"wake_not_linked"};
    if (link.active !== true) return {reason:"wake_inactive"};
    const reply = await call(["automations","show",id,...local]);
    const wake = reply?.ok && reply.result?.automation;
    if (reply?.error?.code === "not_found") return {reason:"wake_inactive"};
    if (wake?.id !== id) return {reason:"wake_lookup_failed"};
    const expiresAt = wake.once?.by ?? wake.createdAt + defaultWaitLifetime;
    if (wake.enabled !== true || !wake.once || !Array.isArray(wake.on) || !wake.on.length ||
        !Number.isFinite(expiresAt) || expiresAt <= Date.now())
      return {reason:"wake_inactive"};
    if (wake.bot?.botId !== item.owner.botId || wake.bot.runsIn !== "chat" || wake.bot.chat?.sessionId !== nativeSession)
      return {reason:"wake_wrong_route"};
    if ((await runs(id)).some(run => run.trigger !== "manual" && !run.status.startsWith("skipped_")))
      return {reason:"wake_already_claimed"};
    return {wake,expiresAt};
  }

  async function advance({itemNumber,expectedVersion,wakeId,nextActions,attempts,missing,prerequisite}) {
    const {item} = await show(itemNumber);
    if (item.version !== expectedVersion) return rejected(item,"item_changed");
    if (!isWorking(item.status) && !["waiting","planned"].includes(item.status)) return rejected(item,"item_state_changed");
    if (!list(nextActions) || !list(attempts) || (wakeId !== "" && (typeof wakeId !== "string" || !safeId.test(wakeId))))
      throw Error("Invalid Item progress input");
    const activeWorkers = item.links.filter(link => link.kind === "dispatch" && link.state === "working")
      .map(link=>link.latest ?? link.ref);
    if (nextActions.length || activeWorkers.length) {
      const progress = {state:"continue",nextActions,activeWorkers};
      if (isWorking(item.status)) return {...progress,...summary(item)};
      const moved = await move(item,"in-progress");
      return moved.error ?? {...progress,...summary(moved.item)};
    }
    if (wakeId) {
      let verified;
      try { verified = await verifyWake(item,wakeId); } catch { return rejected(item,"wake_lookup_failed"); }
      if (!verified.wake) return rejected(item,verified.reason);
      const name = String(verified.wake.name ?? wakeId).replace(/\s+/gu," ").trim();
      const note = `Agent-One [automation:${wakeId}] ${name}`.slice(0,200).toWellFormed();
      const route = {wakeId,producer:name,chatId:nativeSession,expiresAt:verified.expiresAt};
      if (item.status === "waiting") {
        if (item.wait?.text === note) return {state:"waiting",...route,...summary(item)};
        return rejected(item,"existing_wait");
      }
      const moved = await move(item,"waiting","--note-file",note,wakeId);
      return moved.error ?? {state:"waiting",...route,...summary(moved.item)};
    }
    if (!attempts.length || !text(missing) || !text(prerequisite)) return rejected(item,"missing_wake");
    const details = {state:"blocked_no_wake",attempts,missing,prerequisite,userAction:"none"};
    const current = getBlock.get(scope,item.uid);
    if (item.status === "planned" && current?.version === item.version && current.details === JSON.stringify(details))
      return {...details,...summary(item)};
    const comment = ["차단됨 (blocked_no_wake)", "확인한 시도", ...attempts.map(value=>"- "+value),
      "확인되지 않은 근거 — "+missing,"필요한 선행 조건 — "+prerequisite,"현재 사용자에게 요청한 조치 없음"].join("\n");
    const moved = await move(item,"planned","--comment-file",comment);
    if (moved.error) return moved.error;
    saveBlock.run(scope,item.uid,moved.item.version,JSON.stringify(details));
    return {...details,...summary(moved.item)};
  }

  async function status({itemNumber}) {
    const {item} = await show(itemNumber);
    const block = getBlock.get(scope,item.uid);
    if (item.status === "planned" && block?.version === item.version)
      return {...JSON.parse(block.details),...summary(item)};
    return {state:item.status,...summary(item)};
  }

  async function resume({itemNumber,expectedVersion}) {
    let {item,events,nextCursor} = await show(itemNumber);
    if (item.version !== expectedVersion) return rejected(item,"item_changed");
    const id = item.status === "waiting" && managedWait.exec(item.wait?.text ?? "")?.[1];
    if (!id || !linked(item,id)) return rejected(item,"no_managed_wait");
    const matches = event => event.kind === "wait_ended" && event.data?.id === id &&
      event.data.chatId === nativeSession && safeId.test(event.data.runId ?? "") &&
      event.data.ending?.kind === "event" && event.data.ending.at >= item.wait.at &&
      typeof event.data.ending.event?.source === "string" && typeof event.data.ending.event?.event === "string";
    const fetched = new Set();
    while (!events.some(matches) && nextCursor && !fetched.has(nextCursor)) {
      fetched.add(nextCursor);
      const page = await show(itemNumber,nextCursor);
      if (page.item.version !== item.version) return rejected(page.item,"item_changed");
      ({events,nextCursor}=page);
    }
    let runId = events.find(matches)?.data.runId;
    if (!runId && linked(item,id).active) {
      // The automation's chat turn can start before Orca writes its wait_ended event.
      try {
        const run = (await runs(id)).find(run => run.trigger === "event" &&
          ["dispatched","completed"].includes(run.status) && run.chatSessionId === nativeSession &&
          run.event?.occurredAt >= item.wait.at && safeId.test(run.id ?? ""));
        runId = run?.id;
      } catch { return rejected(item,"wake_lookup_failed"); }
    }
    if (!runId) return rejected(item,"no_matching_wake");
    const moved = await move(item,"in-progress");
    return moved.error ?? {state:"resumed",wakeId:id,runId,...summary(moved.item)};
  }
  return {advance,status,resume};
}
