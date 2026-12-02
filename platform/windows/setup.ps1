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
    [string]$OrcaBots=(Join-Path $HOME '.orca/bots'),
    [string]$Manager=(Join-Path $PSScriptRoot 'manage.ps1'),
    [hashtable]$BotNames=@{},
    [string]$OwnerSettings
)
$ErrorActionPreference='Stop'
if(!$IsWindows){throw 'Windows is required'}
. (Join-Path $PSScriptRoot 'release-files.ps1')
$pwsh=(Get-Process -Id $PID).Path
$Root=[IO.Path]::GetFullPath($Root)
$ConfigPath=[IO.Path]::GetFullPath($ConfigPath)
$Manager=[IO.Path]::GetFullPath($Manager)

function Invoke-Manager([string[]]$Arguments){
    $result=& $pwsh -NoProfile -NonInteractive -File $Manager -Root $Root -NodePath $NodePath -OrcaPath $OrcaPath @Arguments
    if($LASTEXITCODE -ne 0){throw 'Agent-One Windows manager failed'}
    $result | ConvertFrom-Json
}
function Invoke-Orca([string[]]$Arguments){
    $output=& $OrcaPath @Arguments --environment local --json
    if($LASTEXITCODE -ne 0){throw 'Orca rejected a local setup operation'}
    $reply=$output | ConvertFrom-Json
    if(!$reply.ok){throw 'Orca rejected a local setup operation'}
    $reply.result
}
function Read-JsonFile([string]$Path){
    $null=Confirm-PlainPath $Path $false
    [IO.File]::ReadAllText($Path) | ConvertFrom-Json -AsHashtable
}
function Initialize-PrivateConfig($Bindings){
    $inputs=Read-JsonFile $OwnerSettings
    if(!$inputs.ownerId -or !$inputs.projectId -or !$inputs.libraryId -or !$inputs.origin -or
        !$inputs.nas -or !$inputs.report -or !$inputs.viewer){throw 'The owner setup inputs are incomplete'}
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
        report=$inputs.report; nas=$inputs.nas; viewer=$inputs.viewer
    }
    $temporary=Join-Path $folder ('.agent-one-'+[guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllText($temporary,($written | ConvertTo-Json -Depth 6))
        $fileAcl=Get-Acl -LiteralPath $temporary
        $fileAcl.SetOwner($owner)
        Set-Acl -LiteralPath $temporary -AclObject $fileAcl
        [IO.File]::Move($temporary,$ConfigPath,$false)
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
function Confirm-ToolBinding($Binding,[string]$Mode){
    $suffix=' -NoProfile -NonInteractive -File '+$Manager+' -Action Operate -Root '+$Root+
        ' -NodePath '+$NodePath+' -OrcaPath '+$OrcaPath+' -ConfigPath '+$ConfigPath+' -Mode '+$Mode
    if(@($Binding).Count -ne 1 -or $Binding.remote -or !$Binding.detail.EndsWith($suffix,[StringComparison]::OrdinalIgnoreCase)){
        throw "The existing Orca $Mode tool differs from the Agent-One binding"
    }
    $launcher=$Binding.detail.Substring(0,$Binding.detail.Length-$suffix.Length)
    if(![IO.Path]::IsPathFullyQualified($launcher) -or [IO.Path]::GetFileName($launcher) -ine 'pwsh.exe'){
        throw 'The existing Agent-One tool does not use a local PowerShell executable'
    }
    $null=Confirm-PlainPath $launcher $false
}

if($Package -or $ManifestSha256){
    if(!$Package -or !$ManifestSha256){throw 'Provide the verified package and its manifest digest together'}
    $null=Invoke-Manager @('-Action','Install','-Package',$Package,'-ManifestSha256',$ManifestSha256)
}
$installed=Invoke-Manager @('-Action','Diagnose')
$release=Join-Path $Root ('releases/'+$installed.active)
$roles=Read-JsonFile (Join-Path $release 'profiles/roles.json')
$catalog=Read-JsonFile (Join-Path $release 'skills/catalog/sources.json')
$names=[ordered]@{
    secretary='Agent-One BISEO'; software_pm='Agent-One 개발 PM'; ui_ux_pm='Agent-One UI·UX PM'
    audit_pm='Agent-One 감수·검증·감사 PM'; quant_pm='Agent-One 퀀트·모델 PM'; ot='Agent-One 독립 OT'
    wiki='Agent-One 도서관'; technical_research='Agent-One 기술조사'
}
foreach($role in $BotNames.Keys){
    if(!$names.Contains($role)){throw 'Unknown Agent-One role in the bot name mapping'}
    $names[$role]=$BotNames[$role]
}
$bots=(Invoke-Orca @('bot','list')).bots
$selected=@{}
foreach($role in $names.Keys){
    $matches=@($bots | Where-Object {$_.name -ceq $names[$role] -and !$_.paused})
    if($matches.Count -gt 1){throw "Ambiguous Orca bot for $role"}
    if($matches.Count -eq 1){$selected[$role]=$matches[0]}
}
$missing=@($names.Keys | Where-Object {!$selected.ContainsKey($_)})
if($missing.Count){
    [pscustomobject]@{status='waiting_for_bots'; roles=$missing} | ConvertTo-Json -Compress
    return
}
if(@($selected.Values.id | Sort-Object -Unique).Count -ne $names.Count){throw 'Each role needs a different local bot'}
if(!(Test-Path -LiteralPath $ConfigPath -PathType Leaf)){
    if(!$OwnerSettings){
        [pscustomobject]@{status='waiting_for_private_config'} | ConvertTo-Json -Compress
        return
    }
    Initialize-PrivateConfig $selected
}
$doctor=Invoke-Manager @('-Action','Operate','-Mode','doctor','-ConfigPath',$ConfigPath)
$config=Read-JsonFile $ConfigPath
if($config.producerId -cne $selected.secretary.id -or $config.evaluatorId -cne $selected.ot.id){
    throw 'The selected BISEO and OT IDs must match the verified private configuration'
}

Confirm-PlainTree $OrcaBots
if(!$SkillStage){
    $SkillStage=Join-Path (Split-Path -Parent $ConfigPath) ('skills-'+$installed.active)
}
if(!(Test-Path -LiteralPath $SkillStage)){
    Confirm-PlainTree (Split-Path -Parent $SkillStage)
    & $NodePath (Join-Path $PSScriptRoot 'stage-skills.mjs') $release $SkillStage
    if($LASTEXITCODE -ne 0){throw 'Could not prepare the pinned Agent-One skill sources'}
}
Confirm-PlainTree $SkillStage
$lock=Read-JsonFile (Join-Path $SkillStage 'manifest.json')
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
foreach($role in 'secretary','ot'){
    $tool=if($role -eq 'secretary'){'agent-one'}else{'agent-one-ot'}
    $mode=if($role -eq 'secretary'){'producer'}else{'evaluator'}
    $binding=Get-ToolBinding $selected[$role] $tool
    if($binding){Confirm-ToolBinding $binding $mode}
    if(!$binding){
        $commandArgs=@($pwsh,$Manager,$Root,$NodePath,$OrcaPath,$ConfigPath)
        if($commandArgs -match '["\x00-\x1f]'){throw 'Unsupported character in a local tool command path'}
        $command='"'+$pwsh+'" -NoProfile -NonInteractive -File "'+$Manager+'" -Action Operate -Root "'+$Root+
            '" -NodePath "'+$NodePath+'" -OrcaPath "'+$OrcaPath+'" -ConfigPath "'+$ConfigPath+'" -Mode '+$mode
        $null=Invoke-Orca @('bot','tools','add',$command,'--name',$tool,'--bot',$selected[$role].id)
        Confirm-ToolBinding (Get-ToolBinding $selected[$role] $tool) $mode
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
    } elseif($role -eq 'ot'){
        $text+=[Environment]::NewLine+'독립 판정은 봇 전용 agent-one-ot 도구를 사용한다. 생산자와 다른 봇으로 현재 후보와 원본을 검토하고 독립 판정 근거를 기록한다.'+[Environment]::NewLine
    } elseif($role -eq 'wiki'){
        $text+=[Environment]::NewLine+'Agent-One 보관·판본 검색이 필요한 경우 BISEO에 현재 프로젝트의 승인된 자료 범위로 조회를 위임한다. 반환된 원본과 영수증을 근거로 정리한다.'+[Environment]::NewLine
    }
    $soul=Join-Path $botHome 'SOUL.md'
    Set-VerifiedFile $soul ([Text.Encoding]::UTF8.GetBytes($text))

    $tool=if($role -eq 'secretary'){'agent-one'}elseif($role -eq 'ot'){'agent-one-ot'}else{$null}
    $available=[Collections.Generic.List[string]]::new()
    $unavailable=[Collections.Generic.List[string]]::new()
    foreach($skill in $roles[$role].skills){
        $id=$skill.source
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
                if((Hash-File (Confirm-PlainPath $to $false).FullName) -ne $pin.files[$file]){
                    throw "The bot already has different bytes at the $id skill path"
                }
            }
        }
        foreach($file in $pin.files.Keys){
            $to=Resolve-PackageFile $destination $file -CreateParent
            Set-VerifiedFile $to ([IO.File]::ReadAllBytes((Join-Path $source $file)))
        }
        $agentFolder=if($bot.agent -eq 'claude'){'.claude/skills'}else{'.agents/skills'}
        $discovery=Join-Path $botHome $agentFolder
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
        $available.Add($id)
    }
    [pscustomobject]@{role=$role;bot=$bot.name;instructions='verified';ownTool=$tool;
        skills=$available.ToArray();unavailableSkills=$unavailable.ToArray()}
}
$status=if($results.unavailableSkills){'skills_pending'}else{'roles_configured'}
[pscustomobject]@{status=$status;active=$installed.active;doctor=$doctor;roles=@($results)} | ConvertTo-Json -Depth 8 -Compress
