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

export async function queryArchives(ports: QueryPorts, caller: ViewerCaller, query: Query) {
  const scope = { ...caller };
  const { libraryId } = query;
  const text = query.text.normalize("NFC").trim().toLowerCase();
  if (!libraryId || !text || !await ports.allowsLibrary(scope, libraryId)) {
    return { complete: false, results: [] as IndexedArchive[] };
  }
  const results: IndexedArchive[] = [];
  for (const entry of await ports.list(scope, libraryId)) {
    if (entry.ownerId !== scope.ownerId || entry.projectId !== scope.projectId || entry.libraryId !== libraryId) continue;
    if (![entry.source.sourceId, entry.title, entry.excerpt, ...entry.aliases]
      .some((field) => field.normalize("NFC").toLowerCase().includes(text))) continue;
    const record = structuredClone(entry);
    if (await ports.allowsRecord(scope, record)) results.push(record);
  }
  return await ports.allowsLibrary(scope, libraryId)
    ? { complete: true, results } : { complete: false, results: [] };
}
