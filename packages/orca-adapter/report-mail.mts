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
  if (dispatch.action === "send") {
    try {
      await call([...send, "--subject", subject], dispatch.bytes);
    } catch {
      // Transports can lose the response after storing the message. Only inspect the mailbox below.
    }
  }
  const receiptRef = await lookupStoredMail(dispatch, call, route, target, subject);
  if (!receiptRef) return { ...dispatch.report, delivery: "unknown", requestRef: dispatch.operationRef };
  ledger.confirmReport(actor, dispatch.operationRef, binding, receiptRef);
  return { ...dispatch.report, delivery: "verified", receiptRef };
}

async function lookupStoredMail(
  dispatch: ReportDispatch, call: CallOrca, route: ReportRoute, target: string, subject: string,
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
      && sha256(new TextEncoder().encode(entry.body)) === dispatch.report.reportSha256) {
      return entry.id;
    }
  } catch {
    // Missing or incomplete history does not justify a new send.
  }
}
