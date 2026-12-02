# 격리된 설치본과 가짜 Orca로 첫 설정·재실행·스킬 무결성을 확인한다.
#Requires -Version 7
param([Parameter(Mandatory)][string]$NodePath)
$ErrorActionPreference='Stop'
$scratch=[IO.Directory]::CreateTempSubdirectory('agent-one-setup-')
$repo=(Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$setup=Join-Path $repo 'platform/windows/setup.ps1'
$source=Join-Path $scratch.FullName 'source'
$entry='platform/windows/operate.mjs'
$package=Join-Path $scratch.FullName 'package'
$orca=Join-Path $scratch.FullName 'orca.ps1'
$runtime=Join-Path $scratch.FullName '설치'
$config=Join-Path $scratch.FullName '비공개/config.json'
$ownerInputs=Join-Path $scratch.FullName 'owner.json'
$bots=Join-Path $scratch.FullName 'bots'
$stage=Join-Path $scratch.FullName 'staging'
$names=[ordered]@{
    secretary='Agent-One BISEO'; software_pm='Agent-One 개발 PM'; ui_ux_pm='Agent-One UI·UX PM'
    audit_pm='Agent-One 감수·검증·감사 PM'; quant_pm='Agent-One 퀀트·모델 PM'; ot='Agent-One 독립 OT'
    wiki='Agent-One 도서관'; technical_research='Agent-One 기술조사'
}

function Write-Text([string]$File,[string]$Text){
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $File))
    [IO.File]::WriteAllText($File,$Text)
}
try {
    Write-Text (Join-Path $source $entry) 'console.log(JSON.stringify({orca:"reachable",smb:"matched",reportInbox:"readable"}));'
    $catalog=@{tdd=@{revision=('a'*40)}}
    Write-Text (Join-Path $source 'skills/catalog/sources.json') ($catalog | ConvertTo-Json -Depth 4)
    $roles=[ordered]@{}
    $botList=@()
    foreach($role in $names.Keys){
        $roles[$role]=@{skills=@(@{source='tdd';when='합성 설정 시험'})}
        $botList+=@{id='bot_'+$role;name=$names[$role];agent='codex';paused=$false}
        Write-Text (Join-Path $source ('profiles/roles/'+$role+'/SOUL.template.md')) '# 합성 지침'
        Write-Text (Join-Path $bots ($role+'/bot.json')) ($botList[-1] | ConvertTo-Json)
        Write-Text (Join-Path $bots ($role+'/SOUL.md')) '# 이전 지침'
    }
    $listFile=Join-Path $scratch.FullName 'bot-list.json'
    Write-Text $listFile (ConvertTo-Json -InputObject $botList[0..6] -Depth 4)
    Write-Text (Join-Path $source 'profiles/roles.json') ($roles | ConvertTo-Json -Depth 6)
    Write-Text $orca @'
# 운영과 격리된 로컬 봇·도구 응답을 보관한다.
$ErrorActionPreference='Stop'
if($args[0] -eq '--version'){'1.0.0';exit 0}
$list=Get-Content (Join-Path $PSScriptRoot 'bot-list.json') -Raw | ConvertFrom-Json -AsHashtable
if(($args[0..1] -join ' ') -eq 'bot list'){
    @{ok=$true;result=@{bots=$list}} | ConvertTo-Json -Depth 4 -Compress
    exit 0
}
$selector=$args[[array]::IndexOf($args,'--bot')+1]
$path=Join-Path $PSScriptRoot ($selector+'.json')
if($args[2] -eq 'add'){
    if(Test-Path $path){throw 'Duplicate tool registration'}
    @{name=$args[5];detail=$args[3].Replace('"','');remote=$false} | ConvertTo-Json -Compress | Set-Content $path
}
$own=if(Test-Path $path){Get-Content $path -Raw | ConvertFrom-Json}
@{ok=$true;result=@{own=@($own)}} | ConvertTo-Json -Depth 4 -Compress
exit 0
'@
    Write-Text $ownerInputs '{"ownerId":"owner","projectId":"project","libraryId":"library","origin":"https://example.invalid","report":{"runId":"run_fixture"},"nas":{"uncRoot":"unused"},"viewer":{"login":"fixture"}}'
    $skill=Join-Path $stage 'tdd/SKILL.md'
    Write-Text $skill (@('---','name: tdd','description: 합성 스킬','---') -join [Environment]::NewLine)
    $fingerprint=(Get-FileHash $skill).Hash.ToLowerInvariant()
    Write-Text (Join-Path $stage 'manifest.json') (@{tdd=@{state='staged';revision=('a'*40);files=@{'SKILL.md'=$fingerprint}}} | ConvertTo-Json -Depth 5)
    $fileList=@(Get-ChildItem -LiteralPath $source -Recurse -File | ForEach-Object {
        [IO.Path]::GetRelativePath($source,$_.FullName).Replace('\','/')
    })
    $pack=@{Source=$source;Output=$package;Entrypoint=$entry;Files=$fileList;CoreCommit=('b'*40);
        ContractRef='fixture:setup';NodeVersion=((& $NodePath --version).TrimStart('v'));OrcaVersion='1.0.0'}
    $candidate=& (Join-Path $repo 'platform/windows/package-release.ps1') @pack | ConvertFrom-Json
    $options=@{Root=$runtime;ConfigPath=$config;OrcaBots=$bots;OrcaPath=$orca;NodePath=$NodePath;SkillStage=$stage}
    $waiting=& $setup @options -Package $package -ManifestSha256 $candidate.manifestSha256 | ConvertFrom-Json
    if($waiting.status -ne 'waiting_for_bots' -or $waiting.roles[0] -ne 'technical_research'){throw 'Missing bot was not reported'}
    Write-Text $listFile (ConvertTo-Json -InputObject $botList -Depth 4)
    $waiting=& $setup @options | ConvertFrom-Json
    if($waiting.status -ne 'waiting_for_private_config'){throw 'Missing private configuration was not reported'}
    $first=& $setup @options -OwnerSettings $ownerInputs | ConvertFrom-Json
    $second=& $setup @options | ConvertFrom-Json
    if($first.status -ne 'roles_configured' -or $second.status -ne 'roles_configured' -or $second.roles.Count -ne 8 -or
        @($second.roles.ownTool | Where-Object {$_}).Count -ne 2 -or @($second.roles.skills).Count -ne 8){
        throw 'Role installation or repeat setup differs'
    }
    $configured=Get-Content -LiteralPath $config -Raw | ConvertFrom-Json
    if($configured.producerId -ne 'bot_secretary' -or $configured.evaluatorId -ne 'bot_ot'){throw 'Private role bindings differ'}
    [IO.File]::AppendAllText($skill,'tampered')
    $refused=$false
    try {$null=& $setup @options} catch {$refused=$_.Exception.Message -like '*bytes differ*'}
    if(!$refused){throw 'A changed staged skill was accepted'}
} finally {
    $resolved=(Resolve-Path -LiteralPath $scratch.FullName).Path
    if($resolved -ne $scratch.FullName -or (Split-Path -Parent $resolved) -ne ([IO.Path]::GetTempPath().TrimEnd('\'))){
        throw 'Refusing to remove files outside the dedicated setup fixture'
    }
    foreach($role in $names.Keys){
        $junction=Join-Path $bots ($role+'/.agents/skills/tdd')
        $link=Get-Item -LiteralPath $junction -Force -ErrorAction SilentlyContinue
        if($link){
            if($link.LinkType -ne 'Junction' -or $link.Target -ine (Join-Path $bots ($role+'/skills/tdd'))){
                throw 'Unexpected junction in the setup fixture'
            }
            [IO.Directory]::Delete($junction,$false)
        }
    }
    $scratch.Delete($true)
}
[pscustomobject]@{roles=8;tools=2;repeat=$true;tamperRejected=$true;ownerConfigGenerated=$true;fixtureReclaimed=$true} | ConvertTo-Json -Compress
