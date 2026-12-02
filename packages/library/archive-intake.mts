// 보관 대상 메타데이터의 접근 권한을 확인한 뒤 필요한 원본만 읽는다.
import type { Candidate, ManagedEvent } from "../../contracts/draft.mts";
import type { ArchivePort, ArchiveRequest, ArchiveResult } from "../../contracts/archive-v1.mts";
import type { CallerContext } from "../../contracts/integration-draft.mts";
type Mode = "AUTO_KEEP" | "LINK_EXISTING" | "SKIP_WITH_REASON" | "HOLD" | "ASK_SECRETARY";
type Metadata = {
  candidate: Candidate; sourceId: string; sourceKind: string; required: boolean; projectId: string;
};
type PolicyDecision = { action: Mode; policyVersion: string; reason: string };
type Result = PolicyDecision & { archive?: ArchiveResult };
const same = (a: Candidate, b: Candidate) => a.ownerId === b.ownerId && a.goalId === b.goalId
  && a.revision === b.revision && a.candidateSha256 === b.candidateSha256;

type IntakePorts = {
  authorizeMetadata(caller: CallerContext, metadata: Metadata): Promise<"allow" | "deny" | "unknown">;
  assess(metadata: Metadata): Promise<PolicyDecision>;
  readApprovedOriginals(): Promise<ReadonlyMap<string, Uint8Array>>;
  archive: ArchivePort;
};

export async function ingestArchiveEvent(
  ports: IntakePorts, context: CallerContext, event: ManagedEvent, source: Metadata, archiveRequest: ArchiveRequest,
): Promise<Result> {
  const caller = { ...context };
  const metadata = structuredClone(source);
  const request = structuredClone(archiveRequest);
  const gate = (action: Mode, reason: string): Result => ({ action, reason, policyVersion: "agent-one.intake.v1" });
  if (event.kind !== "archive.requested" || caller.ownerId !== metadata.candidate.ownerId
    || caller.projectId !== metadata.projectId || !same(metadata.candidate, event) || !same(metadata.candidate, request.manifest)) {
    return gate("SKIP_WITH_REASON", "Archive event and caller scope differ");
  }
  const authority = await ports.authorizeMetadata(caller, metadata);
  if (authority === "deny") return gate("SKIP_WITH_REASON", "Archive source is outside the approved scope");
  if (authority !== "allow") return gate("HOLD", "Archive source approval is unresolved");
  const policy = await ports.assess(metadata);
  if (policy.action === "HOLD" || policy.action === "ASK_SECRETARY") return policy;
  const prior = await ports.archive.lookup(request);
  if (prior.state === "verified") return { ...policy, action: "LINK_EXISTING", archive: prior };
  if (prior.state === "conflict" || prior.state === "denied") {
    return { ...policy, action: "HOLD", archive: prior };
  }
  if (!metadata.required && policy.action !== "AUTO_KEEP") return policy.action === "LINK_EXISTING"
    ? { ...policy, action: "HOLD" } : policy;
  if (await ports.authorizeMetadata(caller, metadata) !== "allow") return gate("HOLD", "Archive source approval changed");
  const bytes = await ports.readApprovedOriginals();
  if (await ports.authorizeMetadata(caller, metadata) !== "allow") return gate("HOLD", "Archive source approval changed");
  const archive = await ports.archive.capture(request, bytes);
  return { ...policy, action: archive.state === "verified" ? "AUTO_KEEP" : "HOLD", archive };
}
