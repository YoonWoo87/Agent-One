// 기존 Mac NAS 바인딩과 실행 환경을 공통 운영 원장에 전달한다.
import { createFilesystemArchivePort } from "../../packages/library/filesystem-archive.mts";
import { openRuntime as openCommonRuntime } from "../../packages/runtime/runtime.mjs";
import { bindMacOwnerNas } from "./bind-owner-nas.mts";

export function openRuntime(config, directory, dependencies = {}) {
  const { ownerId, libraryId } = config;
  const binding = dependencies.archive ? undefined : bindMacOwnerNas({ ownerId, libraryId }, config.nas, createFilesystemArchivePort);
  const archive = dependencies.archive ?? (binding?.kind === "ok" ? binding.value : undefined);
  return openCommonRuntime(config, directory, { ...dependencies, archive, environment: "macos-native" });
}