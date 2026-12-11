# 선택 설치용 Windows 대시보드 ZIP을 검토된 Git 커밋에서 생성한다.
#Requires -Version 7
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Commit,
    [Parameter(Mandatory)][string]$Output
)
$ErrorActionPreference='Stop'
$repo=Join-Path $PSScriptRoot '..'
if (!(Test-Path -LiteralPath (Split-Path -Parent $Output) -PathType Container) -or
    ![IO.Path]::IsPathFullyQualified($Output) -or [IO.Path]::GetExtension($Output) -ine '.zip' -or
    (Test-Path -LiteralPath $Output)) {
    throw 'Use a new absolute ZIP path'
}
$files=@(
    'contracts/archive-v1.mts','contracts/draft.mts','docs/optional/dashboard.md',
    'packages/library/filesystem-archive.mts','packages/orca-adapter/cli.mts','packages/runtime/project-session.mjs',
    'packages/viewer/original-viewer.mts',
    'packages/viewer/workspace','platform/macos/bind-owner-nas.mts','platform/macos/work-chat-metadata.mjs',
    'platform/macos/work-intake.mjs','platform/macos/work-reader.mts','platform/macos/work-space.mjs',
    'platform/macos/work-viewer.mjs','platform/windows/bind-owner-nas.mts','platform/windows/dashboard-context.mjs','platform/windows/serve-gate.mjs'
)
$versionFiles=@('platform/macos/work-core-version.mjs','platform/macos/work-versions.mjs','packages/runtime/viewer-proof.mjs',
    'platform/windows/Start-Dashboard.ps1','platform/windows/dashboard-supervisor.mjs','platform/windows/Run-DashboardTask.vbs')
$files+=@(git -C $repo ls-tree -r --name-only $Commit -- @versionFiles)
if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the exact dashboard commit' }
git -C $repo archive --format=zip "--output=$Output" $Commit -- @files
if ($LASTEXITCODE -ne 0) { throw 'Could not archive the exact dashboard commit' }
$hash=(Get-FileHash -LiteralPath $Output -Algorithm SHA256).Hash.ToLowerInvariant()
[pscustomobject]@{commit=$Commit;archive=$Output;sha256=$hash} | ConvertTo-Json -Compress
