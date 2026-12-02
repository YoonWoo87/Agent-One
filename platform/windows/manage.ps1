# 검토된 Windows 패키지를 설치하고 현재 계정의 실행과 롤백을 관리한다.
#Requires -Version 7
param(
    [Parameter(Mandatory)][ValidateSet('Install','Diagnose','Start','Rollback','EnableStartup','DisableStartup')][string]$Action,
    [Parameter(Mandatory)][string]$Root,
    [string]$Package,
    [string]$ManifestSha256,
    [string]$NodePath,
    [string]$OrcaPath
)
$ErrorActionPreference='Stop'
if(-not $IsWindows){throw 'Agent-One Windows manager requires Windows'}
$rootPath=[IO.Path]::GetFullPath($Root)
if(-not [IO.Path]::IsPathFullyQualified($Root) -or $rootPath -eq [IO.Path]::GetPathRoot($rootPath)){
    throw 'Use a dedicated absolute Windows installation directory'
}
$releaseRoot=Join-Path $rootPath 'releases'
$statePath=Join-Path $rootPath 'installation.json'
$digestPattern='^[a-f0-9]{64}$'
$architecture=switch([Runtime.InteropServices.RuntimeInformation]::OSArchitecture){ 'Arm64' {'arm64'} 'X64' {'x64'} default {throw 'Unsupported Windows architecture'} }

function Confirm-PlainPath([string]$Path,[bool]$Directory){
    $entry=Get-Item -LiteralPath $Path -Force
    if($entry.PSIsContainer -ne $Directory -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)){
        throw 'Unexpected file type or reparse point'
    }
    $entry
}
function Confirm-PlainTree([string]$Directory,[switch]$Create){
    $parents=[Collections.Generic.Stack[string]]::new()
    $cursor=[IO.Path]::GetFullPath($Directory)
    while($cursor){$parents.Push($cursor);$cursor=[IO.Path]::GetDirectoryName($cursor)}
    while($parents.Count){
        $current=$parents.Pop()
        if($Create -and -not (Test-Path -LiteralPath $current)){[void][IO.Directory]::CreateDirectory($current)}
        $null=Confirm-PlainPath $current $true
    }
}
function Read-Json([string]$Path){
    $null=Confirm-PlainPath $Path $false
    Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
}
function Hash-File([string]$Path){
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Resolve-PackageFile([string]$Directory,[string]$Relative,[switch]$CreateParent){
    $parts=$Relative.Split('/')
    foreach($part in $parts){
        if(-not $part -or $part -in @('.','..') -or $part -match '[<>:"\\|?*\x00-\x1f]|^[ ]|[. ]$' -or
            (($part -split '\.',2)[0].TrimEnd() -match '^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$')){
            throw 'Package entry is not a portable relative path'
        }
    }
    $file=Join-Path $Directory ($parts -join [IO.Path]::DirectorySeparatorChar)
    Confirm-PlainTree (Split-Path -Parent $file) -Create:$CreateParent
    $file
}
function Read-release([string]$Directory,[string]$Expected){
    if($Expected -cnotmatch $digestPattern){throw 'Expected release manifest SHA-256 is required'}
    Confirm-PlainTree $Directory
    $manifestPath=Join-Path $Directory 'windows-release.json'
    $manifest=Read-Json $manifestPath
    if((Hash-File $manifestPath) -cne $Expected){throw 'Release manifest SHA-256 differs'}
    if($manifest.version -ne 1 -or $manifest.handoff.os -ne 'windows' -or
       $manifest.handoff.architecture -ne $architecture -or $manifest.handoff.coreCommit -cnotmatch '^[a-f0-9]{40}$' -or
       -not $manifest.handoff.contractRef -or $manifest.handoff.nodeVersion -notmatch '^v?\d+\.\d+\.\d+$' -or
       $manifest.handoff.orcaVersion -notmatch '^\d+\.\d+\.\d+$' -or @($manifest.files).Count -lt 1){throw 'Unsupported Windows release manifest'}
    $names=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach($file in $manifest.files){
        if($file.path -ieq 'windows-release.json' -or -not $names.Add($file.path) -or $file.sha256 -cnotmatch $digestPattern){
            throw 'Duplicate or invalid release file entry'
        }
        $path=Resolve-PackageFile $Directory $file.path
        $metadata=Confirm-PlainPath $path $false
        if($metadata.Length -ne $file.size -or (Hash-File $path) -cne $file.sha256){throw 'Release file bytes differ'}
    }
    if($manifest.entrypoint -cnotin @($manifest.files.path) -or $manifest.entrypoint -notmatch '\.m?js$'){
        throw 'Missing JavaScript entrypoint'
    }
    $tree=@(Get-ChildItem -LiteralPath $Directory -Recurse -Force)
    if($tree | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }){throw 'Release contains a reparse point'}
    $installed=@($tree | Where-Object { -not $_.PSIsContainer } | ForEach-Object {
        [IO.Path]::GetRelativePath($Directory,$_.FullName).Replace('\','/')
    })
    if($installed.Count -ne $names.Count+1 -or @($installed|Where-Object {$_ -cne 'windows-release.json' -and $_ -cnotin @($manifest.files.path)}).Count){
        throw 'Release package contains a file outside its manifest'
    }
    $manifest
}
function Read-State {
    if(-not (Test-Path -LiteralPath $statePath)){return $null}
    $state=Read-Json $statePath
    if($state.active -cnotmatch $digestPattern -or ($state.previous -and $state.previous -cnotmatch $digestPattern)){
        throw 'Invalid installation state'
    }
    $state
}
function Write-State([string]$Active,[string]$Previous){
    $stage=Join-Path $rootPath ('.state-'+[guid]::NewGuid().ToString('N'))
    $json=[ordered]@{active=$Active;previous=$Previous}|ConvertTo-Json -Compress
    [IO.File]::WriteAllText($stage,$json)
    [IO.File]::Move($stage,$statePath,$true)
}
function Verify-Runtime($Manifest){
    if(-not $script:NodePath){$script:NodePath=(Get-Command node.exe).Source}
    if(-not $script:OrcaPath){$script:OrcaPath=(Get-Command orca.exe).Source}
    $null=Confirm-PlainPath $script:NodePath $false
    $null=Confirm-PlainPath $script:OrcaPath $false
    $observedNode=((& $script:NodePath --version) -join '').TrimStart('v')
    if($LASTEXITCODE -ne 0 -or $observedNode -ne $Manifest.handoff.nodeVersion.TrimStart('v')){throw 'Node candidate version differs'}
    $observedOrca=((& $script:OrcaPath --version) -join '').Trim()
    if($LASTEXITCODE -ne 0 -or $observedOrca -ne $Manifest.handoff.orcaVersion){throw 'Orca candidate version differs'}
}
function Task-Name {
    $bytes=[Text.Encoding]::UTF8.GetBytes($rootPath.ToUpperInvariant())
    'Agent-One-'+[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).Substring(0,16)
}

if($Action -eq 'Install'){
    if(-not $Package -or -not [IO.Path]::IsPathFullyQualified($Package)){throw 'Use an absolute candidate package directory'}
    $source=[IO.Path]::GetFullPath($Package)
    $manifest=Read-release $source $ManifestSha256
    Verify-Runtime $manifest
    Confirm-PlainTree $releaseRoot -Create
    $lock=Join-Path $rootPath 'install.lock'
    if(Test-Path -LiteralPath $lock){$null=Confirm-PlainPath $lock $false}
    $mutex=[IO.File]::Open($lock,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    try {
        $state=Read-State
        $target=Join-Path $releaseRoot $ManifestSha256
        if(-not (Test-Path -LiteralPath $target)){
            $stage=Join-Path $releaseRoot ('.candidate-'+[guid]::NewGuid().ToString('N'))
            Confirm-PlainTree $stage -Create
            foreach($file in $manifest.files){
                $to=Resolve-PackageFile $stage $file.path -CreateParent
                [IO.File]::Copy((Resolve-PackageFile $source $file.path),$to,$false)
            }
            [IO.File]::Copy((Join-Path $source 'windows-release.json'),(Join-Path $stage 'windows-release.json'),$false)
            $null=Read-release $stage $ManifestSha256
            if((Get-Item -LiteralPath $stage).Parent.FullName -ne $releaseRoot -or (Split-Path -Parent $target) -ne $releaseRoot){throw 'Unexpected activation path'}
            [IO.Directory]::Move($stage,$target)
        }
        $null=Read-release $target $ManifestSha256
        if($state.active -ne $ManifestSha256){Write-State $ManifestSha256 $state.active}
        [pscustomobject]@{status='installed';active=$ManifestSha256;verified=$true}|ConvertTo-Json -Compress
    } finally {$mutex.Dispose()}
    return
}

Confirm-PlainTree $rootPath
$task=Task-Name
$description='Agent-One managed user startup '+$task
if($Action -in @('EnableStartup','DisableStartup')){
    $existing=Get-ScheduledTask -TaskPath '\' -TaskName $task -ErrorAction SilentlyContinue
    if($existing -and $existing.Description -ne $description){throw 'An unrelated task uses this name'}
    if($Action -eq 'DisableStartup'){
        if($existing){Unregister-ScheduledTask -TaskPath '\' -TaskName $task -Confirm:$false}
        [pscustomobject]@{status='startup_disabled'}|ConvertTo-Json -Compress
        return
    }
}
$state=Read-State
if(-not $state){throw 'No installed release'}
if($Action -eq 'Rollback'){
    $lock=Join-Path $rootPath 'install.lock'
    $null=Confirm-PlainPath $lock $false
    $mutex=[IO.File]::Open($lock,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    try {
        $state=Read-State
        if(-not $state.previous){throw 'No prior installed release'}
        $prior=Read-release (Join-Path $releaseRoot $state.previous) $state.previous
        Verify-Runtime $prior
        Write-State $state.previous $state.active
        [pscustomobject]@{status='rolled_back';active=$state.previous}|ConvertTo-Json -Compress
    } finally {$mutex.Dispose()}
    return
}
$directory=Join-Path $releaseRoot $state.active
$release=Read-release $directory $state.active
Verify-Runtime $release
switch($Action){
    'Diagnose' {
        [pscustomobject]@{status='ready';active=$state.active;handoff=$release.handoff}|ConvertTo-Json -Depth 6 -Compress
    }
    'Start' {
        $entry=Resolve-PackageFile $directory $release.entrypoint
        Push-Location $directory
        try { & $NodePath $entry; $code=$LASTEXITCODE } finally { Pop-Location }
        exit $code
    }
    'EnableStartup' {
        $identity=[Security.Principal.WindowsIdentity]::GetCurrent().Name
        $argsText='-NoProfile -NonInteractive -WindowStyle Hidden -File "'+$PSCommandPath+'" -Action Start -Root "'+$rootPath+'" -NodePath "'+$NodePath+'" -OrcaPath "'+$OrcaPath+'"'
        $startup=@{
            TaskName=$task; TaskPath='\'; Description=$description
            Action=(New-ScheduledTaskAction -Execute (Get-Process -Id $PID).Path -Argument $argsText -WorkingDirectory $rootPath)
            Trigger=(New-ScheduledTaskTrigger -AtLogOn -User $identity)
            Principal=(New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited)
            Settings=(New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew)
            Force=[bool]$existing
        }
        Register-ScheduledTask @startup | Out-Null
        if((Get-ScheduledTask -TaskPath '\' -TaskName $task).Description -ne $description){throw 'Startup readback differs'}
        [pscustomobject]@{status='startup_enabled';task=$task}|ConvertTo-Json -Compress
    }
}
