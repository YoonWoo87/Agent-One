// 등록된 프로젝트 회신을 같은 Orca Item의 원래 대화에 한 번 전달한다.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { sendLocal } from "./receive-github-review.mjs";

const run = promisify(execFile);
const local = ["--environment", "local", "--json"];
const id = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const sha = /^[a-f0-9]{40}$/;
const request = /^[a-f0-9]{32}$/;
const terminal = new Set(["deployed", "prepared", "needs_rebase", "failed", "recovery_required"]);

async function readTravel({ readerRoot, requestId }) {
  // The operator supplies the reviewed Travel checkout. Only its existing read command is used.
  const { stdout } = await run("python", ["-E", "-s", "-B", "-m", "operations.pc_delivery.local_direct_cli",
    "status", "--request", requestId], { cwd: readerRoot, timeout: 45000, maxBuffer: 65536, windowsHide: true });
  return JSON.parse(stdout);
}

// The adapter namespace fixes the project and the authoritative reply format.
const adapters = {
  "travel-local-direct": {
    project: "travel",
    read: readTravel,
    parse(route, reply) {
      if (reply?.kind !== "travel-delivery" || reply.request_id !== route.requestId || !request.test(reply.nonce ?? ""))
        throw Error("Travel NAS reply does not match the registered request");
      if (reply.state === "absent") return null;
      if (reply.sha !== route.candidate) throw Error("Travel NAS reply does not match the registered candidate");
      if (["pending", "running"].includes(reply.state)) return null;
      if (!terminal.has(reply.state)) throw Error("Unrecognized Travel NAS reply state");
      return { state: reply.state, reference: reply.nonce };
    },
  },
};

export async function receiveRegisteredItemReply(route, { db, orca, read, send, probe = false }) {
  const { source, project, requestId, candidate, item, itemUid, chat, botId, readerRoot } = route;
  const adapter = Object.hasOwn(adapters, source) && adapters[source];
  if (!adapter || project !== adapter.project || !request.test(requestId ?? "") || !sha.test(candidate ?? "") ||
      !Number.isSafeInteger(item) || item < 1 || ![itemUid, chat, botId].every(value => typeof value === "string" && id.test(value)) ||
      typeof readerRoot !== "string" || !isAbsolute(readerRoot)) throw Error("Invalid registered item reply route");

  db.exec(`CREATE TABLE IF NOT EXISTS registered_item_reply (
    source TEXT NOT NULL, original_request TEXT NOT NULL, probe INTEGER NOT NULL,
    binding TEXT NOT NULL, message TEXT NOT NULL, source_receipt TEXT NOT NULL,
    transport_id TEXT NOT NULL, submitted INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (source, original_request, probe)
  ) STRICT`);
  const key = [source, requestId, Number(probe)];
  const binding = JSON.stringify([project, candidate, item, itemUid, botId, chat]);
  const where = "source=? AND original_request=? AND probe=?";
  const get = () => db.prepare(`SELECT * FROM registered_item_reply WHERE ${where}`).get(...key);
  let record = get();
  if (record && record.binding !== binding) throw Error("Reply already belongs to another registered route");
  const report = (state, row = record) => ({ state, item, project, source, originalRequest: requestId,
    ...(row && { sourceReceipt: JSON.parse(row.source_receipt), requestId: row.transport_id }) });
  if (record?.accepted) return report("accepted");
  const verifyItem = async () => {
    const response = await orca(["bot", "item", "show", String(item), ...local]);
    const current = response?.ok && response.result?.item;
    if (current?.uid !== itemUid || current.number !== item || current.owner?.botId !== botId ||
        current.assignee?.botId !== botId || current.chat?.id !== chat || current.chat.gone)
      throw Error("Reply's original Item and secretary chat could not be verified");
    return ["planned", "waiting", "in_progress", "working"].includes(current.status);
  };
  if (!record?.submitted && !await verifyItem()) return report("item_inactive");
  if (!record) {
    const receipt = adapter.parse(route, await (read ?? adapter.read)(route));
    if (!receipt) return report("awaiting_reply");
    if (!await verifyItem()) return report("item_inactive");
    const message = [
      probe ? "Agent-One 연결 시험입니다. 이 메시지는 지난 NAS 회신으로 전달만 확인합니다." :
        "Agent-One이 등록된 NAS 경로에서 이 작업의 원래 요청 회신을 확인했습니다.",
      `프로젝트 ${project}, Item ${item}, 소스 ${source}, 원래 요청 ${requestId}, 후보 ${candidate}, 상태 ${receipt.state}, 응답 식별자 ${receipt.reference}.`,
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
      : await send({ target, text: record.message, requestId: record.transport_id, begin: () => db.prepare(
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

export function watchRegisteredItemReplies(directory, db, orca) {
  let next = 0;
  return async () => {
    if (Date.now() < next) return;
    next = Date.now() + 120000;
    let routes;
    try { routes = JSON.parse(await readFile(join(directory, "registered-item-replies.json"), "utf8")); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    if (!Array.isArray(routes)) throw Error("Expected registered item reply routes");
    for (const route of routes) {
      try {
        await receiveRegisteredItemReply(route, { db, orca, send: input => sendLocal(input, orca) });
      } catch {
        console.error("Registered Item reply could not be verified");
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
