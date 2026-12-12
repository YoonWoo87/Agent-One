// 인증된 사용자가 허용된 고정판 원문만 HTTPS 요청에서 읽도록 연결한다.
import { isSha256, type OwnerId, type PrincipalId, type Sha256 } from "../../contracts/draft.mts";
import { isOwnerArchiveKind, type ArchiveReceipt, type ArchiveRequest } from "../../contracts/archive-v1.mts";
import type { FilesystemArchivePort } from "../library/filesystem-archive.mts";

export type ViewerCaller = { ownerId: OwnerId; principalId: PrincipalId; projectId: string };
export type SourceLocator = { sourceId: string; revision: number; manifestSha256: Sha256; file: string };
type Edition = {
  sourceId: string; projectId: string; request: ArchiveRequest; receipt: ArchiveReceipt;
};

export function sourceUrl(origin: string, locator: SourceLocator): string {
  const url = new URL("/original", origin);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Use the private HTTPS viewer origin");
  url.search = new URLSearchParams({
    source: locator.sourceId, revision: String(locator.revision),
    manifest: locator.manifestSha256, file: locator.file,
  }).toString();
  return url.href;
}

type ViewerPorts = {
  authenticate(request: Request): Promise<ViewerCaller | null>;
  resolve(caller: ViewerCaller, locator: SourceLocator): Promise<Edition | null>;
  allowsRead(caller: ViewerCaller, edition: Edition): Promise<boolean>;
  sourceArchive(caller: ViewerCaller): FilesystemArchivePort;
};

const headers = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function createOriginalViewer(ports: ViewerPorts) {
  const error = (status: number) => new Response(null, { status, headers });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.pathname !== "/original") return error(404);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response(null, { status: 405, headers: { ...headers, Allow: "GET, HEAD" } });
    }
    const keys = ["source", "revision", "manifest", "file"];
    if ([...url.searchParams].length !== keys.length || keys.some((key) => url.searchParams.getAll(key).length !== 1)) {
      return error(404);
    }
    const [sourceId, number, manifestSha256, file] = keys.map((key) => url.searchParams.get(key)!);
    const revision = Number(number);
    if (!sourceId || !file || !/^[1-9]\d*$/u.test(number) || !Number.isSafeInteger(revision) || !isSha256(manifestSha256)) {
      return error(404);
    }
    try {
      const caller = await ports.authenticate(request);
      if (!caller) return error(401);
      const edition = await ports.resolve(caller, { sourceId, revision, manifestSha256, file });
      if (!edition || edition.sourceId !== sourceId || edition.projectId !== caller.projectId
        || edition.request.manifest.ownerId !== caller.ownerId || edition.request.manifest.revision !== revision
        || edition.request.manifest.manifestSha256 !== manifestSha256
        || !await ports.allowsRead(caller, edition)) return error(404);
      const archive = ports.sourceArchive(caller);
      if (!isOwnerArchiveKind(archive.sink.kind) || archive.sink.ownerId !== caller.ownerId) return error(404);
      const verified = await archive.readOriginal(edition.request, edition.receipt, file);
      if (!verified || !await ports.allowsRead(caller, edition)) return error(404);
      const filename = file.split("/").at(-1)!;
      const utf8 = /\.txt$/iu.test(filename);
      const disposition = encodeURIComponent(filename).replace(/['()*]/gu,
        (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase());
      return new Response(request.method === "HEAD" ? null : new Uint8Array(verified), {
        headers: {
          ...headers,
          "Content-Type": utf8 ? "text/plain; charset=utf-8" : "application/octet-stream",
          "Content-Length": String(verified.byteLength),
          "Content-Disposition": (utf8 ? "inline" : "attachment") + "; filename*=UTF-8''" + disposition,
        },
      });
    } catch {
      return error(503);
    }
  };
}
