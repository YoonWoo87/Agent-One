// 한 Item에 구현 배정이 이미 있으면 까닭(followUp)이 있을 때만 하나 더 내보낸다.
const implementers = ["software_pm", "ui_ux_pm"];
const reasons = ["failed", "owner_added", "after_deploy"];
const parsed = (reply) => { try { return JSON.parse(reply); } catch { return undefined; } };

export function openOneAssignment({ db, scope, itemOfGoal, itemGoals }) {
  db.exec(`CREATE TABLE IF NOT EXISTS runtime_assignment_followup_reason(scope TEXT NOT NULL, goal TEXT NOT NULL, revision INTEGER NOT NULL,
    assignment TEXT NOT NULL, reason TEXT NOT NULL, what TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(scope,goal,revision,assignment)) STRICT`);

  function hold({ goalId, revision, assignmentId, role, continueFrom }, followUp) {
    if (!implementers.includes(role)) return;
    const uid = itemOfGoal(scope, goalId);
    if (!uid) return;
    const goals = itemGoals(uid);
    const rows = goals.flatMap(({ goal, revision }) => db.prepare(`SELECT a.goal,a.revision,a.assignment,a.role,a.sending,a.reply,
      EXISTS(SELECT 1 FROM runtime_assignment n WHERE n.scope=a.scope AND n.goal=a.goal AND n.revision=a.revision AND n.supersedes=a.assignment) AS replaced
      FROM runtime_assignment a WHERE a.scope=? AND a.goal=? AND a.revision=?`).all(scope, goal, revision));
    // 같은 배정 ID를 다시 부르는 것은 회수나 재시도다.
    if (rows.some((row) => row.goal === goalId && row.revision === revision && row.assignment === assignmentId)) return;
    const earlier = rows.filter((row) => row.role === "software_pm" && !row.replaced &&
      (row.reply === null ? row.sending === 1 : ["ready", "completed"].includes(parsed(row.reply)?.disposition)));
    if (!earlier.length) return;
    const { reason, what } = followUp ?? {};
    const checkedAfterDeploy = () => goals.some(({ goal, revision }) => db.prepare(`SELECT 1 FROM runtime_assignment_followup_reason f
      JOIN runtime_assignment a USING(scope,goal,revision,assignment) WHERE f.scope=? AND f.goal=? AND f.revision=? AND f.reason='after_deploy'`).get(scope, goal, revision));
    if (reasons.includes(reason) && typeof what === "string" && what.trim() !== "" && what.length <= 300 &&
      (reason !== "after_deploy" || continueFrom && !checkedAfterDeploy())) {
      db.prepare("INSERT OR REPLACE INTO runtime_assignment_followup_reason VALUES(?,?,?,?,?,?,?)").run(scope, goalId, revision, assignmentId, reason, what.trim(), Date.now());
      return;
    }
    return { state: "rejected", reason: "one_assignment_per_fix", earlier: earlier.map((row) => row.assignment),
      next: "수정 하나는 배정 하나로 끝냅니다. 앞 회신에 release가 있으면 complete_existing_item의 release로 닫고, 남은 준비·확인은 따로 맡기지 않습니다. 앞 결과가 실패했거나(failed) 사람이 새로 요청했거나(owner_added) 배포 뒤 확인(after_deploy: continueFrom 필요, Item당 한 번)이면 followUp에 reason과 what(300자 이내)을 넣어 다시 부르세요." };
  }
  return { hold };
}
