// 등록된 프로젝트 회신을 같은 Orca Item의 원래 대화에 한 번 전달한다.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { sendLocal } from "./receive-github-review.mjs";
import { readTrialTurns, recordTrialTurn, replyBinding, trialEventSlot } from "./trial-turns.mjs";
import { deploymentAdapters, parseDeploymentReply, readStoredTrialOriginals, readTrialOriginals, runDeploymentCommand, trialSource, TrialTransportUnavailable } from "./nas-deployment.mjs";

const run = promisify(execFile);
const local = ["--environment", "local", "--json"];
const id = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const sha = /^[a-f0-9]{40}$/;
const request = /^[a-f0-9]{32}$/;
export async function receiveRegisteredItemReply(route, options) {
  const {db,orca,read,send,probe=false}=options;
  const { source, project, requestId, candidate, item, itemUid, chat, botId, readerRoot } = route;
  const adapter = Object.hasOwn(deploymentAdapters, project) && deploymentAdapters[project];
  if (!adapter || source !== adapter.source || !request.test(requestId ?? "") || !sha.test(candidate ?? "") ||
      !Number.isSafeInteger(item) || item < 1 || ![itemUid, chat, botId].every(value => typeof value === "string" && id.test(value)) ||
      typeof readerRoot !== "string" || !isAbsolute(readerRoot)) throw Error("Invalid registered item reply route");

  return deliverRegisteredReply(route,{db,orca,send,probe,read:async()=>{
    const raw = await (read ?? (value => runDeploymentCommand(value,"status",{requestId:value.requestId})))(route);
    const {state,terminal,reference}=parseDeploymentReply(route,raw);
    return {state,terminal,reference};
  }});
}

function replyItemMatches(route,item) {
  return item?.uid===route.itemUid && item.number===route.item && item.owner?.botId===route.botId &&
    item.assignee?.botId===route.botId && item.chat?.id===route.chat && !item.chat.gone;
}

async function replyItemActive(route,orca) {
  const response=await orca(["bot","item","show",String(route.item),...local]);
  const item=response?.ok && response.result?.item;
  if (!replyItemMatches(route,item)) throw Error("Reply's original Item and secretary chat could not be verified");
  return !item.question?.decisions?.length && ["planned","waiting","in_progress","working"].includes(item.status);
}

async function deliverRegisteredReply(route,{db,orca,send,probe=false,read,eventSlot,trialBinding}) {
  const {source,project,requestId,candidate,item,chat}=route;
  db.exec(`CREATE TABLE IF NOT EXISTS registered_item_reply (
    source TEXT NOT NULL, original_request TEXT NOT NULL, probe INTEGER NOT NULL,
    binding TEXT NOT NULL, message TEXT NOT NULL, source_receipt TEXT NOT NULL,
    transport_id TEXT NOT NULL, submitted INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (source, original_request, probe)
  ) STRICT`);
  const key = [source, eventSlot ? requestId+"/"+eventSlot : requestId, Number(probe)];
  const binding = replyBinding(route, trialBinding);
  const where = "source=? AND original_request=? AND probe=?";
  const get = () => db.prepare(`SELECT * FROM registered_item_reply WHERE ${where}`).get(...key);
  let record = get();
  if (record && record.binding !== binding) throw Error("Reply already belongs to another registered route");
  const report = (state, row = record) => ({ state, item, project, source, originalRequest: requestId,
    ...(row && { sourceReceipt: JSON.parse(row.source_receipt), requestId: row.transport_id }) });
  if (record?.accepted) return report("accepted");
  const verifyItem = () => replyItemActive(route,orca);
  if ((eventSlot || !record?.submitted) && !await verifyItem()) return report("item_inactive");
  if (!record) {
    const {state,terminal,reference,sha256} = await read();
    const receipt = {state,reference,...(sha256 && {sha256})};
    if (!terminal) return report("awaiting_reply");
    if (!await verifyItem()) return report("item_inactive");
    const message = [
      probe ? "Agent-One 연결 시험입니다. 이 메시지는 지난 NAS 회신으로 전달만 확인합니다." :
        "Agent-One이 등록된 NAS 경로에서 이 작업의 원래 요청 회신을 확인했습니다.",
      `프로젝트 ${project}, Item ${item}, 소스 ${source}, 원래 요청 ${requestId}, 후보 ${candidate}, 상태 ${receipt.state}, 응답 식별자 ${receipt.reference}.`,
      ...(eventSlot ? [`보호 단계 ${route.phase}, 이미지 ${route.imageDigest}, 원본 확인 지문 ${sha256}.`,
        "nas_deploy_status에서 위 원래 요청의 보호 기록을 조회하고, 승인된 다음 단계 또는 필요한 독립 회수를 같은 Item에 연결하세요."] : []),
      probe ? "이 대화에서 연결 확인만 답하고, Item 상태나 운영을 바꾸지 마세요." :
        "이 Item에서 정확한 회신과 남은 작업을 대조하세요. 실행 가능한 조치가 생기면 item_progress와 advance_item으로 같은 Item을 진행 중으로 바꾸고 이어가세요. 회신을 별도 승인이나 다른 후보의 결과로 처리하지 마세요.",
    ].join("\n");
    db.prepare(`INSERT INTO registered_item_reply
      (source,original_request,probe,binding,message,source_receipt,transport_id) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(...key, binding, message, JSON.stringify(receipt), randomUUID());
    record = get();
    if (record.binding !== binding) throw Error("Reply already belongs to another registered route");
    if (record.accepted) return report("accepted");
  }

  const target = "orca_session_id:" + chat;
  let response;
  try {
    response = record.submitted
      ? await orca(["agent", "send", target, record.message, "--retry-request", record.transport_id, ...local])
      : await send({ target, text: record.message, requestId: record.transport_id, prepare: verifyItem, begin: () => db.prepare(
        `UPDATE registered_item_reply SET submitted=1 WHERE ${where} AND submitted=0`
      ).run(...key).changes === 1 });
  } catch { return report("delivery_unconfirmed"); }
  const accepted = response?.ok && response.result?.receipt;
  if (accepted?.orcaSessionId === chat && accepted.requestId === record.transport_id) {
    db.prepare(`UPDATE registered_item_reply SET accepted=1 WHERE ${where}`).run(...key);
  }
  record = get();
  return report(record.accepted ? "accepted" : "delivery_unconfirmed");
}

async function readOwnTrialTurn(orca, chat, requestId) {
  const reply = await orca(["agent","wait",requestId,"--timeout","1",...local]).catch(()=>undefined);
  const receipt = reply?.ok && reply.result;
  if (receipt?.requestId !== requestId || receipt.orcaSessionId !== chat || receipt.turn !== "own") return;
  if (receipt.status === "done" && typeof receipt.outcome === "string" && receipt.outcome.length) return receipt;
  if (receipt.status === "timed_out" && receipt.stage === "turn_running") return receipt;
}

export async function receiveRegisteredTrialReplies(route,{db,orca,read,send}) {
  if (route.source!==trialSource || typeof read!=="function") throw Error("A registered protected trial provider is required");
  const active = await replyItemActive(route,orca);
  let raw;
  let unavailable = false;
  try {
    raw = await read(route);
  } catch (error) {
    if (!(error instanceof TrialTransportUnavailable)) throw error;
    unavailable = true;
  }
  const replies = unavailable ? readStoredTrialOriginals(db,route) : readTrialOriginals(db,route,raw);
  if (unavailable && !replies.at(-1)?.terminal) return {state:"provider_unavailable",deliveries:[]};
  if (!replies.length) return {state:"request_not_registered",deliveries:[]};
  const deliveries=[];
  for (const result of replies.filter(reply=>reply.terminal)) {
    const [previous] = readTrialTurns(db,route,[result]);
    let observed;
    if (!active) {
      if (!previous) return {state:"item_inactive",deliveries};
      if (previous.state === "delivery_unconfirmed") {
        const key = [route.source, route.requestId + "/" + trialEventSlot(result), previous.requestId];
        const submitted = "source=? AND original_request=? AND transport_id=? AND probe=0 AND submitted=1";
        if (!db.prepare(`SELECT 1 FROM registered_item_reply WHERE ${submitted}`).get(...key))
          return {state:"item_inactive",deliveries};
        observed = await readOwnTrialTurn(orca,route.chat,previous.requestId);
        if (!observed) return {state:"delivery_unconfirmed",deliveries:[...deliveries,previous]};
        db.exec("BEGIN IMMEDIATE");
        try {
          if (observed.status === "done") recordTrialTurn(db,previous.requestId,observed.outcome);
          db.prepare(`UPDATE registered_item_reply SET accepted=1 WHERE ${submitted}`).run(...key);
          db.exec("COMMIT");
        } catch (error) { db.exec("ROLLBACK"); throw error; }
      }
    }
    const delivery=await deliverRegisteredReply(route,{db,orca,send,read:async()=>result,
      eventSlot:trialEventSlot(result),trialBinding:[result.sha256]});
    if (delivery.state!=="accepted") return {state:delivery.state,deliveries:[...deliveries,delivery]};
    if (!previous?.turnOutcome && !observed) {
      const receipt = await readOwnTrialTurn(orca,route.chat,delivery.requestId);
      if (receipt?.status === "done") recordTrialTurn(db,delivery.requestId,receipt.outcome);
    }
    const [{turnOutcome}] = readTrialTurns(db,route,[result]);
    deliveries.push({...delivery,...(turnOutcome && {turnOutcome})});
    if (!turnOutcome) return {state:"turn_unconfirmed",deliveries};
  }
  return {state:deliveries.some(delivery=>delivery.turnOutcome!=="success") ? "turn_failed" :
    deliveries.length ? "resumed" : active ? "awaiting_reply" : "item_inactive",deliveries};
}

export function watchRegisteredItemReplies(directory, db, orca, deploymentRoutes = async () => [], trial) {
  let next = 0;
  return async () => {
    if (Date.now() < next) return;
    next = Date.now() + 120000;
    const routes = [];
    try {
      const registered = await deploymentRoutes();
      if (!Array.isArray(registered)) throw Error("Expected NAS deployment reply routes");
      routes.push(...registered);
    } catch {
      console.error("NAS deployment reply routes could not be read");
    }
    try {
      const previous = JSON.parse(await readFile(join(directory, "registered-item-replies.json"), "utf8"));
      if (!Array.isArray(previous)) throw Error("Expected registered Item reply routes");
      routes.push(...previous);
    } catch (error) {
      if (error.code !== "ENOENT") console.error("Registered Item reply routes could not be read");
    }
    for (const route of routes) {
      try {
        await receiveRegisteredItemReply(route, { db, orca, send: input => sendLocal(input, orca) });
      } catch {
        console.error("Registered Item reply could not be verified");
      }
    }
    if (trial) for (const route of await trial.routes()) {
      try {
        await receiveRegisteredTrialReplies(route,{db,orca,read:trial.read,send:input=>sendLocal(input,orca)});
      } catch {
        console.error("Registered protected Travel trial reply could not be verified");
      }
    }
  };
}

if (import.meta.main) {
  const [routePath, ledgerPath, flag] = process.argv.slice(2);
  if (![routePath, ledgerPath].every(value => typeof value === "string" && isAbsolute(value)) ||
      (flag !== undefined && flag !== "--probe")) throw Error("Use the private route and receipt ledger paths");
  const route = JSON.parse(await readFile(routePath, "utf8"));
  using db = new DatabaseSync(ledgerPath);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
  const orca = async args => JSON.parse((await run("orca", args, { timeout: 30000, windowsHide: true })).stdout);
  console.log(JSON.stringify(await receiveRegisteredItemReply(route, { db, orca, probe: flag === "--probe",
    send: input => sendLocal(input, orca) })));
}
