// 같은 종류의 지난 배정이 회신까지 걸린 시간에서 새 배정에 적을 할당 시간을 뽑는다. 봇이 짐작한 값은 쓰지 않는다.
const minute = 60_000;
// 최근 배정만 보고, 견줄 배정이 이보다 적으면 시간을 정하지 않는다.
const recent = 50, enough = 5;
export const overNames = { tests: "시험이 느림", scope: "지시보다 일이 많음", earlier_step: "앞 단계 결과가 모자람", command_wait: "PC·NAS 차례", rework: "고친 것을 다시 고침", other: "그 밖" };
export const timeRule = "timeAllotted comes from how long earlier assignments of this kind took. It is a signal, not a deadline: never skip or narrow a test or a review to fit it. " +
  "If the work took longer than limitMinutes, put timeOver:{cause,note} beside requiredOutputs. cause is tests (tests or builds were slow), scope (more work than the instructions said), " +
  "earlier_step (the previous result was incomplete), command_wait (waiting for a PC or NAS turn), rework (a fix failed and was redone) or other, and note is one Korean sentence. " +
  "If Agent-One asks while you work, answer with the same cause and what remains, then continue.";

const parsed = (value) => { try { return JSON.parse(value); } catch { return undefined; } };
const at = (sorted, share) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)];

// 보통 값은 중앙값, 넉넉한 값은 열에 여덟이 끝난 시간이다. 막혀서 돌아온 회신은 일을 마친 시간이 아니므로 뺀다.
export function allotTime(db, scope, { role, tier = "standard" }) {
  const rows = db.prepare(`SELECT replied_at-sending_at AS took, json_extract(body,'$.tier') AS tier, reply FROM runtime_assignment
    WHERE scope=? AND role=? AND sending_at IS NOT NULL AND replied_at>sending_at ORDER BY replied_at DESC LIMIT 200`).all(scope, role)
    .filter((row) => !["blocked", "needs_owner"].includes(parsed(row.reply)?.disposition));
  const same = rows.filter((row) => (row.tier ?? "standard") === tier);
  const used = (same.length >= enough ? same : rows).slice(0, recent);
  if (used.length < enough) return undefined;
  const sorted = used.map((row) => row.took).sort((a, b) => a - b);
  const typicalMinutes = Math.max(1, Math.round(at(sorted, 0.5) / minute));
  return { typicalMinutes, limitMinutes: Math.max(typicalMinutes, Math.ceil(at(sorted, 0.8) / minute)), samples: used.length };
}

// 회신에 적힌 초과 사유. 형식이 다르면 없는 것으로 본다.
export function timeOver(reply) {
  const value = parsed(reply)?.timeOver;
  if (!Object.hasOwn(overNames, value?.cause ?? "")) return undefined;
  return { cause: value.cause, note: typeof value.note === "string" ? value.note.replace(/\s+/gu, " ").trim().slice(0, 300) : "" };
}
