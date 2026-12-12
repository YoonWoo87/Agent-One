// 라이브러리 조회를 소유자·프로젝트에 묶고 결과 제공 직전에 권한을 확인한다.
import type { OwnerId } from "../../contracts/draft.mts";
import type { SourceLocator, ViewerCaller } from "../viewer/original-viewer.mts";

export type IndexedArchive = {
  ownerId: OwnerId; projectId: string; libraryId: string;
  source: SourceLocator; aliases: readonly string[]; title: string;
  excerpt: string; capturedAt: string | null; representation: "original" | "extract";
};
type Query = { libraryId: string; text: string };
type QueryPorts = {
  allowsLibrary(caller: ViewerCaller, libraryId: string): Promise<boolean>;
  list(caller: ViewerCaller, libraryId: string): Promise<readonly IndexedArchive[]>;
  allowsRecord(caller: ViewerCaller, entry: IndexedArchive): Promise<boolean>;
};

// 한국어 질의어 끝의 흔한 조사. 긴 것부터 떼어 "예산을"이 "예산"과 맞게 한다.
const particles = ["에서는", "으로는", "에서", "으로", "에게", "까지", "부터", "은", "는", "이", "가", "을", "를", "에", "의", "로", "와", "과", "도", "만"];

function variants(term: string) {
  const particle = particles.find((suffix) => term.length - suffix.length >= 2 && term.endsWith(suffix));
  return particle ? [term, term.slice(0, -particle.length)] : [term];
}

// 질의를 띄어쓰기로 나눠 모든 낱말이 어느 필드에든 있으면 맞는다. 문구 전체가 그대로 있는 결과를 앞에 둔다.
function rank(fields: readonly string[], text: string) {
  const haystack = fields.map((field) => field.normalize("NFC").toLowerCase()).join("\n");
  if (haystack.includes(text)) return 2;
  const terms = [...new Set(text.split(/\s+/))].slice(0, 16);
  return terms.every((term) => variants(term).some((variant) => haystack.includes(variant))) ? 1 : 0;
}

export async function queryArchives(ports: QueryPorts, caller: ViewerCaller, query: Query) {
  const scope = { ...caller };
  const { libraryId } = query;
  const text = query.text.normalize("NFC").trim().toLowerCase();
  if (!libraryId || !text || !await ports.allowsLibrary(scope, libraryId)) {
    return { complete: false, results: [] as IndexedArchive[] };
  }
  const exact: IndexedArchive[] = [];
  const partial: IndexedArchive[] = [];
  for (const entry of await ports.list(scope, libraryId)) {
    if (entry.ownerId !== scope.ownerId || entry.projectId !== scope.projectId || entry.libraryId !== libraryId) continue;
    const score = rank([entry.source.sourceId, entry.title, entry.excerpt, ...entry.aliases], text);
    if (!score) continue;
    const record = structuredClone(entry);
    if (await ports.allowsRecord(scope, record)) (score === 2 ? exact : partial).push(record);
  }
  return await ports.allowsLibrary(scope, libraryId)
    ? { complete: true, results: [...exact, ...partial] } : { complete: false, results: [] };
}
