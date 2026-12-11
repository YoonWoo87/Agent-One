// 배정이 목표의 완료 기준에 필요한지와 같은 기준의 반복 수정을 재판단했는지 확인한다.
import {requiredTestResults} from "../core/assessment.mts";

const exempt=new Set(["ot","wiki"]);
const repeatLimit=2;
const normalize=value=>value.trim().replace(/\s+/gu," ");
const purposeText="Do not add tests, environments, tools or prerequisites that this goal does not ask for. If one seems necessary, reply blocked and cite the rule or owner statement that requires it.";

export function openAssignmentPurpose({db,scope,producer}) {
  const prior=db.prepare("SELECT body FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?");
  const repairs=db.prepare(`SELECT body FROM runtime_assignment WHERE scope=? AND goal=? AND sending=1
    AND (supersedes IS NOT NULL OR defect IS NOT NULL OR assignment LIKE 'item-repair-%')`);
  const latestCandidate=db.prepare("SELECT sequence FROM core_candidate WHERE owner=? AND project=? AND goal=? AND revision=? ORDER BY sequence DESC LIMIT 1");
  const evidenceFor=db.prepare("SELECT value FROM core_evidence WHERE candidate=? ORDER BY rowid");

  function passed(a,required) {
    const candidate=latestCandidate.get(producer.ownerId,producer.projectId,a.goalId,a.revision);
    if (!candidate) return new Set();
    const evidence=evidenceFor.all(candidate.sequence).map(({value})=>JSON.parse(value));
    return new Set(requiredTestResults(required,evidence).filter(({status})=>status==="PASS").map(({testId})=>testId));
  }

  // Returns what the assignment body records, or throws the reason the work must not start.
  function purposeOf(a,goal,isRepair) {
    if (exempt.has(a.role)) return {};
    const {requiredTestIds}=JSON.parse(goal);
    const inherited=a.supersedes && JSON.parse(prior.get(scope,a.goalId,a.revision,a.supersedes)?.body ?? "{}").criteria;
    const criteria=a.criteria ?? (a.defect ? [a.defect.testId] : inherited);
    if (!Array.isArray(criteria) || !criteria.length || new Set(criteria).size!==criteria.length ||
        !criteria.every(id=>requiredTestIds.includes(id) || a.criteria===undefined && id===a.defect?.testId))
      throw Error("State in criteria which of this goal's requiredTestIds the work serves: "+requiredTestIds.join(", ")+
        ". Work that serves none of them belongs in a separate Item. A new requirement needs an owner-approved goal revision.");
    const {reassessment}=a;
    if (reassessment!==undefined && (typeof reassessment!=="string" || !reassessment.isWellFormed() ||
        !reassessment.trim() || reassessment.length>1000)) throw Error("Invalid reassessment");
    if (isRepair) {
      const done=passed(a,requiredTestIds), open=criteria.filter(id=>!done.has(id));
      const earlier=repairs.all(scope,a.goalId).map(({body})=>JSON.parse(body))
        .filter(body=>body.criteria?.some(id=>open.includes(id)));
      if (earlier.length>=repeatLimit && (!reassessment ||
          earlier.some(body=>body.reassessment && normalize(body.reassessment)===normalize(reassessment))))
        throw Error(`${earlier.length} repairs already targeted ${open.join(", ")} without a pass. Before another one, decide whether the failing step is required at all. `+
          "Drop it if no rule or owner statement requires it. Otherwise state in reassessment its source, why the earlier repairs failed and what is different now.");
    }
    return {criteria,reassessment,scopeRule:purposeText};
  }
  return purposeOf;
}
