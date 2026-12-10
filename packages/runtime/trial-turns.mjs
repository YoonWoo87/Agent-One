// Orca identifies each original turn by its admitted transport request.
export const trialEventSlot = proof => proof.state === "recovered" ? "recovery" : "terminal";

export function replyBinding(route, fingerprints = []) {
  return JSON.stringify([route.project, route.candidate, route.item, route.itemUid, route.botId, route.chat, ...fingerprints]);
}

export function readTrialTurns(db, route, proofs) {
  const tableExists = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  if (!tableExists("registered_item_reply")) return [];
  const find = db.prepare(`SELECT transport_id, accepted, binding FROM registered_item_reply
    WHERE source=? AND original_request=? AND probe=0`);
  const outcomes = tableExists("registered_trial_turn") &&
    db.prepare("SELECT outcome FROM registered_trial_turn WHERE transport_id=?");
  const turns = [];
  for (const proof of proofs.filter(proof => proof.terminal)) {
    const row = find.get(route.source, route.requestId + "/" + trialEventSlot(proof));
    if (!row) continue;
    if (row.binding !== replyBinding(route, [proof.sha256])) throw Error("Reply already belongs to another registered route");
    const outcome = outcomes && outcomes.get(row.transport_id)?.outcome;
    const state = outcome ? (outcome === "success" ? "resumed" : "turn_failed") :
      (row.accepted ? "turn_unconfirmed" : "delivery_unconfirmed");
    turns.push({sourceState:proof.state, requestId:row.transport_id, state, ...(outcome && {turnOutcome:outcome})});
  }
  return turns;
}

export function recordTrialTurn(db, requestId, outcome) {
  db.exec(`CREATE TABLE IF NOT EXISTS registered_trial_turn (
    transport_id TEXT PRIMARY KEY, outcome TEXT NOT NULL
  ) STRICT`);
  db.prepare("INSERT INTO registered_trial_turn VALUES(?,?) ON CONFLICT DO NOTHING").run(requestId, outcome);
}
