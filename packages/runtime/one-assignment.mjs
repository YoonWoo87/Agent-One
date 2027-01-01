// 한 Item에 구현 배정이 이미 있으면 까닭(followUp)이 있을 때만 하나 더 내보낸다.
const implementers = ["software_pm", "ui_ux_pm"];
const reasons = ["failed", "owner_added", "after_deploy"];
const parsed = (reply) => { try { return JSON.parse(reply); } catch { return undefined; } };

// 배정을 시키는 안내가 도구 거절에 막히지 않게 덧붙인다.
export const followUpNote = " 구현 배정이 이미 있으면 assign_role의 followUp에 까닭(failed, owner_added, after_deploy)을 넣으세요. 앞 배정이 회신 전이면 owner_added만 되고, 이어받기는 reassign_role의 supersedes로 합니다.";

export function openOneAssignment({ db, scope, itemOfGoal, itemGoals }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_assignment_followup_reason(scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL,
    assignment TEXT NOT NULL, reason TEXT NOT NULL, what TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(scope,goal,revision,assignment)) STRICT`);

  function hold({ goalId, revision, assignmentId, role, continueFrom }, followUp) {
    if (!implementers.includes(role)) return;
    const uid = itemOfGoal(scope, goalId);
    if (!uid) return;
    const goals = itemGoals(uid);
    const rows = goals.flatMap(({ goal, revision }) => db.prepare(`SELECT a.rowid AS seq,a.goal,a.revision,a.assignment,a.role,a.sending,a.reply,f.reason,
      EXISTS(SELECT 1 FROM runtime_assignment n WHERE n.scope=a.scope AND n.goal=a.goal AND n.revision=a.revision AND n.supersedes=a.assignment) AS replaced
      FROM runtime_assignment a LEFT JOIN runtime_assignment_followup_reason f USING(scope,goal,revision,assignment)
      WHERE a.scope=? AND a.goal=? AND a.revision=?`).all(scope, goal, revision));
    // 같은 배정 ID를 다시 부르는 것은 회수나 재시도다.
    if (rows.some((row) => row.goal === goalId && row.revision === revision && row.assignment === assignmentId)) return;
    // 가장 나중에 보냈거나 회신한 구현 배정 하나로만 판단한다.
    const latest = rows.filter((row) => row.role === "software_pm" && !row.replaced && (row.sending === 1 || row.reply !== null))
      .sort((a, b) => b.seq - a.seq)[0];
    if (!latest) return;
    const running = latest.reply === null;
    if (!running && !["ready", "completed"].includes(parsed(latest.reply)?.disposition)) return;
    const { reason, what } = followUp ?? {};
    if (reasons.includes(reason) && typeof what === "string" && what.trim() !== "" && what.length <= 300 &&
      (running ? reason === "owner_added" : reason !== "after_deploy" || continueFrom && latest.reason !== "after_deploy")) {
      db.prepare("INSERT OR REPLACE INTO runtime_assignment_followup_reason VALUES(?,?,?,?,?,?,?)").run(scope, goalId, revision, assignmentId, reason, what.trim(), Date.now());
      return;
    }
    return { state: "rejected", reason: "one_assignment_per_fix", earlier: [latest.assignment], next: running
      ? "앞 배정이 아직 회신 전입니다. collect_role로 확인하고, 대화가 닫혔거나 회신 없이 끝났으면 reassign_role의 supersedes로 이어받게 하세요. 사람이 새로 요청한 것이 있을 때만 followUp의 owner_added로 다시 부르세요."
      : "수정 하나는 배정 하나로 끝냅니다. 앞 회신에 release가 있으면 complete_existing_item의 release로 닫고, 남은 준비·확인은 따로 맡기지 않습니다. 앞 결과가 실패했거나(failed) 사람이 새로 요청했거나(owner_added) 배포 뒤 확인(after_deploy: continueFrom 필요, 연달아 두 번은 안 됨)이면 followUp에 reason과 what(300자 이내)을 넣어 다시 부르세요." };
  }
  return { hold };
}
