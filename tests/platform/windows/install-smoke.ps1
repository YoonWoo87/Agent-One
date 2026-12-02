# 합성 Windows 패키지로 설치·진단·실행·롤백과 시험 시작 항목 회수를 검증한다.
#Requires -Version 7
param([Parameter(Mandatory)][string]$NodePath,[Parameter(Mandatory)][string]$OrcaPath)
$ErrorActionPreference='Stop'
$manager=(Resolve-Path 'platform/windows/manage.ps1').Path
$packager=(Resolve-Path 'platform/windows/package-release.ps1').Path
$scratch=[IO.Directory]::CreateTempSubdirectory('agent-one-w04-')
$root=Join-Path $scratch.FullName 'Agent-One'
$marker=Join-Path $scratch.FullName 'started.txt'
$registered=$false
function New-Package([string]$Revision){
    $directory=Join-Path $scratch.FullName ('fixture-'+$Revision)
    [void][IO.Directory]::CreateDirectory($directory)
    $entry=Join-Path $directory 'start.mjs'
    $body='import { writeFileSync } from "node:fs"; writeFileSync('+(ConvertTo-Json -Compress $marker)+','+(ConvertTo-Json -Compress $Revision)+');'
    [IO.File]::WriteAllText($entry,$body)
    [IO.File]::WriteAllText((Join-Path $directory 'unselected.txt'),'must stay out of the package')
    $package=Join-Path $scratch.FullName ('package-'+$Revision)
    $handoff=@{Source=$directory;Output=$package;Entrypoint='start.mjs';Files=@('start.mjs');CoreCommit=($Revision*40);
      ContractRef='fixture:i01';NodeVersion=((& $NodePath --version)-join '').TrimStart('v');OrcaVersion=((& $OrcaPath --version)-join '').Trim()}
    $receipt= & $packager @handoff | ConvertFrom-Json
    if($receipt.status -ne 'packaged' -or $receipt.files -ne 1 -or (Test-Path -LiteralPath (Join-Path $package 'unselected.txt'))){
        throw 'Release packager included unselected files'
    }
    [pscustomobject]@{root=$package;digest=$receipt.manifestSha256;entry=(Join-Path $package 'start.mjs')}
}
function Run([string]$Action,[string[]]$Extra=@(),[switch]$ExpectFailure){
    $response=& pwsh -NoProfile -File $manager -Action $Action -Root $root -NodePath $NodePath -OrcaPath $OrcaPath @Extra 2> (Join-Path $scratch.FullName 'stderr.txt')
    $code=$LASTEXITCODE
    if($ExpectFailure){
        if($code -eq 0){throw 'Expected the invalid release to fail'}
        return
    }
    if($code -ne 0){throw "$Action failed: $(Get-Content -LiteralPath (Join-Path $scratch.FullName 'stderr.txt') -Raw)"}
    if($response){$response | ConvertFrom-Json}
}
try {
    $first=New-Package 'a'
    $next=New-Package 'b'
    if((Run Install @('-Package',$first.root,'-ManifestSha256',$first.digest)).active -ne $first.digest){throw 'First install differs'}
    if((Run Diagnose).active -ne $first.digest){throw 'First diagnosis differs'}
    Run Start
    if([IO.File]::ReadAllText($marker) -ne 'a'){throw 'First entrypoint did not start'}
    if((Run Install @('-Package',$next.root,'-ManifestSha256',$next.digest)).active -ne $next.digest){throw 'Second install differs'}
    Run Start
    if([IO.File]::ReadAllText($marker) -ne 'b'){throw 'Second entrypoint did not start'}
    [IO.File]::AppendAllText($first.entry,'// damaged')
    Run Install @('-Package',$first.root,'-ManifestSha256',$first.digest) -ExpectFailure
    if((Run Diagnose).active -ne $next.digest){throw 'Damaged candidate displaced the active release'}
    if((Run Rollback).active -ne $first.digest){throw 'Rollback did not restore the first candidate'}
    [IO.File]::Delete($marker)
    $task=Run EnableStartup
    $registered=$true
    $installed=Get-ScheduledTask -TaskPath '\' -TaskName $task.task
    if($installed.Principal.LogonType -ne 'Interactive' -or $installed.Principal.RunLevel -ne 'Limited'){
        throw 'Startup task privilege differs'
    }
    Start-ScheduledTask -TaskPath '\' -TaskName $task.task
    $wait=[Diagnostics.Stopwatch]::StartNew()
    while(-not (Test-Path -LiteralPath $marker) -and $wait.Elapsed.TotalSeconds -lt 20){Start-Sleep -Milliseconds 200}
    if(-not (Test-Path -LiteralPath $marker) -or [IO.File]::ReadAllText($marker) -ne 'a'){throw 'Managed startup did not run the restored entrypoint'}
    Run DisableStartup | Out-Null
    $registered=$false
    if(Get-ScheduledTask -TaskPath '\' -TaskName $task.task -ErrorAction SilentlyContinue){throw 'Managed test task was not reclaimed'}
    [pscustomobject]@{installed=2;verifiedStart=$true;corruptionRejected=$true;rollback=$true;startupManualRun=$true;testTaskReclaimed=$true}|ConvertTo-Json -Compress
} finally {
    if($registered){Run DisableStartup|Out-Null}
    $resolved=(Resolve-Path -LiteralPath $scratch.FullName).Path
    if($resolved -ne $scratch.FullName -or (Split-Path -Parent $resolved) -ne ([IO.Path]::GetTempPath().TrimEnd('\'))){throw 'Refusing to remove test files outside its temporary directory'}
    $scratch.Delete($true)
}
