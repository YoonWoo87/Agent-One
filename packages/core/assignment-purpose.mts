// 배정이 목표의 완료 기준에 필요한지와 같은 기준의 반복 수정을 재판단했는지 확인한다.
import type {DatabaseSync} from "node:sqlite";
import {requiredTestResults} from "./assessment.mts";

type Assignment={goalId:string;revision:number;assignmentId:string;role:string;criteria?:string[];reassessment?:string;
  supersedes?:string;defect?:{testId:string}};
type Purpose={criteria:string[];reassessment?:string;scopeRule:string};
type Scope={db:DatabaseSync;scope:string;producer:{ownerId:string;projectId:string}};

const exempt=new Set(["ot","wiki"]);
const repeatLimit=2;
const normalize=(value:string)=>value.trim().replace(/\s+/gu," ");
const purposeText="Do not add tests, environments, tools or prerequisites that this goal does not ask for. If one seems necessary, reply blocked and cite the rule or owner statement that requires it.";

export function openAssignmentPurpose({db,scope,producer}:Scope) {
  const prior=db.prepare("SELECT body FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?");
  const repairs=db.prepare(`SELECT body FROM runtime_assignment WHERE scope=? AND goal=? AND sending=1
    AND (supersedes IS NOT NULL OR defect IS NOT NULL OR assignment LIKE 'item-repair-%')`);
  const latestCandidate=db.prepare("SELECT sequence FROM core_candidate WHERE owner=? AND project=? AND goal=? AND revision=? ORDER BY sequence DESC LIMIT 1");
  const evidenceFor=db.prepare("SELECT value FROM core_evidence WHERE candidate=? ORDER BY rowid");

  function passed(a:Assignment,required:string[]) {
    const candidate=latestCandidate.get(producer.ownerId,producer.projectId,a.goalId,a.revision);
    if (!candidate) return new Set<string>();
    const evidence=evidenceFor.all(candidate.sequence).map(({value})=>JSON.parse(String(value)));
    return new Set(requiredTestResults(required,evidence).filter(({status})=>status==="PASS").map(({testId})=>testId));
  }

  // Returns what the assignment body records, or throws the reason the work must not start.
  function purposeOf(a:Assignment,goal:string,isRepair:boolean):Purpose|Record<string,never> {
    if (exempt.has(a.role)) return {};
    const {requiredTestIds}=JSON.parse(goal) as {requiredTestIds:string[]};
    const inherited=a.supersedes ? JSON.parse(String(prior.get(scope,a.goalId,a.revision,a.supersedes)?.body ?? "{}")).criteria : undefined;
    const criteria:string[]|undefined=a.criteria ?? (a.defect ? [a.defect.testId] : inherited);
    if (!Array.isArray(criteria) || !criteria.length || new Set(criteria).size!==criteria.length ||
        !criteria.every(id=>requiredTestIds.includes(id) || a.criteria===undefined && id===a.defect?.testId))
      throw Error("State in criteria which of this goal's requiredTestIds the work serves: "+requiredTestIds.join(", ")+
        ". Work that serves none of them belongs in a separate Item. A new requirement needs an owner-approved goal revision.");
    const {reassessment}=a;
    if (reassessment!==undefined && (typeof reassessment!=="string" || !reassessment.isWellFormed() ||
        !reassessment.trim() || reassessment.length>1000)) throw Error("Invalid reassessment");
    if (isRepair) {
      const done=passed(a,requiredTestIds), open=criteria.filter(id=>!done.has(id));
      const earlier=repairs.all(scope,a.goalId).map(({body})=>JSON.parse(String(body)) as Partial<Purpose>)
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
