// 배정이 목표의 완료 기준에 필요한지와 같은 기준의 반복 수정을 재판단했는지 확인한다.
import type {DatabaseSync} from "node:sqlite";
import {requiredTestResults} from "./assessment.mts";

type Assignment={goalId:string;revision:number;assignmentId:string;role:string;criteria?:string[];reassessment?:string;
  tier?:string;tierReason?:string;tierBasis?:string;supersedes?:string;defect?:{testId:string}};
type Purpose={criteria:string[];reassessment?:string;scopeRule:string;tier:string;tierReason?:string;tierBasis?:string};
type Scope={db:DatabaseSync;scope:string;producer:{ownerId:string;projectId:string}};

const exempt=new Set(["ot","wiki"]);
const repeatLimit=2;
const normalize=(value:string)=>value.trim().replace(/\s+/gu," ");
const purposeText="Do not add tests, environments, tools or prerequisites that this goal does not ask for. If one seems necessary, reply blocked and cite the rule or owner statement that requires it.";

export function openAssignmentPurpose({db,scope,producer}:Scope) {
  const prior=db.prepare("SELECT body FROM runtime_assignment WHERE scope=? AND goal=? AND revision=? AND assignment=?");
  const earlier=db.prepare("SELECT role,body,reply FROM runtime_assignment WHERE scope=? AND goal=? AND assignment=? ORDER BY revision DESC");
  const repairs=db.prepare(`SELECT revision,body FROM runtime_assignment WHERE scope=? AND goal=? AND sending=1
    AND (supersedes IS NOT NULL OR defect IS NOT NULL OR assignment LIKE 'item-repair-%')`);
  const candidates=db.prepare("SELECT sequence,revision,hash FROM core_candidate WHERE owner=? AND project=? AND goal=? ORDER BY sequence");
  const evidenceFor=db.prepare("SELECT value FROM core_evidence WHERE candidate=? ORDER BY rowid");

  // Repairs that came before the criterion last passed belong to a solved problem.
  function repairsSincePass(a:Assignment,criterion:string) {
    const rows=candidates.all(producer.ownerId,producer.projectId,a.goalId);
    const lastPass=rows.findLast(({sequence})=>requiredTestResults([criterion],
      evidenceFor.all(sequence).map(({value})=>JSON.parse(String(value))))[0]?.status==="PASS");
    return repairs.all(scope,a.goalId).map(row=>({revision:row.revision,...JSON.parse(String(row.body)) as Partial<Purpose> & {anchor?:string}}))
      .filter(repair=>repair.criteria?.includes(criterion) && (!lastPass ||
        Number(rows.find(row=>row.revision===repair.revision && row.hash===repair.anchor)?.sequence ?? 0)>Number(lastPass.sequence)));
  }

  // The 수석연구원 (critical, the most expensive model) is only for a question a 책임연구원 of this goal already tried and reported back on.
  // The caller names that earlier deep assignment in tierBasis, and the code finds it. The owner's own request is not a record the code can read,
  // so a request for the deepest judgment starts as a deep assignment.
  function checkTierBasis(a:Assignment) {
    const {tierBasis}=a;
    if (typeof tierBasis!=="string" || !tierBasis.trim() || tierBasis.length>200 || !tierBasis.isWellFormed())
      throw Error("A critical assignment needs tierBasis: the assignmentId of the earlier deep assignment in this goal whose 책임연구원 could not settle the question. "+
        "If the owner asked for the deepest judgment, assign it as deep first.");
    if (tierBasis===a.assignmentId) throw Error("tierBasis must name an earlier assignment, not this one");
    const row=earlier.all(scope,a.goalId,tierBasis)[0];
    if (!row) throw Error(`tierBasis: this goal has no assignment named ${tierBasis}`);
    if (row.role!==a.role || JSON.parse(String(row.body)).tier!=="deep")
      throw Error(`tierBasis ${tierBasis} is not a deep assignment of the ${a.role} role. Name the deep assignment whose 책임연구원 could not settle the question.`);
    if (!row.reply) throw Error(`tierBasis ${tierBasis} has not reported back yet. Collect its reply first; the 수석연구원 is only for what it could not settle.`);
  }

  // Returns what the assignment body records, or throws the reason the work must not start.
  function purposeOf(a:Assignment,goal:string,isRepair:boolean):Purpose|Record<string,never> {
    if (exempt.has(a.role)) return {};
    const {requiredTestIds}=JSON.parse(goal) as {requiredTestIds:string[]};
    const inherited:string[]|undefined=a.supersedes ? JSON.parse(String(prior.get(scope,a.goalId,a.revision,a.supersedes)?.body ?? "{}")).criteria : undefined;
    const criteria:string[]|undefined=a.criteria ?? (a.defect ? [a.defect.testId] : inherited);
    if (!Array.isArray(criteria) || !criteria.length || new Set(criteria).size!==criteria.length ||
        !criteria.every(id=>requiredTestIds.includes(id) || id===a.defect?.testId || inherited?.includes(id)))
      throw Error("State in criteria which of this goal's requiredTestIds the work serves: "+requiredTestIds.join(", ")+
        ". Work that serves none of them belongs in a separate Item. A new requirement needs an owner-approved goal revision.");
    const {reassessment,tier="standard",tierReason}=a;
    if (!["light","standard","deep","critical"].includes(tier) || tierReason!==undefined && (typeof tierReason!=="string" ||
        !tierReason.isWellFormed() || !tierReason.trim() || tierReason.length>300)) throw Error("Invalid assignment tier");
    if (tier==="deep" && !tierReason) throw Error("State in tierReason the one question that needs deep reasoning and what the standard attempt found");
    if (tier==="critical" && !tierReason) throw Error("State in tierReason the one judgment for the 수석연구원 and what the 책임연구원 could not settle");
    if (tier==="critical") checkTierBasis(a);
    if (reassessment!==undefined && (typeof reassessment!=="string" || !reassessment.isWellFormed() ||
        !reassessment.trim() || reassessment.length>1000)) throw Error("Invalid reassessment");
    if (isRepair) {
      for (const criterion of criteria) {
        const earlier=repairsSincePass(a,criterion);
        if (earlier.length<repeatLimit || reassessment && !earlier.some(repair=>repair.reassessment && normalize(repair.reassessment)===normalize(reassessment))) continue;
        throw Error(`${earlier.length} repairs already targeted ${criterion} without a pass. Before another one, decide whether the failing step is required at all. `+
          "Drop it if no rule or owner statement requires it. Otherwise state in reassessment its source, why the earlier repairs failed and what is different now.");
      }
    }
    return {criteria,reassessment,scopeRule:purposeText,tier,tierReason,...(tier==="critical" && {tierBasis:a.tierBasis})};
  }
  return purposeOf;
}
