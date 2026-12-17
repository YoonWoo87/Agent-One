# 검토된 Git 원본으로 Windows 설치 ZIP과 검증할 해시를 생성한다.
#Requires -Version 7
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Commit,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$NodeVersion,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$OrcaVersion,
    [Parameter(Mandatory)][string]$Output
)
$ErrorActionPreference='Stop'
if(!$IsWindows -or ![IO.Path]::IsPathFullyQualified($Output) -or [IO.Path]::GetExtension($Output) -ine '.zip'){
    throw 'Use Windows and an absolute new ZIP output path'
}
$archive=[IO.Path]::GetFullPath($Output)
$parent=Split-Path -Parent $archive
if(!(Test-Path -LiteralPath $parent -PathType Container) -or (Test-Path -LiteralPath $archive)){throw 'ZIP output must be new'}
$repo=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$scratch=[IO.Directory]::CreateTempSubdirectory('agent-one-dist-')
$stagedZip=Join-Path $parent ('.agent-one-'+[guid]::NewGuid().ToString('N')+'.zip')
Push-Location $repo
try {
    if((git rev-parse --verify "$Commit^{commit}") -cne $Commit -or $LASTEXITCODE -ne 0){throw 'A reviewed commit object is required'}
    $contract=git rev-parse --verify 'm02-i01-contract-v1^{commit}'
    if($LASTEXITCODE -ne 0){throw 'The shared I01 contract ref is missing'}
    git merge-base --is-ancestor $contract $Commit
    if($LASTEXITCODE -ne 0){throw 'Release does not descend from the shared contract'}

    $tree=Join-Path $scratch.FullName 'source'
    $dist=Join-Path $scratch.FullName 'Agent-One'
    $frozen=Join-Path $scratch.FullName 'source.tar'
    $null=[IO.Directory]::CreateDirectory($tree)
    $null=[IO.Directory]::CreateDirectory($dist)
    git archive --format=tar --output=$frozen $Commit
    if($LASTEXITCODE -ne 0){throw 'Could not export the approved Git tree'}
    tar.exe -xf $frozen -C $tree
    if($LASTEXITCODE -ne 0){throw 'Could not unpack the approved Git tree'}
    $entrypoint='platform/windows/operate.mjs'
    $packagePattern='^(contracts/[^/]+\.mts|packages/.+\.m?ts|packages/.+\.mjs|platform/windows/(bind-owner-nas\.mts|operate\.mjs|pc-cleanup\.mjs|updater/[A-Za-z-]+\.(?:ps1|vbs))|profiles/(roles\.json|orca-session-policy\.md)|profiles/roles/[a-z_]+/SOUL\.template\.md|skills/catalog/sources\.json|release/autopilot-publish-windows\.ps1)$'
    $files=@(git ls-tree -r --name-only $Commit -- contracts packages platform/windows profiles skills release/autopilot-publish-windows.ps1 |
        Where-Object {$_ -match $packagePattern})
    if($LASTEXITCODE -ne 0 -or $entrypoint -cnotin $files){throw 'Commit does not contain the Windows operational entrypoint'}
    foreach($required in 'packages/runtime/runtime.mjs','packages/runtime/mcp.mjs','packages/runtime/assignments.mjs'){
        if($required -cnotin $files){throw 'The reviewed common operational runtime must be included before packaging'}
    }

    $packager=Join-Path $tree 'platform/windows/package-release.ps1'
    $build=@{Source=$tree;Output=(Join-Path $dist 'package');Entrypoint=$entrypoint;Files=$files;
        CoreCommit=$Commit;ContractRef=$contract;NodeVersion=$NodeVersion;OrcaVersion=$OrcaVersion}
    $package=& $packager @build | ConvertFrom-Json
    if($package.status -ne 'packaged'){throw 'Windows package creation failed'}
    $distributionFiles=@('platform/windows/manage.ps1','platform/windows/release-files.ps1',
        'docs/operations/windows.md','docs/operations/github-review-receipt.md','docs/operations/registered-item-replies.md','docs/compat/providers.md')
    $setupFiles=@('platform/windows/setup.ps1','platform/windows/stage-skills.mjs')
    $setupHelpers=@('platform/windows/setup-orca.ps1','platform/windows/setup-readiness.ps1')
    $setupScript=Join-Path $tree 'platform/windows/setup.ps1'
    if((Test-Path -LiteralPath $setupScript -PathType Leaf) -and [IO.File]::ReadAllText($setupScript).Contains("'start-mcp.ps1'")){
        $distributionFiles+='platform/windows/start-mcp.ps1'
    }
    $setupPresent=@($setupFiles | Where-Object { Test-Path -LiteralPath (Join-Path $tree $_) -PathType Leaf })
    if($setupPresent.Count -notin @(0,$setupFiles.Count)){throw 'The Windows setup files must be bundled together'}
    $helpersPresent=@($setupHelpers | Where-Object { Test-Path -LiteralPath (Join-Path $tree $_) -PathType Leaf })
    if($helpersPresent.Count -notin @(0,$setupHelpers.Count) -or ($helpersPresent.Count -and !$setupPresent.Count)){
        throw 'The Windows setup helpers must be bundled together'
    }
    foreach($file in $distributionFiles+$setupPresent+$helpersPresent){
        $target=Join-Path $dist $file
        $null=[IO.Directory]::CreateDirectory((Split-Path -Parent $target))
        [IO.File]::Copy((Join-Path $tree $file),$target,$false)
    }
    [IO.File]::WriteAllText((Join-Path $dist 'manifest.sha256'),$package.manifestSha256+"`n")
    [IO.Compression.ZipFile]::CreateFromDirectory($dist,$stagedZip,[IO.Compression.CompressionLevel]::Optimal,$true)
    $digest=(Get-FileHash -LiteralPath $stagedZip).Hash.ToLowerInvariant()
    [IO.File]::Move($stagedZip,$archive,$false)
    [pscustomobject]@{commit=$Commit;archive=$archive;sha256=$digest;manifestSha256=$package.manifestSha256;files=$package.files}|ConvertTo-Json -Compress
} finally {
    Pop-Location
    if(Test-Path -LiteralPath $stagedZip){[IO.File]::Delete($stagedZip)}
    $resolved=(Resolve-Path -LiteralPath $scratch.FullName).Path
    if($resolved -ne $scratch.FullName -or (Split-Path -Parent $resolved) -ne ([IO.Path]::GetTempPath().TrimEnd('\'))){throw 'Refusing to remove files outside the release build directory'}
    $scratch.Delete($true)
}
