import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [evidenceDirectory, fixturePath] = process.argv.slice(2);
if (!evidenceDirectory || !fixturePath) {
  process.stderr.write("Usage: node platform/macos/verify-orca-p0.mjs <evidence-directory> <input.txt>\n");
  process.exit(2);
}

function result(file) {
  const receipt = JSON.parse(readFileSync(join(evidenceDirectory, file), "utf8"));
  assert.ok(receipt.ok === true && receipt.result, `Unsuccessful Orca receipt: ${file}`);
  return receipt.result;
}

function completion(messages, dispatch) {
  const matching = messages.filter((message) => {
    if (message.type !== "worker_done" || message.run_id !== dispatch.runId) {
      return false;
    }
    const payload = JSON.parse(message.payload);
    return payload.dispatchId === dispatch.dispatchId
      && payload.taskId === dispatch.taskId
      && payload.outcome === "succeeded";
  });
  assert.ok(matching.length === 1, "Expected one completion for the exact Run, Task, and Dispatch");
  return matching[0];
}

function transcriptText(trace, role) {
  return trace.transcript.messages
    .filter((message) => message.role === role)
    .flatMap((message) => message.blocks)
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

const hash = createHash("sha256").update(readFileSync(fixturePath)).digest("hex");
const completed = result("worker-final.json");
const consumed = result("consumed-positive.json");
const history = result("inbox-after-positive.json");
const replay = result("replay-with-queued-message.json");
const original = completion(consumed.messages, completed);

assert.ok(completed.state === "succeeded" && completed.stage === "settled", "Positive Dispatch did not settle");
assert.ok(original.body.includes(hash), "Original completion hash does not match the fixture");
assert.ok(consumed.deliveryAcknowledged === true && consumed.deliveryId, "Original Delivery was not acknowledged");
assert.ok(result("peek-after-positive.json").messages.length === 0, "Consumed message is still unread");
assert.ok(completion(history.messages, completed).id === original.id, "Original completion is missing from history");
assert.ok(replay.mutation?.replayed === true
  && replay.mutation.requestId === consumed.mutation?.requestId
  && replay.deliveryId === consumed.deliveryId,
  "Request replay did not return the original Delivery");
assert.ok(completion(replay.messages, completed).id === original.id, "Request replay returned different mail");

const failedQuality = result("worker-negative.json");
const queuedBeforeReplay = result("peek-after-replay.json");
const queuedAfterReplay = result("peek-after-queued-replay.json");
const report = completion(queuedBeforeReplay.messages, failedQuality);
const trace = result("transcript-negative.json");
const assistantText = transcriptText(trace, "assistant");

assert.ok(failedQuality.state === "succeeded" && failedQuality.stage === "settled", "Report Dispatch did not settle");
assert.ok(report.id !== original.id && completion(queuedAfterReplay.messages, failedQuality).id === report.id,
  "Replay changed the separate unread completion");
assert.ok(report.body.includes(hash) && report.body.includes("QUALITY_VERDICT=FAIL"),
  "Completed Task did not report the expected failed quality check");
assert.ok(trace.dispatchId === failedQuality.dispatchId && trace.source === "transcript"
  && assistantText.includes(hash) && assistantText.includes("QUALITY_VERDICT=FAIL"),
  "Exact Dispatch transcript does not independently show the failed quality check");

const wakeDispatch = result("start-wake.json");
const sentReply = result("reply-wake.json");
const reply = readFileSync(join(evidenceDirectory, "reply-wake.txt"), "utf8");
const workerMailbox = result("inbox-wake-dispatch.json");
const wakeTranscript = result("transcript-wake-final.json");
assert.ok(/^M01_WAKE_REPLY_[a-f0-9]{24}$/.test(reply), "Expected a distinct synthetic reply");
assert.ok(sentReply.messageId && workerMailbox.messages.some((message) =>
  message.id === sentReply.messageId && message.body.includes(reply)),
  "Sent reply is missing from the exact worker mailbox");
assert.ok(wakeTranscript.dispatchId === wakeDispatch.dispatchId && wakeTranscript.source === "transcript"
  && transcriptText(wakeTranscript, "user").includes(reply),
  "Orca did not deliver the reply to the original worker turn sequence");

process.stdout.write("PASS: consumed mail remains in history, exact request replay preserves newer mail, "
  + "successful report submission carries failed quality, and the worker receives a native wake reply.\n");
