import { sha256 } from "../../contracts/archive-v1.mts";
import type { Candidate, OfficialReport, OwnerId } from "../../contracts/draft.mts";
import { CoreDenied, type CoreActor, type GoalLedger, type ReportDispatch } from "../core/goal-ledger.mts";
import { isRecord, result, type CallOrca } from "./cli.mts";

export type ReportRoute = {
  ownerId: OwnerId;
  projectId: string;
  runId: string;
  senderHandle: string;
  origin?: {botId:string; chatId:string};
};

function originalLinks(originals: readonly string[]) {
  return originals.map(url => {
    const file = new URL(url).searchParams.get("file");
    const name = file?.split("/").at(-1) || "첨부 파일";
    const label = name.replaceAll("&", "&amp;").replace(/[\\[\]*_`~]/gu, "\\$&");
    return `[${label}](<${url}>)`;
  });
}

function nativeReportMessages(dispatch: ReportDispatch) {
  const stored = JSON.parse(new TextDecoder().decode(dispatch.bytes));
  const originals: string[] = stored.originals ?? [];
  // 사용자에게는 수락 사실과 목표만 보이고, 수락 ID는 화면에 나오지 않는 주석으로만 남겨 도착 확인에 쓴다.
  const reference = dispatch.report.acceptanceRef;
  const visible = [["Agent-One 공식 수락", stored.objective].join("\n"), ...originalLinks(originals)].join("\n\n");
  const block = [`<!-- Agent-One report ${reference} -->`, visible, `<!-- /Agent-One report ${reference} -->`].join("\n");
  // 이전 형식(ID·후보 해시를 본문에 표시)으로 이미 보낸 보고도 계속 인식한다.
  const oldHeader = ["Agent-One 공식 수락 " + reference, stored.objective, "후보 " + dispatch.report.candidateSha256].join("\n");
  const oldLinked = [oldHeader, ...originalLinks(originals)].join("\n\n");
  const oldBlock = [`<!-- Agent-One report ${reference} -->`, oldLinked, `<!-- /Agent-One report ${reference} -->`].join("\n");
  return { linked: block, block, previous: [oldLinked, [oldHeader, ...originals].join("\n")], previousBlock: oldBlock };
}

function exactReportBlocks(text: string, block: string): string[] {
  const matches = [];
  let searchFrom = 0;
  for (let index = text.indexOf(block); index !== -1; index = text.indexOf(block, searchFrom)) {
    const end = index + block.length;
    if ((index === 0 || text[index - 1] === "\n") && (end === text.length || text[end] === "\n")) matches.push(block);
    searchFrom = end;
  }
  return matches;
}

function reportMailBody(dispatch: ReportDispatch): Uint8Array {
  const { originals, ...metadata } = JSON.parse(new TextDecoder().decode(dispatch.bytes));
  if (!originals?.length) return dispatch.bytes;
  const header = "```json\n" + JSON.stringify(metadata) + "\n```";
  return new TextEncoder().encode([header, ...originalLinks(originals)].join("\n\n"));
}

export async function recoverNativeChatReport(
  ledger: GoalLedger, context: CoreActor, candidate: Candidate, chatId: string, call: CallOrca,
): Promise<OfficialReport & { chatReply?: string; chatReplyBlock?: string }> {
  if (!/^[a-z0-9-]{12,128}$/i.test(chatId)) throw new CoreDenied("Invalid secretary chat binding");
  const target = "orca_session_id:" + chatId;
  const nativeRoute = JSON.stringify([target, "assistant-reply"]);
  const storedRoute = ledger.reportDeliveryRoute(context, candidate);
  const prior = storedRoute ? JSON.parse(storedRoute) : undefined;
  // Keep the existing reservation for a status mail to this exact registered chat.
  const route = storedRoute && Array.isArray(prior) && prior.length === 2 && prior[0] === target
    && typeof prior[1] === "string" && /^term_[a-z0-9_-]+$/i.test(prior[1]) ? storedRoute : nativeRoute;
  const read = ["agent", "read", target, "--environment", "local", "--limit", "100", "--json"];
  const firstRead = !storedRoute ? result(await call(read)) : undefined;
  if (!storedRoute && (!Array.isArray(firstRead?.entries) || (firstRead.orcaSessionId && firstRead.orcaSessionId !== chatId))) {
    throw new Error("Original Orca chat is unavailable");
  }
  const dispatch = ledger.claimReport(context, candidate, route);
  if (dispatch.action === "done") return { ...dispatch.report, delivery: "verified", receiptRef: dispatch.receiptRef };
  const { linked: chatReply, block: chatReplyBlock, previous, previousBlock } = nativeReportMessages(dispatch);
  const expected = new Set([chatReply, ...previous]);
  const trace = firstRead ?? result(await call(read).catch(() => undefined));
  const observed = Array.isArray(trace?.entries) && (!trace.orcaSessionId || trace.orcaSessionId === chatId)
    ? trace.entries.flatMap(entry => {
      if (!isRecord(entry) || entry.kind !== "message" || entry.role !== "assistant" || typeof entry.text !== "string") return [];
      const text = entry.text.trim();
      if (expected.has(text)) return [text];
      const current = exactReportBlocks(text, chatReplyBlock);
      return current.length ? current : exactReportBlocks(text, previousBlock);
    })
    : undefined;
  if (observed?.length === 1) {
    const receiptRef = "chat:" + chatId + ":" + sha256(new TextEncoder().encode(observed[0]));
    ledger.confirmReport(context, dispatch.operationRef, route, receiptRef);
    return { ...dispatch.report, delivery: "verified", receiptRef };
  }
  return { ...dispatch.report, delivery: "unknown", requestRef: dispatch.operationRef,
    ...(observed?.length === 0 && dispatch.action === "send" ? { chatReply, chatReplyBlock } : {}) };
}

// The route must come from authenticated owner/project configuration, never from a worker result.
export async function recoverReportMail(
  ledger: GoalLedger, context: CoreActor, candidate: Candidate, destination: ReportRoute, call: CallOrca,
): Promise<OfficialReport> {
  const actor = structuredClone(context);
  const route = structuredClone(destination);
  if (route.ownerId !== actor.ownerId || route.projectId !== actor.projectId
    || !/^run_[a-z0-9]+$/i.test(route.runId) || !/^term_[a-z0-9_-]+$/i.test(route.senderHandle)) {
    throw new CoreDenied("Invalid report mailbox binding");
  }
  if (route.origin && ![route.origin.botId,route.origin.chatId].every(id=>/^[a-z0-9-]{12,128}$/i.test(id))) {
    throw new CoreDenied("Invalid secretary chat binding");
  }
  const target = route.origin ? "orca_session_id:"+route.origin.chatId : `run:${route.runId}`;
  const binding = JSON.stringify([target, route.senderHandle]);
  const send = ["orchestration", "send", "--environment", "local", "--from", route.senderHandle,
    ...(route.origin ? ["--to","bot:"+route.origin.botId,"--chat",route.origin.chatId,"--run",route.runId] : ["--to",target]),
    "--type", "status", "--body-file", "-", "--json"];
  if (ledger.reportDeliveryState(actor, candidate) === "pending") {
    await call.prepare?.([...send, "--subject", "Agent-One"]);
  }
  const dispatch = ledger.claimReport(actor, candidate, binding);
  if (dispatch.action === "done") {
    return { ...dispatch.report, delivery: "verified", receiptRef: dispatch.receiptRef };
  }
  const subject = `Agent-One ${dispatch.operationRef}`;
  const body = reportMailBody(dispatch);
  if (dispatch.action === "send") {
    try {
      await call([...send, "--subject", subject], body);
    } catch {
      // Transports can lose the response after storing the message. Only inspect the mailbox below.
    }
  }
  const receiptRef = await lookupStoredMail(call, route, target, subject, new Set([
    sha256(body), dispatch.report.reportSha256,
  ]));
  if (!receiptRef) return { ...dispatch.report, delivery: "unknown", requestRef: dispatch.operationRef };
  ledger.confirmReport(actor, dispatch.operationRef, binding, receiptRef);
  return { ...dispatch.report, delivery: "verified", receiptRef };
}

async function lookupStoredMail(
  call: CallOrca, route: ReportRoute, target: string, subject: string, expectedHashes: ReadonlySet<string>,
): Promise<string | undefined> {
  try {
    const mailbox = result(await call(["orchestration", "inbox", "--environment", "local", ...(route.origin ? ["--run",route.runId] : ["--terminal",target]),
      "--limit", "100", "--full", "--json"]));
    if (!Array.isArray(mailbox?.messages)) return;
    const entries: unknown[] = mailbox.messages;
    const matching = entries.filter((entry) => isRecord(entry) && entry.subject === subject
      && entry.to_handle === target && entry.from_handle === route.senderHandle && entry.run_id === route.runId);
    if (matching.length !== 1) return;
    const entry = matching[0];
    if (isRecord(entry) && typeof entry.id === "string" && /^msg_[a-z0-9]+$/i.test(entry.id)
      && entry.type === "status" && typeof entry.body === "string"
      && expectedHashes.has(sha256(new TextEncoder().encode(entry.body)))) {
      return entry.id;
    }
  } catch {
    // Missing or incomplete history does not justify a new send.
  }
}
