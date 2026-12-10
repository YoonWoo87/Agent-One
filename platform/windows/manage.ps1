# 검토된 Windows 패키지를 설치하고 현재 계정의 실행과 롤백을 관리한다.
#Requires -Version 7
param(
    [Parameter(Mandatory)][ValidateSet('Install','Diagnose','Start','Rollback','EnableStartup','DisableStartup','Operate')][string]$Action,
    [Parameter(Mandatory)][string]$Root,
    [string]$Package,
    [string]$ManifestSha256,
    [string]$NodePath,
    [string]$OrcaPath,
    [string]$ConfigPath,
    [ValidateSet('producer','evaluator','librarian','viewer','doctor','revoke','item-turn-end')][string]$Mode,
    [string]$PortResolver,
    [string]$GoalId,
    [int]$Revision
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

. (Join-Path $PSScriptRoot 'release-files.ps1')
function Read-Json([string]$Path){
    $null=Confirm-PlainPath $Path $false
    Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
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
    if($LASTEXITCODE -ne 0 -or $observedOrca -notmatch '^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$'){throw 'Unable to identify the installed Orca CLI'}
    $script:observedOrcaVersion=$observedOrca
}
function Task-Name {
    $bytes=[Text.Encoding]::UTF8.GetBytes($rootPath.ToUpperInvariant())
    'Agent-One-'+[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).Substring(0,16)
}

function Resolve-PrivateConfig([string]$Path){
    if(-not $Path -or -not [IO.Path]::IsPathFullyQualified($Path)){throw 'Use an absolute local configuration path'}
    $full=[IO.Path]::GetFullPath($Path)
    $drive=[IO.Path]::GetPathRoot($full)
    if($drive -notmatch '^[A-Za-z]:\\$' -or [IO.DriveInfo]::new($drive).DriveType -ne 'Fixed'){
        throw 'Use a local fixed drive for the private configuration and database'
    }
    $configDirectory=Split-Path -Parent $full
    $installation=[IO.Path]::TrimEndingDirectorySeparator($rootPath)
    if($configDirectory -ieq $installation -or $configDirectory.StartsWith($installation+'\',[StringComparison]::OrdinalIgnoreCase)){
        throw 'Keep private state outside the release installation'
    }
    Confirm-PlainTree $configDirectory
    $null=Confirm-PlainPath $full $false
    $account=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted=@($account,'S-1-5-18','S-1-5-32-544')
    $paths=@($configDirectory,$full)
    foreach($name in 'runtime.sqlite','runtime.sqlite-wal','runtime.sqlite-shm','runtime.sqlite-journal'){
        $database=Join-Path $configDirectory $name
        if(Test-Path -LiteralPath $database){
            $null=Confirm-PlainPath $database $false
            $paths+=$database
        }
    }
    foreach($private in $paths){
        $acl=Get-Acl -LiteralPath $private
        $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
        if($owner -notin $trusted -or ($private -in @($configDirectory,$full) -and $owner -ne $account) -or
            @($rules|Where-Object {$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $trusted}).Count){
            throw 'Configuration and database ACLs must be private to the Windows owner'
        }
    }
    return $full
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
if($Action -eq 'Operate' -and $Mode -eq 'item-turn-end' -and $state.active -cne $ManifestSha256){return}
$directory=Join-Path $releaseRoot $state.active
$release=Read-release $directory $state.active
Verify-Runtime $release
switch($Action){
    'Diagnose' {
        [pscustomobject]@{status='ready';active=$state.active;handoff=$release.handoff;installedOrca=$script:observedOrcaVersion}|ConvertTo-Json -Depth 6 -Compress
    }
    'Start' {
        $entry=Resolve-PackageFile $directory $release.entrypoint
        Push-Location $directory
        try { & $NodePath $entry; $code=$LASTEXITCODE } finally { Pop-Location }
        exit $code
    }
    'Operate' {
        if(!$Mode -or $release.entrypoint -cne 'platform/windows/operate.mjs'){
            throw 'Select an operational release and an explicit runtime mode'
        }
        $privateConfig=Resolve-PrivateConfig $ConfigPath
        $runtimeArgs=@($privateConfig,$Mode,$OrcaPath)
        if($Mode -eq 'viewer'){
            if(!$PortResolver -or -not [IO.Path]::IsPathFullyQualified($PortResolver)){
                throw 'The registered Windows viewer port resolver is required'
            }
            $resolver=(Confirm-PlainPath $PortResolver $false).FullName
            . $resolver
            Assert-ProjectPortsAvailable -Project agent-one -Profile i02-windows
            $runtimeArgs+=Get-ProjectPort -Project agent-one -Profile i02-windows -Service viewer
        }
        if($Mode -eq 'revoke'){
            if(!$GoalId -or $Revision -lt 1){throw 'Revocation requires an explicit goal and revision'}
            $runtimeArgs+=@($GoalId,$Revision)
        }
        $entry=Resolve-PackageFile $directory $release.entrypoint
        & $NodePath $entry @runtimeArgs
        exit $LASTEXITCODE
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
