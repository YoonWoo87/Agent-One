# 정확한 Windows 후보에서 공통 계약·로컬 기능·설치 복구의 시험 근거를 기록한다.
#Requires -Version 7
param(
    [Parameter(Mandatory)][string]$NodePath,
    [Parameter(Mandatory)][string]$OrcaPath,
    [Parameter(Mandatory)][string]$TscPath,
    [Parameter(Mandatory)][string]$NodeTypeRoots,
    [Parameter(Mandatory)][string]$ReceiptPath
)
$ErrorActionPreference='Stop'
if(-not $IsWindows){throw 'Native Windows candidate verification is required'}
$NodePath=(Resolve-Path -LiteralPath $NodePath).Path
$OrcaPath=(Resolve-Path -LiteralPath $OrcaPath).Path
$TscPath=(Resolve-Path -LiteralPath $TscPath).Path
$NodeTypeRoots=(Resolve-Path -LiteralPath $NodeTypeRoots).Path
$ReceiptPath=[IO.Path]::GetFullPath($ReceiptPath)
$repo=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
Push-Location $repo
try {
    if(git status --porcelain=v1){throw 'Verify a committed Windows candidate'}
    $commit=git rev-parse HEAD
    if($LASTEXITCODE -ne 0){throw 'Windows candidate is missing'}
    $contract=git rev-parse 'm02-i01-contract-v1^{commit}'
    if($LASTEXITCODE -ne 0){throw 'I01 contract tag is missing'}
    git merge-base --is-ancestor $contract $commit
    if($LASTEXITCODE -ne 0){throw 'Windows candidate lacks the I01 contract baseline'}
    $runtime=((& $NodePath -p 'JSON.stringify({node:process.version,arch:process.arch,platform:process.platform})')-join '')|ConvertFrom-Json
    if($LASTEXITCODE -ne 0 -or $runtime.platform -ne 'win32' -or $runtime.node -ne 'v26.13.0'){
        throw 'Expected native Windows Node 26.13.0'
    }
    $orca=((& $OrcaPath --version)-join '').Trim()
    if($LASTEXITCODE -ne 0 -or -not $orca){throw 'Could not read the real Orca CLI version'}
    $inputs=@('contracts/fixtures/*.test.mts','tests/library/*.test.mts','tests/profile-binding/*.test.mts',
        'tests/viewer/*.test.mts','tests/platform/windows/*.test.mts','platform/windows/storage-smoke.test.mjs')
    $tap=& $NodePath --test --test-reporter=tap @inputs
    if($LASTEXITCODE -ne 0){$tap;throw 'Windows candidate Node tests failed'}
    $counts=@($tap|Where-Object {$_ -match '^# tests \d+$'})
    if($counts.Count -ne 1){throw 'Windows candidate test count unavailable'}
    $testCount=[int]($counts[0] -replace '^# tests ','')
    $ts=@(Get-ChildItem contracts,packages,tests,platform/windows -Recurse -File -Filter '*.mts'|Select-Object -ExpandProperty FullName)
    & $NodePath $TscPath --strict --noEmit --target esnext --module nodenext --allowImportingTsExtensions --typeRoots $NodeTypeRoots --types node @ts
    if($LASTEXITCODE -ne 0){throw 'Windows candidate strict types failed'}
    & (Join-Path $PSScriptRoot 'filesystem-smoke.ps1')
    $setup=& pwsh -NoProfile -File tests/platform/windows/install-smoke.ps1 -NodePath $NodePath -OrcaPath $OrcaPath
    if($LASTEXITCODE -ne 0){throw 'Windows candidate install and rollback test failed'}
    $verified=($setup-join '')|ConvertFrom-Json
    if(-not ($verified.verifiedStart -and $verified.corruptionRejected -and $verified.rollback -and
        $verified.startupManualRun -and $verified.testTaskReclaimed)){throw 'Test startup or rollback evidence is incomplete'}
    $operationTest=& pwsh -NoProfile -File tests/platform/windows/operate-smoke.ps1 -NodePath $NodePath -OrcaPath $OrcaPath
    if($LASTEXITCODE -ne 0){throw 'Windows operational launcher test failed'}
    $operation=($operationTest-join '')|ConvertFrom-Json
    if(-not ($operation.activeReleaseVerified -and $operation.standardInputPreserved -and
        $operation.publicConfigRejected -and $operation.viewerPortResolverRequired)){throw 'Operational launcher evidence is incomplete'}
    if((git rev-parse HEAD) -ne $commit -or (git status --porcelain=v1)){throw 'Windows input changed during verification'}

    $proof=[ordered]@{
        candidateCommit=$commit;contractCommit=$contract;verification='local-candidate'
        platform=$runtime.platform;arch=$runtime.arch;nodeVersion=$runtime.node;orcaVersion=$orca
        nodeTests=$testCount;strictTypes=$true;filesystem=$true;installation=$verified;operationalLauncher=$operation
    }
    $bytes=[Text.Encoding]::UTF8.GetBytes(($proof|ConvertTo-Json -Depth 8))
    $safe=[IO.File]::Open($ReceiptPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try {$safe.Write($bytes);$safe.Flush($true)} finally {$safe.Dispose()}
    $proof|ConvertTo-Json -Depth 8 -Compress
} finally {Pop-Location}
