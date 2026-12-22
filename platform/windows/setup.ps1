# Windows 설치본과 Orca의 전용 역할·스킬·도구를 연결하고 읽어 확인한다.
#Requires -Version 7
param(
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$ConfigPath,
    [string]$SkillStage,
    [string]$Package,
    [string]$ManifestSha256,
    [string]$NodePath=(Get-Command node.exe).Source,
    [string]$OrcaPath=(Get-Command orca.exe).Source,
    [string]$CodexPath,
    [string]$OrcaBots=(Join-Path $HOME '.orca/bots'),
    [string]$Manager=(Join-Path $PSScriptRoot 'manage.ps1'),
    [hashtable]$BotNames=@{},
    [hashtable]$RoleProviders=@{},
    [string]$OwnerSettings,
    [string]$ReportWorkspace,
    [string]$ProvisioningBot,
    [ValidateRange(0,600)][int]$ApprovalWaitSeconds=0,
    [string]$PortResolver,
    [securestring]$ViewerPassword, # Existing callers can still pass this; no password is used.
    [switch]$VerifyViewer,
    [switch]$EnableLibraryCheckpoints,
    # 업데이트 뒤 같은 설치를 다시 맞춘다. 봇을 새로 요청하지 않고, 소유자가 고친 도구 연결과 스킬은 그대로 두고 기록한다.
    [switch]$Reconcile
)
$ErrorActionPreference='Stop'
if(!$IsWindows){throw 'Windows is required'}
# Orca와 하위 스크립트의 JSON 출력을 UTF-8로 읽는다. 한국어 Windows 기본 코드 페이지(949)로 읽으면 한글 뒤 따옴표가 깨져 맞춤이 매번 실패한다.
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'release-files.ps1')
. (Join-Path $PSScriptRoot 'setup-orca.ps1')
. (Join-Path $PSScriptRoot 'setup-readiness.ps1')
$pwsh=(Get-Process -Id $PID).Path
$Root=[IO.Path]::GetFullPath($Root)
if(![IO.Path]::IsPathFullyQualified($ConfigPath)){throw 'Use an absolute local configuration path'}
$ConfigPath=[IO.Path]::GetFullPath($ConfigPath)
$Manager=[IO.Path]::GetFullPath($Manager)
$windowsApps=(Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'WindowsApps')+'\'
$windowsShell=Join-Path ([Environment]::SystemDirectory) 'WindowsPowerShell/v1.0/powershell.exe'
$bootstrap=(Join-Path $PSScriptRoot 'start-mcp.ps1')
$bootstrapLaunch=$pwsh.StartsWith($windowsApps,[StringComparison]::OrdinalIgnoreCase)
$mcpLaunchers=@{}

function Invoke-Manager([string[]]$Arguments){
    $result=& $pwsh -NoProfile -NonInteractive -File $Manager -Root $Root -NodePath $NodePath -OrcaPath $OrcaPath @Arguments
    if($LASTEXITCODE -ne 0){throw 'Agent-One Windows manager failed'}
    $result | ConvertFrom-Json
}
function Invoke-Orca([string[]]$Arguments){
    # 봇이 많이 일하면 Orca 응답이 늦어 실패할 수 있다. 바꾸는 것이 없는 조회만 두 번 더 시도한다.
    $tries=if($Arguments -ccontains 'add' -or $Arguments -ccontains 'rm'){1}else{3}
    for($try=1;;$try++){
        $output=& $OrcaPath @Arguments --environment local --json
        $code=$LASTEXITCODE
        $reply=try {$output | ConvertFrom-Json} catch {$null}
        if($code -eq 0 -and $reply.ok){return $reply.result}
        if($try -ge $tries){throw ('Orca rejected a local setup operation ('+($Arguments[0..1] -join ' ')+'): '+$reply.error.message)}
        Start-Sleep -Seconds 5
    }
}
function Read-JsonFile([string]$Path){
    if($Path -ieq $ConfigPath){$null=Resolve-PrivateConfig $Path $Root}
    $null=Confirm-PlainPath $Path $false
    [IO.File]::ReadAllText($Path) | ConvertFrom-Json -AsHashtable
}
function Get-SetupFingerprint([string]$Text){
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($Text))).ToLowerInvariant()
}
function Confirm-PrivateBindings($Config,$Bindings){
    if(!$Bindings.secretary -or !$Bindings.ot -or $Config.producerId -cne $Bindings.secretary.id -or
        $Config.evaluatorId -cne $Bindings.ot.id){
        throw 'The selected BISEO and OT IDs must match the verified private configuration'
    }
    if($Config.librarianId -and $Config.librarianId -cne $Bindings.wiki.id){
        throw 'The selected library bot differs from the verified private configuration'
    }
    if($null -ne $Config.roleProfiles -and $Config.roleProfiles -isnot [array]){
        throw 'The role list differs from the verified private configuration'
    }
    $rolesSeen=[Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach($profile in $Config.roleProfiles){
        if($profile.ownerId -isnot [string] -or $profile.ownerId -cne $Config.ownerId -or
            $profile.roleId -isnot [string] -or $profile.roleId -cnotin $Bindings.Keys -or !$rolesSeen.Add($profile.roleId) -or
            $profile.botId -isnot [string] -or !$profile.botId -or $profile.botId -cne $Bindings[$profile.roleId].id){
            throw 'The selected role bot differs from the verified private configuration'
        }
    }
    Confirm-SetupReport $Config.report
}
function Initialize-PrivateConfig($Bindings,$Report){
    $inputs=Read-JsonFile $OwnerSettings
    if(!$inputs.ownerId -or !$inputs.projectId -or !$inputs.libraryId -or !$inputs.origin -or
        !$inputs.nas -or !$Report -or !$inputs.viewer){throw 'The owner setup inputs are incomplete'}
    if($inputs.viewer.login -isnot [string] -or [string]::IsNullOrWhiteSpace($inputs.viewer.login)){
        throw 'Provide the Tailscale owner login'
    }
    $inputs.viewer.login=$inputs.viewer.login.Trim()
    $null=$inputs.viewer.Remove('passwordSha256')
    $folder=Split-Path -Parent $ConfigPath
    $drive=[IO.Path]::GetPathRoot($folder)
    $installation=[IO.Path]::TrimEndingDirectorySeparator($Root)
    if($drive -notmatch '^[A-Za-z]:\\$' -or [IO.DriveInfo]::new($drive).DriveType -ne 'Fixed' -or
        $folder -ieq $installation -or $folder.StartsWith($installation+'\',[StringComparison]::OrdinalIgnoreCase)){
        throw 'Choose a new local private directory outside the installation'
    }
    Confirm-PlainTree (Split-Path -Parent $folder)
    $owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
    if(!(Get-Item -LiteralPath $folder -Force -ErrorAction SilentlyContinue)){
        $acl=[Security.AccessControl.DirectorySecurity]::new()
        $acl.SetOwner($owner)
        $acl.SetAccessRuleProtection($true,$false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
        [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($folder),$acl)
    }
    $null=Confirm-PlainPath $folder $true
    $acl=Get-Acl -LiteralPath $folder
    $allowed=@($owner.Value,'S-1-5-18','S-1-5-32-544')
    $untrusted=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) |
        Where-Object {$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed})
    if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value -or $untrusted.Count){
        throw 'Choose a private configuration directory owned by the current user'
    }
    $written=[ordered]@{
        ownerId=$inputs.ownerId; projectId=$inputs.projectId; libraryId=$inputs.libraryId; origin=$inputs.origin
        producerId=$Bindings.secretary.id; evaluatorId=$Bindings.ot.id
        report=$Report; nas=$inputs.nas; viewer=$inputs.viewer
    }
    if($libraryUpgrade){
        $written.librarianId=$Bindings.wiki.id
        # 중간·종료 보관은 기본으로 켠다. 소유자 입력에 false를 적은 경우만 끈다.
        $written.checkpointCapture=[bool]$EnableLibraryCheckpoints -or !($inputs.checkpointCapture -is [bool] -and !$inputs.checkpointCapture)
    }
    Write-PrivateConfig $written $false
}
function Write-PrivateConfig($Value,[bool]$Replace){
    $folder=Split-Path -Parent $ConfigPath
    $owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $temporary=Join-Path $folder ('.agent-one-'+[guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllText($temporary,($Value | ConvertTo-Json -Depth 10))
        $fileAcl=Get-Acl -LiteralPath $temporary
        $fileAcl.SetOwner($owner)
        Set-Acl -LiteralPath $temporary -AclObject $fileAcl
        [IO.File]::Move($temporary,$ConfigPath,$Replace)
    } finally {[IO.File]::Delete($temporary)}
}
function Set-VerifiedFile([string]$Path,[byte[]]$Bytes){
    $expected=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($Bytes)).ToLowerInvariant()
    if(Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue){
        $null=Confirm-PlainPath $Path $false
        if((Hash-File $Path) -eq $expected){return}
    }
    $temporary=Join-Path (Split-Path -Parent $Path) ('.agent-one-'+[guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllBytes($temporary,$Bytes)
        [IO.File]::Move($temporary,$Path,$true)
    } finally {
        [IO.File]::Delete($temporary)
    }
    if((Hash-File $Path) -ne $expected){throw 'The installed file failed readback'}
}
function Get-ToolBinding($Bot,[string]$Tool){
    $current=Invoke-Orca @('bot','tools','--bot',$Bot.id)
    @($current.own | Where-Object name -CEQ $Tool)
}
# 저장소 밖에서 손으로 만든 예전 실행기(~/.orca/agent-one-launchers/operate.cjs)인지 본다.
# 이 실행기는 버전 고정 없는 PowerShell을 찾으려고 만든 것이며, 지금은 start-mcp.ps1이 같은 일을 한다.
function Test-LegacyLauncher($Binding,[string]$Mode){
    # 경로에 공백이 있을 수 있고(C:\Program Files\nodejs\node.exe) 따옴표로 감싸여 있을 수도 있다.
    $node='(?:"[^"\r\n]*[\\/]node\.exe"|''[^''\r\n]*[\\/]node\.exe''|[^"''\r\n]*?[\\/]node\.exe)'
    $launcher='[\\/]\.orca[\\/]agent-one-launchers[\\/]operate\.cjs'
    $script='(?:"[^"\r\n]*'+$launcher+'"|''[^''\r\n]*'+$launcher+'''|[^"''\r\n]*?'+$launcher+')'
    @($Binding).Count -eq 1 -and !$Binding.remote -and $Binding.detail -cmatch ('^'+$node+' '+$script+' '+[regex]::Escape($Mode)+'$')
}
function Confirm-ToolBinding($Binding,[string]$Mode,[string]$BotId){
    $suffix=' -Action Operate -Root '+$Root+
        ' -NodePath '+$NodePath+' -OrcaPath '+$OrcaPath+' -ConfigPath '+$ConfigPath+' -Mode '+$Mode
    if(@($Binding).Count -ne 1 -or $Binding.remote -or !$Binding.detail.EndsWith($suffix,[StringComparison]::OrdinalIgnoreCase)){
        throw "The existing Orca $Mode tool differs from the Agent-One binding"
    }
    $prefix=$Binding.detail.Substring(0,$Binding.detail.Length-$suffix.Length)
    $parts=$prefix -split ' -NoProfile -NonInteractive -File ',2
    if($parts.Count -ne 2 -or ![IO.Path]::IsPathFullyQualified($parts[0]) -or
        ![IO.Path]::IsPathFullyQualified($parts[1])){
        throw 'The existing Agent-One tool does not use a local PowerShell executable'
    }
    if($parts[0] -ieq $windowsShell){
        $scripts=$parts[1] -split ' -Manager ',2
        if($scripts.Count -ne 2 -or ![IO.Path]::IsPathFullyQualified($scripts[1])){throw 'Invalid Agent-One Windows launcher arguments'}
        $null=Confirm-PlainPath $scripts[0] $false
        if((Hash-File $scripts[0]) -cne (Hash-File $bootstrap)){throw 'The existing Orca tool uses a different Windows launcher'}
        $managerPath=$scripts[1]
        $prefixArgs=@('-NoProfile','-NonInteractive','-File',$scripts[0],'-Manager',$managerPath)
    } elseif([IO.Path]::GetFileName($parts[0]) -ieq 'pwsh.exe'){
        $managerPath=$parts[1]
        $prefixArgs=@('-NoProfile','-NonInteractive','-File',$managerPath)
    } else {throw 'The existing Agent-One MCP uses a different launcher'}
    $null=Confirm-PlainPath $managerPath $false
    $boundHash=Hash-File $managerPath
    # v1.1.7의 서명 ZIP에서 확인한 관리자는 기존 세 MCP 모드를 계속 실행할 수 있다.
    $priorCompatible=$boundHash -ceq 'c891d6ccd506df376c3ad07b2b0bb4e82eef37e7802613c128f9bd2b3051a837' -or
        $boundHash -ceq '3cf792042f92da8e7dd0b900fedc3592376ea76a6ee183a0c7814ee8432a0ef0' -or
        ($Mode -in @('producer','evaluator') -and
         $boundHash -ceq '7996e81297a7a3b274de30dd1262cf21b8c8129265651cf28066c1b9a1cfbf1b')
    if(!$priorCompatible -and $boundHash -cne (Hash-File $Manager)){throw 'The existing Orca tool uses a different Windows manager'}
    if($parts[0].StartsWith($windowsApps,[StringComparison]::OrdinalIgnoreCase)){
        throw "Version-specific Orca MCP launcher for $($Binding.name) on bot $BotId. Record this binding, remove only this owned tool with 'orca bot tools rm $($Binding.name) --bot $BotId --environment local --json', then rerun setup with the same inputs and reload the original chat's tools."
    }
    $null=Confirm-PlainPath $parts[0] $false
    $mcpLaunchers[$Mode]=@{file=$parts[0];args=$prefixArgs}
}

$names=[ordered]@{
    secretary='Agent-One BISEO'; software_pm='Agent-One 개발 PM'; ui_ux_pm='Agent-One UI·UX PM'
    audit_pm='Agent-One 감수·검증·감사 PM'; quant_pm='Agent-One 퀀트·모델 PM'; ot='Agent-One 독립 OT'
    wiki='Agent-One 도서관'; technical_research='Agent-One 기술조사'
}
foreach($role in $BotNames.Keys){
    if(!$names.Contains($role)){throw 'Unknown Agent-One role in the bot name mapping'}
    $names[$role]=$BotNames[$role]
}
if(@($names.Values | Sort-Object -Unique).Count -ne $names.Count -or
    @($names.Values | Where-Object {$_ -isnot [string] -or !$_ -or $_.Length -gt 80 -or $_ -match '[\x00-\x1f]'}).Count){
    throw 'Use one distinct local bot name per role'
}
# Where each provider discovers project skills in the bot home.
$roleAgents=@{codex='.agents/skills';claude='.claude/skills';antigravity='.agents/skills'}
$selected=Get-SetupBots
$kept=[Collections.Generic.List[string]]::new()
$migrated=[Collections.Generic.List[string]]::new()
if($Reconcile){
    # 아직 봇이 없는 역할은 이번 맞춤에서 빼고 기록한다. 새 봇은 소유자가 설치 때 승인한다.
    foreach($role in @($names.Keys | Where-Object {!$selected.ContainsKey($_)})){
        $names.Remove($role)
        $kept.Add('role without a bot: '+$role)
    }
}
Confirm-RoleProviders $RoleProviders $selected
if(@($selected.Values.id | Where-Object {$_} | Sort-Object -Unique).Count -ne $selected.Count){
    throw 'Each role needs a different local bot'
}
# Check existing owned launchers before installing a package or applying settings.
$registeredModes=@{'agent-one'='producer';'agent-one-ot'='evaluator';'agent-one-library'='librarian'}
$roleTools=@{secretary='agent-one';ot='agent-one-ot';wiki='agent-one-library'}
foreach($role in $selected.Keys){
    $bot=$selected[$role]
    $registry=Invoke-Orca @('bot','tools','--bot',$bot.id)
    $owned=@($registry.own | Where-Object name -CIn $registeredModes.Keys)
    $inherited=@($registry.inherited | Where-Object name -CIn $registeredModes.Keys)
    if($inherited.Count -or $owned.Count -gt 1 -or @($owned | Where-Object name -CNE $roleTools[$role]).Count){
        throw "An Agent-One MCP is exposed outside its dedicated Orca role $role"
    }
    foreach($binding in $owned){
        if($binding.name -cin $registeredModes.Keys){
            if(Test-LegacyLauncher $binding $registeredModes[$binding.name]){continue}
            try {Confirm-ToolBinding $binding $registeredModes[$binding.name] $bot.id}
            catch {if(!$Reconcile){throw}; $kept.Add('tool '+$binding.name+': '+$_.Exception.Message)}
        }
    }
}

if($Package -or $ManifestSha256){
    if(!$Package -or !$ManifestSha256){throw 'Provide the verified package and its manifest digest together'}
    $existingConfig=$null
    $configFile=try {Get-Item -LiteralPath $ConfigPath -Force -ErrorAction Stop}
        catch [System.Management.Automation.ItemNotFoundException] {$null}
    if($configFile){
        $existingConfig=Read-JsonFile $ConfigPath
        Confirm-PrivateBindings $existingConfig $selected
    }
    if($EnableLibraryCheckpoints -or $existingConfig.checkpointCapture -eq $true -or
        $existingConfig.librarianId -or $mcpLaunchers.ContainsKey('librarian')){
        $candidateManifest=Join-Path $Package 'windows-release.json'
        $manifest=Read-JsonFile $candidateManifest
        if((Hash-File $candidateManifest) -cne $ManifestSha256 -or
            'packages/library/checkpoints.mjs' -cnotin @($manifest.files.path)){
            throw 'Install a verified release with checkpoint support first'
        }
    }
    $null=Invoke-Manager @('-Action','Install','-Package',$Package,'-ManifestSha256',$ManifestSha256)
}
$installed=Invoke-Manager @('-Action','Diagnose')
$release=Join-Path $Root ('releases/'+$installed.active)
$libraryUpgrade=Test-Path -LiteralPath (Join-Path $release 'packages/library/checkpoints.mjs') -PathType Leaf
if(!$libraryUpgrade -and $EnableLibraryCheckpoints){throw 'Install a verified release with checkpoint support first'}
$roles=Read-JsonFile (Join-Path $release 'profiles/roles.json')
$catalog=Read-JsonFile (Join-Path $release 'skills/catalog/sources.json')
$policyPath=Join-Path $release 'profiles/orca-session-policy.md'
$sessionPolicy=if(Test-Path -LiteralPath $policyPath -PathType Leaf){
    [IO.File]::ReadAllText((Confirm-PlainPath $policyPath $false).FullName).TrimEnd()
}
$missing=@($names.Keys | Where-Object {!$selected.ContainsKey($_)})
$report=$null
if($missing.Count){
    $anchor=$selected.secretary
    if($ProvisioningBot){
        $anchors=@((Invoke-Orca @('bot','list')).bots | Where-Object {$_.name -ceq $ProvisioningBot -and !$_.paused})
        if($anchors.Count -ne 1){throw 'Select one active local provisioning bot'}
        $anchor=$anchors[0]
    }
    if(!$anchor){
        [pscustomobject]@{status='waiting_for_seed_bot';roles=$missing;bot=$names.secretary} | ConvertTo-Json -Compress
        return
    }
    $report=Get-SetupReport
    if(!$report){
        [pscustomobject]@{status='waiting_for_report_route';roles=$missing} | ConvertTo-Json -Compress
        return
    }
    $approval=Request-SetupBots $report $anchor $missing
    if($approval -eq 'waiting_for_bot_approval' -and $ApprovalWaitSeconds){
        $timer=[Diagnostics.Stopwatch]::StartNew()
        do {
            Start-Sleep -Seconds ([Math]::Min(3,$ApprovalWaitSeconds))
            $selected=Get-SetupBots
            $missing=@($names.Keys | Where-Object {!$selected.ContainsKey($_)})
        } while($missing.Count -and $timer.Elapsed.TotalSeconds -lt $ApprovalWaitSeconds)
    }
    if($missing.Count){
        [pscustomobject]@{status=$approval;roles=$missing;bot=$anchor.name} | ConvertTo-Json -Compress
        return
    }
}
if(@($selected.Values.id | Sort-Object -Unique).Count -ne $names.Count){throw 'Each role needs a different local bot'}
Confirm-RoleProviders $RoleProviders $selected
if(!(Test-Path -LiteralPath $ConfigPath -PathType Leaf)){
    if(!$OwnerSettings){
        [pscustomobject]@{status='waiting_for_private_config'} | ConvertTo-Json -Compress
        return
    }
    if(!$report){$report=Get-SetupReport}
    if(!$report){
        [pscustomobject]@{status='waiting_for_report_route'} | ConvertTo-Json -Compress
        return
    }
    Confirm-SetupReport $report
    Initialize-PrivateConfig $selected $report
}
$doctor=Invoke-Manager @('-Action','Operate','-Mode','doctor','-ConfigPath',$ConfigPath)
$config=Read-JsonFile $ConfigPath
Confirm-PrivateBindings $config $selected
if($EnableLibraryCheckpoints -and (!$config.librarianId -or $config.checkpointCapture -ne $true)){
    $config.librarianId=$selected.wiki.id
    $config.checkpointCapture=$true
    Write-PrivateConfig $config $true
}
$toolBindings=@{
    secretary=@{name='agent-one';mode='producer'}
    ot=@{name='agent-one-ot';mode='evaluator'}
}
if($libraryUpgrade -and $config.librarianId){$toolBindings.wiki=@{name='agent-one-library';mode='librarian'}}

Confirm-PlainTree $OrcaBots
$managedStage=!$SkillStage
if($managedStage){
    $SkillStage=Join-Path (Split-Path -Parent $ConfigPath) ('skills-'+$installed.active)
}
if($managedStage -and (Test-Path -LiteralPath $SkillStage)){
    # 스킬을 모두 받은 준비 폴더만 다시 쓴다. 받기에 실패했거나 끝나지 않은 폴더는 지우고 새로 받는다.
    Confirm-PlainTree $SkillStage
    $earlierStage=Join-Path $SkillStage 'manifest.json'
    $complete=Test-Path -LiteralPath $earlierStage -PathType Leaf
    if($complete){
        $earlierLock=Read-JsonFile $earlierStage
        $complete=!@($earlierLock.Values | Where-Object {$_.state -cne 'staged'}).Count
    }
    if(!$complete){Remove-Item -LiteralPath $SkillStage -Recurse -Force}
}
if(!(Test-Path -LiteralPath $SkillStage)){
    Confirm-PlainTree (Split-Path -Parent $SkillStage)
    & $NodePath (Join-Path $PSScriptRoot 'stage-skills.mjs') $release $SkillStage
    if($LASTEXITCODE -ne 0){throw 'Could not prepare the pinned Agent-One skill sources'}
}
Confirm-PlainTree $SkillStage
$lock=Read-JsonFile (Join-Path $SkillStage 'manifest.json')
# 앞선 설치판들이 준비한 스킬 파일 해시. 이 해시와 같은 파일은 Agent-One이 넣은 것이므로 새 판본으로 바꿔도 된다.
$delivered=@{}
foreach($earlier in Get-ChildItem -LiteralPath (Split-Path -Parent $SkillStage) -Directory -Filter 'skills-*' -ErrorAction SilentlyContinue){
    $earlierManifest=Join-Path $earlier.FullName 'manifest.json'
    if(!(Test-Path -LiteralPath $earlierManifest -PathType Leaf)){continue}
    $earlierLock=[IO.File]::ReadAllText($earlierManifest) | ConvertFrom-Json -AsHashtable
    foreach($skillId in $earlierLock.Keys){
        # 받지 못한 스킬의 항목에는 파일 목록이 없다.
        if($earlierLock[$skillId].files -isnot [Collections.IDictionary]){continue}
        foreach($entry in @($earlierLock[$skillId].files.GetEnumerator())){
            if(!$delivered.Contains("$skillId/$($entry.Key)")){$delivered["$skillId/$($entry.Key)"]=[Collections.Generic.List[string]]::new()}
            $delivered["$skillId/$($entry.Key)"].Add($entry.Value)
        }
    }
}
$homes=@{}
foreach($folder in Get-ChildItem -LiteralPath $OrcaBots -Directory -Force){
    if(($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !(Test-Path -LiteralPath (Join-Path $folder.FullName 'bot.json'))){continue}
    $meta=Read-JsonFile (Join-Path $folder.FullName 'bot.json')
    if($meta.id -cnotin $selected.Values.id){continue}
    if($homes.ContainsKey($meta.id)){throw 'Multiple Orca homes claim the selected bot ID'}
    $homes[$meta.id]=$folder.FullName
}
if($homes.Count -ne $names.Count){throw 'A selected bot has no verified local home'}
foreach($role in $names.Keys){
    Confirm-PlainTree $homes[$selected[$role].id]
}
foreach($role in $names.Keys){
    $tool=$toolBindings[$role].name
    $registry=Invoke-Orca @('bot','tools','--bot',$selected[$role].id)
    $toolNames=@('agent-one','agent-one-ot','agent-one-library')
    $own=@($registry.own | Where-Object name -CIn $toolNames)
    $inherited=@($registry.inherited | Where-Object name -CIn $toolNames)
    if($inherited.Count -or @($own | Where-Object name -CNE $tool).Count){
        throw "An Agent-One MCP is exposed outside its dedicated Orca role $role"
    }
    if(!$tool){continue}
    $mode=$toolBindings[$role].mode
    $binding=$own
    if($binding -and (Test-LegacyLauncher $binding $mode)){
        # 예전 실행기를 지우고 아래에서 설치판의 표준 연결로 다시 등록한다. 등록이 실패하면 예전 연결을 되돌린다.
        $null=Invoke-Orca @('bot','tools','rm',$tool,'--bot',$selected[$role].id)
        $legacy=$binding.detail
        $binding=$null
    } else {$legacy=$null}
    if($binding){
        try {Confirm-ToolBinding $binding $mode $selected[$role].id}
        catch {if(!$Reconcile){throw}; $kept.Add('tool '+$tool+': '+$_.Exception.Message)}
    }
    if(!$binding){
        $shellPath=if($bootstrapLaunch){$windowsShell}else{$pwsh}
        $commandArgs=@($shellPath,$bootstrap,$Manager,$Root,$NodePath,$OrcaPath,$ConfigPath)
        if($commandArgs -match '["\x00-\x1f]'){throw 'Unsupported character in a local tool command path'}
        $managerArgs=if($bootstrapLaunch){'"'+$bootstrap+'" -Manager "'+$Manager+'"'}else{'"'+$Manager+'"'}
        $command='"'+$shellPath+'" -NoProfile -NonInteractive -File '+$managerArgs+' -Action Operate -Root "'+$Root+
            '" -NodePath "'+$NodePath+'" -OrcaPath "'+$OrcaPath+'" -ConfigPath "'+$ConfigPath+'" -Mode '+$mode
        try {
            $null=Invoke-Orca @('bot','tools','add',$command,'--name',$tool,'--bot',$selected[$role].id)
            Confirm-ToolBinding (Get-ToolBinding $selected[$role] $tool) $mode $selected[$role].id
        } catch {
            if($legacy -and !(Get-ToolBinding $selected[$role] $tool)){
                $null=Invoke-Orca @('bot','tools','add',$legacy,'--name',$tool,'--bot',$selected[$role].id)
            }
            throw
        }
        if($legacy){$migrated.Add('tool '+$tool+': replaced the local launcher with the installed binding')}
    }
}

$results=foreach($role in $names.Keys){
    $bot=$selected[$role]
    $botHome=$homes[$bot.id]
    $template=Join-Path $release ('profiles/roles/'+$role+'/SOUL.template.md')
    $text=[IO.File]::ReadAllText((Confirm-PlainPath $template $false).FullName)
    $text=$text -replace '(?m)^# [^\r\n]+',('# '+$bot.name) -replace '(?m)^역할 ID: [^\r\n]+',('Agent-One 역할 ID: '+$role)
    $text+=[Environment]::NewLine+'## Agent-One 역할 스킬 실행 조건'+[Environment]::NewLine+
        '아래 목록의 고정 카탈로그 스킬은 해당 조건과 권한이 모두 충족된 경우에만 사용한다. 연결·라이선스·런타임이 필요한 외부 기능은 준비 여부를 확인한다. 이 지침과 스킬 원전이 충돌하면 프로젝트의 승인·독립성·자료 범위를 우선한다.'+[Environment]::NewLine
    foreach($skill in $roles[$role].skills){
        $text+='- '+$skill.source+' — '+$skill.when
        if($skill.mode){$text+=' ('+$skill.mode+')'}
        $text+=[Environment]::NewLine
    }
    if($role -eq 'secretary'){
        $text+=[Environment]::NewLine+'Agent-One의 목표 제출·수락·검색은 봇 전용 agent-one 도구를 사용한다. 현재 승인된 개인 라이브러리 ID는 '+$config.libraryId+
            ' 이다. 검색 결과는 영수증과 반환된 정확한 판본을 근거로 보고한다.'+[Environment]::NewLine
        if($toolBindings.wiki){
            $text+='간단한 검색은 직접 처리하고, 여러 판본이나 상충 출처를 비교해야 하면 '+$names.wiki+
                '에 라이브러리 ID와 질의를 전달한다. 판본·근거·한계와 원문 링크를 돌려받아 보고한다.'+[Environment]::NewLine
        }
        if($libraryUpgrade -and $config.checkpointCapture -ne $false){
            $text+='승인된 프로젝트에서 결정 확정과 중간 판본 수신 시, 다음 단계로 넘어가기 전에 허용된 요약·파일만 checkpoint로 보관한다. 같은 사건의 재시도에는 동일 ID를 사용하고 held 상태는 replay_checkpoint로 이어간다. 시험 로그 원문이나 다른 앱 자료는 자동 첨부하지 않는다.'+[Environment]::NewLine
        }
    } elseif($role -eq 'ot'){
        $text+=[Environment]::NewLine+'독립 판정은 봇 전용 agent-one-ot 도구를 사용한다. 생산자와 다른 봇으로 현재 후보와 원본을 검토하고 독립 판정 근거를 기록한다.'+[Environment]::NewLine
    } elseif($role -eq 'wiki'){
        $wikiSearch='현재 프로젝트 원본 검색은 BISEO를 통해 조회한다.'
        if($toolBindings.wiki){$wikiSearch='비서가 위임한 판본 비교는 agent-one-library에서 검색하고 고정 원문을 읽어 검토한다. 승인된 라이브러리 ID는 '+$config.libraryId+' 이다.'}
        $text+=[Environment]::NewLine+$wikiSearch+' 반환된 정확한 판본·원문 링크와 자료의 한계를 비서에게 보고한다.'+[Environment]::NewLine
    }
    if($role -in @('software_pm','ui_ux_pm','audit_pm','quant_pm')){
        $workerLauncher=Join-Path $release 'packages/orca-adapter/named-worker.mjs'
        if(Test-Path -LiteralPath $workerLauncher -PathType Leaf){
            $verifiedWorker=(Confirm-PlainPath $workerLauncher $false).FullName
            $text+=[Environment]::NewLine+'공용 워커 실행기의 절대 경로는 '+$verifiedWorker+' 이다.'+[Environment]::NewLine
        }
    }
    $soul=Join-Path $botHome 'SOUL.md'
    $soulState=Set-SetupSoul $soul $role $text $sessionPolicy
    $waitPolicy=$null
    $unprepared=[Collections.Generic.List[string]]::new()
    $hook=Join-Path $release 'packages/runtime/orca-wait-command-hook.mjs'
    if($role -in @('secretary','ot','wiki','technical_research') -and (Test-Path -LiteralPath $hook -PathType Leaf)){
        $hookArgs=@('--install')
        if([IO.File]::ReadAllText($hook).Contains('--provider=all')){$hookArgs+='--provider=all'}
        elseif($bot.agent -cne 'codex'){throw "Install a release that protects $($bot.agent) bots before using one for $role"}
        $hookArgs+=$botHome
        if($role -eq 'secretary'){
            $hookArgs+=@($installed.active,$Manager,$Root,$ConfigPath,$OrcaPath,$pwsh)
        }
        $policy=& $NodePath $hook @hookArgs | ConvertFrom-Json
        $waitPolicy=$policy.state
        if($policy.providers){
            # Only the provider this bot runs on now must be ready. Report the others.
            foreach($entry in $policy.providers){if($entry.state -cne 'installed'){$unprepared.Add($entry.provider+' hook: '+$entry.reason)}}
            $own=$policy.providers | Where-Object provider -CEQ $bot.agent
            if($own){$waitPolicy=$own.state}
        }
        if($waitPolicy -ne 'installed'){throw ('Agent-One secretary waiting policy could not be installed. '+($unprepared -join '; '))}
    }

    # 시험과 빌드를 돌리는 담당 봇은 무거운 명령을 PC 전체에서 차례로 시작한다. 실패해도 설치는 이어간다.
    $gate=Join-Path $release 'packages/runtime/heavy-command-gate.mjs'
    if($role -in @('software_pm','ui_ux_pm','audit_pm','quant_pm','ot') -and (Test-Path -LiteralPath $gate -PathType Leaf)){
        foreach($entry in (& $NodePath $gate --install $botHome | ConvertFrom-Json).providers){
            if($entry.state -cne 'installed'){$unprepared.Add($entry.provider+' heavy command gate: '+$entry.reason)}
        }
    }

    # 팀원 파일은 비서 봇의 등급표를 쓰고, 소유자가 고친 파일은 유지한다.
    $team=@()
    $teamBuilder=Join-Path $release 'packages/profile-binding/team-agents.mts'
    if(Test-Path -LiteralPath $teamBuilder -PathType Leaf){
        $teamArgs=@()
        $tierFile=Join-Path $homes[$selected.secretary.id] 'guides/providers.json'
        if(Test-Path -LiteralPath $tierFile -PathType Leaf){$teamArgs+='--tiers='+(Confirm-PlainPath $tierFile $false).FullName}
        # 사용자가 고친 SOUL에는 팀 운영 절을 표시 구간으로 덧붙인다.
        $teamSync=Join-Path $release 'packages/profile-binding/team-sync.mts'
        if(Test-Path -LiteralPath $teamSync -PathType Leaf){
            $soulBackups='--backups='+(Join-Path (Split-Path -Parent $ConfigPath) 'soul-backups')
            $built=& $NodePath $teamSync @teamArgs $soulBackups $release ($botHome+'='+$role) | ConvertFrom-Json
            if($LASTEXITCODE -ne 0 -or $null -eq $built){throw "Could not prepare the team agents for $role"}
            $team=@($built.bots[0].team)
        } else {
            $built=& $NodePath $teamBuilder @teamArgs $botHome $role | ConvertFrom-Json
            if($LASTEXITCODE -ne 0 -or $null -eq $built){throw "Could not prepare the team agents for $role"}
            $team=@($built.agents)
        }
    }

    $tool=$toolBindings[$role].name
    $available=[Collections.Generic.List[string]]::new()
    $unavailable=[Collections.Generic.List[string]]::new()
    foreach($skill in $roles[$role].skills){
        $id=$skill.source
        $ownerEdited=$false
        $pin=$lock[$id]
        if($id -cnotmatch '^[a-z0-9][a-z0-9-]+$' -or !$catalog.Contains($id) -or $pin.state -ne 'staged' -or
           $pin.revision -cne $catalog[$id].revision -or !$pin.files.Contains('SKILL.md')){
            $unavailable.Add($id)
            continue
        }
        $source=Join-Path $SkillStage $id
        $destination=Join-Path $botHome ('skills/'+$id)
        Confirm-PlainTree $source
        foreach($file in $pin.files.Keys){
            $from=Resolve-PackageFile $source $file
            $null=Confirm-PlainPath $from $false
            if($pin.files[$file] -cnotmatch '^[a-f0-9]{64}$' -or (Hash-File $from) -cne $pin.files[$file]){
                throw "The prepared $id bytes differ from the reviewed manifest"
            }
            if(Get-Item -LiteralPath (Join-Path $destination $file) -Force -ErrorAction SilentlyContinue){
                $to=Resolve-PackageFile $destination $file
                $current=Hash-File (Confirm-PlainPath $to $false).FullName
                # 앞선 설치판이 넣은 판본이면 새 고정 판본으로 바꾼다. 소유자가 고친 파일만 막는다.
                if($current -ne $pin.files[$file] -and $current -cnotin $delivered["$id/$file"]){
                    if(!$Reconcile){throw "The bot already has different bytes at the $id skill path"}
                    $ownerEdited=$true
                }
            }
        }
        if($ownerEdited){
            $kept.Add('skill '+$id+' on '+$role+': owner edited files are kept')
            $available.Add($id)
            continue
        }
        foreach($file in $pin.files.Keys){
            $to=Resolve-PackageFile $destination $file -CreateParent
            Set-VerifiedFile $to ([IO.File]::ReadAllBytes((Join-Path $source $file)))
        }
        # Prepare every provider so that changing the bot's agent in Orca needs no new setup.
        $ownFolder=if($roleAgents[$bot.agent]){$roleAgents[$bot.agent]}else{'.agents/skills'}
        foreach($agentFolder in @($roleAgents.Values | Sort-Object -Unique)){
            try {
                $discovery=Join-Path $botHome $agentFolder
                # Orca가 Claude 봇을 만들 때 이 폴더를 봇의 skills 폴더로 잇는 연결로 만든다. 그러면 스킬은 이미 보이므로 따로 잇지 않고 내용만 확인한다.
                $orcaLink=Get-Item -LiteralPath $discovery -Force -ErrorAction SilentlyContinue
                if($orcaLink.LinkType -eq 'Junction' -and [IO.Path]::GetFullPath([string]$orcaLink.Target).TrimEnd('\') -ieq [IO.Path]::GetFullPath((Join-Path $botHome 'skills')).TrimEnd('\')){
                    Confirm-PlainTree (Split-Path -Parent $discovery)
                    if((Hash-File (Join-Path $destination 'SKILL.md')) -cne $pin.files['SKILL.md']){throw "The Orca discovery path for $id points elsewhere"}
                    continue
                }
                Confirm-PlainTree $discovery -Create
                $link=Join-Path $discovery $id
                if(!(Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue)){
                    $null=New-Item -Path $link -ItemType Junction -Target $destination
                }
                $linkInfo=Get-Item -LiteralPath $link -Force
                if($linkInfo.LinkType -ne 'Junction' -or $linkInfo.Target -ine $destination -or
                    (Hash-File (Join-Path $link 'SKILL.md')) -cne $pin.files['SKILL.md']){
                    throw "The Orca discovery path for $id points elsewhere"
                }
            } catch {
                # The owner's files for a provider this bot does not run on are kept and reported.
                if($agentFolder -ceq $ownFolder){throw}
                $unprepared.Add($agentFolder+'/'+$id+': '+$_.Exception.Message)
            }
        }
        $available.Add($id)
    }
    [pscustomobject]@{role=$role;bot=$bot.name;provider=$bot.agent;instructions=$soulState.instructions;ownTool=$tool;waitPolicy=$waitPolicy;
        sessionPolicy=$soulState.sessionPolicy;team=$team;
        skills=$available.ToArray();unavailableSkills=$unavailable.ToArray()
        unpreparedProviders=$unprepared.ToArray()}
}
$readiness=[ordered]@{report='verified'; producerMcp='pending'; evaluatorMcp='pending'; librarianMcp='disabled'; viewer='pending'}
$status='skills_pending'
if(!$results.unavailableSkills){
    $producerTools=@('submit','replay_archive','search','evidence','finish')
    $evaluatorTools=@('inspect','evidence','ot')
    if(Test-Path -LiteralPath (Join-Path $release 'packages/runtime/assignments.mjs') -PathType Leaf){
        $producerTools+=@('register_goal','register_chat_goal','goal_status','assign_role','assign_rework',
            'wait_role','collect_role','replace_candidate','propose_experience','withdraw_experience')
        $mcpText=[IO.File]::ReadAllText((Join-Path $release 'packages/runtime/mcp.mjs'))
        if($mcpText -match '(?m)^\s*reassign_role:'){ $producerTools+='reassign_role' }
        if($mcpText -match '(?m)^\s*link_followup:'){ $producerTools+='link_followup' }
        if($mcpText -match '(?m)^\s*list_experiences:'){ $producerTools+='list_experiences' }
        if(Test-Path -LiteralPath (Join-Path $release 'packages/runtime/item-progress.mjs') -PathType Leaf){
            $producerTools+=@('advance_item','item_progress','resume_item_wait')
            if($mcpText -match '(?m)^\s*bind_formal_item:'){
                $producerTools+=@('bind_formal_item','complete_formal_item')
            }
        }
        if($mcpText -match '(?m)^\s*read_project_progress:'){
            $producerTools+=@('read_project_progress','record_project_progress')
            $evaluatorTools+='read_project_progress'
        }
        $evaluatorTools+='verify_experience'
        # 판본의 mcp.mjs가 역할에 주는 도구를 모두 기대 목록에 넣는다. 손으로 적은 목록이 판본보다 늦으면 새 도구 하나로 맞춤이 매번 실패했다.
        foreach($declared in [regex]::Matches($mcpText,'(?m)^\s*([a-z_]+):\["(producer|evaluator|both)"')){
            $name=$declared.Groups[1].Value
            $owner=$declared.Groups[2].Value
            # 체크포인트 도구는 아래에서 체크포인트 수집이 켜졌을 때만 넣는다.
            if($name -cin @('checkpoint','replay_checkpoint')){continue}
            if($owner -cne 'evaluator' -and $producerTools -cnotcontains $name){$producerTools+=$name}
            if($owner -cne 'producer' -and $evaluatorTools -cnotcontains $name){$evaluatorTools+=$name}
        }
        if(!$config.Contains('roleProfiles')){
            $config.roleProfiles=@(foreach($result in $results){
                $bot=$selected[$result.role]
                $skills=@{}
                foreach($skill in $result.skills){
                    $source=Join-Path $homes[$bot.id] ('skills/'+$skill+'/SKILL.md')
                    $skills[$skill]=@{path=$source;sha256=(Hash-File $source)}
                }
                @{
                    ownerId=$config.ownerId;roleId=$result.role;botId=$bot.id;displayName=$bot.name
                    provider=$bot.agent;model='default';effort='default';memoryRef=('native:'+ $bot.id)
                    projectRevision=$installed.handoff.coreCommit;permissionRef=$config.projectId;skills=$skills
                }
            })
            Write-PrivateConfig $config $true
        } else {
            # A bot's agent is changed in Orca. Follow it only after its skills and hooks are installed above.
            $switched=@($config.roleProfiles | Where-Object {
                $selected[$_.roleId].agent -cin $roleAgents.Keys -and $_.provider -cne $selected[$_.roleId].agent})
            foreach($entry in $switched){
                $entry.provider=$selected[$entry.roleId].agent
                $entry.model='default'
                $entry.effort='default'
            }
            # 새로 설치한 것과 같게, 역할에 새로 들어온 스킬과 판본이 바뀐 스킬을 역할 항목에 맞춘다.
            $skillChanges=0
            foreach($result in $results){
                $entry=@($config.roleProfiles | Where-Object roleId -CEQ $result.role)[0]
                if(!$entry){continue}
                if($entry.skills -isnot [Collections.IDictionary]){$entry.skills=@{}}
                foreach($skill in $result.skills){
                    $source=Join-Path $homes[$selected[$result.role].id] ('skills/'+$skill+'/SKILL.md')
                    $hash=Hash-File $source
                    if($hash -cne $lock[$skill].files['SKILL.md']){continue}
                    if(!$entry.skills.Contains($skill) -or $entry.skills[$skill].sha256 -cne $hash){
                        $entry.skills[$skill]=@{path=$source;sha256=$hash}
                        $skillChanges++
                    }
                }
            }
            if($switched.Count -or $skillChanges){Write-PrivateConfig $config $true}
        }
    }
    if($libraryUpgrade -and $config.checkpointCapture -ne $false){$producerTools+=@('checkpoint','replay_checkpoint')}
    $librarianTools=@('search','read_original')
    if($mcpText -match '(?m)^\s*wiki_write:'){$librarianTools+=@('wiki_list','wiki_read','wiki_write')}
    foreach($check in @(@('producer',$producerTools),@('evaluator',$evaluatorTools))){
        if($Reconcile -and !$mcpLaunchers.ContainsKey($check[0])){$kept.Add('mcp '+$check[0]+': not checked, kept binding');continue}
        Test-SetupMcp $check[0] $check[1]
    }
    if($toolBindings.wiki -and $Reconcile -and !$mcpLaunchers.ContainsKey('librarian')){
        $kept.Add('mcp librarian: not checked, kept binding')
        $readiness.librarianMcp='kept'
    } elseif($toolBindings.wiki){
        Test-SetupMcp 'librarian' $librarianTools
        $readiness.librarianMcp='verified'
    }
    $readiness.producerMcp='verified'
    $readiness.evaluatorMcp='verified'
    $status='waiting_for_viewer_verification'
    if($PortResolver -or $VerifyViewer -or $ViewerPassword){
        if($PortResolver){
            $port=Start-SetupViewer $PortResolver
            Confirm-SetupServe $config $port
        }
        Test-SetupViewer $config
        $readiness.viewer='verified'
        $status='ready'
    }
}
$recents=Join-Path $release 'packages/orca-adapter/codex-recents.mjs'
$codexRecents=@{state='preview_unavailable'}
if(!$CodexPath){
    $CodexPath=(Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if(!$CodexPath -and $env:APPDATA){
        $arch=[Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
        $triple=@{x64='x86_64-pc-windows-msvc';arm64='aarch64-pc-windows-msvc'}[$arch]
        if($triple){
            $npm=Join-Path $env:APPDATA 'npm/node_modules/@openai/codex'
            $relative="vendor/$triple/codex/codex.exe"
            $CodexPath=@((Join-Path $npm "node_modules/@openai/codex-win32-$arch/$relative"),(Join-Path $npm $relative)) |
                Where-Object {Test-Path -LiteralPath $_ -PathType Leaf} | Select-Object -First 1
        }
    }
}
if($sessionPolicy -and (Test-Path -LiteralPath $recents -PathType Leaf)){
    # Import only the read-only entry point. Older packages have a mutating CLI.
    $previewScript=@'
import {pathToFileURL} from 'node:url';
const [helper,executable,...homes]=process.argv.slice(1);
const {runCodexRecentsPreview}=await import(pathToFileURL(helper));
const result=typeof runCodexRecentsPreview !== 'function' ? {state:'preview_unavailable'}
    : executable === '--unavailable' ? {state:'codex_unavailable'}
    : await runCodexRecentsPreview({executable,botHomes:new Set(homes)});
console.log(JSON.stringify(result));
'@
    try {
        $botHomes=@($homes.Values)
        $executable=if($CodexPath){$CodexPath}else{'--unavailable'}
        $codexRecents=& $NodePath --input-type=module -e $previewScript -- $recents $executable @botHomes | ConvertFrom-Json
        if($LASTEXITCODE -ne 0 -or !$codexRecents.state){$codexRecents=@{state='unconfirmed'}}
    } catch {$codexRecents=@{state='unconfirmed'}}
}
if($results.instructions -ccontains 'preserved_custom'){$status='waiting_for_role_instructions_review'}
[pscustomobject]@{status=$status;active=$installed.active;doctor=$doctor;readiness=$readiness;roles=@($results);codexRecents=$codexRecents;kept=@($kept);migrated=@($migrated)} | ConvertTo-Json -Depth 8 -Compress
