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
function Invoke-WebRequest {
    param([uri]$Uri,$Method,$TimeoutSec,$MaximumRedirection,[switch]$SkipHttpErrorCheck,$ErrorAction,$Headers)
    if($Uri.Host -eq '127.0.0.1' -and $Uri.AbsolutePath -ceq '/__agent_one_local_health'){
        if(!$env:AGENT_ONE_FIXTURE_LEGACY_VIEWER -or $Headers -or $MaximumRedirection -ne 0){throw 'Unexpected local viewer probe'}
        return @{StatusCode=200;Content='ready';Headers=@{}}
    }
    if($Uri.Host -ne 'example.invalid' -or $Method -ne 'Head' -or $MaximumRedirection -ne 0 -or !$SkipHttpErrorCheck){
        throw 'The viewer setup used a different transport'
    }
    if($Headers -or $Uri.AbsolutePath -cne '/agent-one-i02/__agent_one_viewer_owner'){throw 'Expected the viewer readiness route with Tailscale identity only'}
    if($env:AGENT_ONE_FIXTURE_DENY_VIEWER){return @{StatusCode=401;Headers=@{}}}
    if($env:AGENT_ONE_FIXTURE_WRONG_VIEWER){return @{StatusCode=404;Headers=@{'X-Content-Type-Options'='nosniff'}}}
    @{StatusCode=204;Headers=@{'X-Agent-One-Viewer'='windows-tailscale-owner-v1'}}
}
try {
    Write-Text (Join-Path $source $entry) @'
// 설정 시험에서 MCP 권한 목록과 진단의 출력을 보낸다.
import { readFileSync } from "node:fs";
const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const mode = process.argv[3];
const names = {
    producer: ["submit","replay_archive","search","evidence","finish","register_goal","register_chat_goal","goal_status",
        "assign_role","assign_rework","reassign_role","link_followup","wait_role","collect_role","replace_candidate","propose_experience","withdraw_experience","list_experiences",
        "advance_item","item_progress","resume_item_wait","bind_formal_item","complete_formal_item","read_project_progress","record_project_progress","nas_deploy_status"],
    evaluator: ["inspect","evidence","ot","verify_experience","read_project_progress"],
    librarian: ["search","read_original"],
};
if (config.checkpointCapture !== false) names.producer.push("checkpoint", "replay_checkpoint");
if (mode === "doctor") {
    console.log(JSON.stringify({orca:"reachable",smb:"matched",reportInbox:"readable"}));
} else {
    const requests = readFileSync(0,"utf8").trim().split(/\r?\n/).map(line=>JSON.parse(line));
    if (requests[0]?.method!=="initialize" || requests.at(-1)?.method!=="tools/list") throw Error("MCP input did not reach its role launcher");
    console.log(JSON.stringify({id:1,result:{serverInfo:{name:"agent-one"}}}));
    const tools = process.env.AGENT_ONE_FIXTURE_DENY_MCP ? [] : names[mode];
    console.log(JSON.stringify({id:2,result:{tools:tools.map(name => ({name}))}}));
}
'@
    Write-Text (Join-Path $source 'packages/library/checkpoints.mjs') '// 이 배포 시험의 체크포인트 지원 표식이다.'
    Write-Text (Join-Path $source 'packages/runtime/assignments.mjs') '// 이 배포 시험의 역할 배정 지원 표식이다.'
    Write-Text (Join-Path $source 'packages/runtime/item-progress.mjs') '// 이 배포 시험의 Item 전환 지원 표식이다.'
    Write-Text (Join-Path $source 'packages/runtime/mcp.mjs') "const tools = {`n  reassign_role: true,`n  link_followup: true,`n  list_experiences: true,`n  bind_formal_item: true,`n  read_project_progress: true,`n  nas_deploy_status:[`"producer`",`"판본에만 새로 생긴 도구`"],`n};"
    Copy-Item -LiteralPath (Join-Path $repo 'packages/runtime/orca-wait-command-hook.mjs') -Destination (Join-Path $source 'packages/runtime')
    Write-Text (Join-Path $source 'packages/profile-binding/team-agents.mts') ([IO.File]::ReadAllText((Join-Path $repo 'packages/profile-binding/team-agents.mts')))
    Write-Text (Join-Path $source 'packages/profile-binding/team-sync.mts') ([IO.File]::ReadAllText((Join-Path $repo 'packages/profile-binding/team-sync.mts')))
    Write-Text (Join-Path $source 'packages/profile-binding/skill-sync.mts') ([IO.File]::ReadAllText((Join-Path $repo 'packages/profile-binding/skill-sync.mts')))
    $catalog=@{tdd=@{revision=('a'*40)}}
    Write-Text (Join-Path $source 'skills/catalog/sources.json') ($catalog | ConvertTo-Json -Depth 4)
    $roles=[ordered]@{}
    $botList=@()
    foreach($role in $names.Keys){
        $roles[$role]=@{skills=@(@{source='tdd';when='합성 설정 시험'})}
        $agent=if($role -eq 'technical_research'){'claude'}else{'codex'}
        $botList+=@{id='bot_'+$role;name=$names[$role];agent=$agent;paused=$false}
        Write-Text (Join-Path $source ('profiles/roles/'+$role+'/SOUL.template.md')) '# 합성 지침'
        Write-Text (Join-Path $bots ($role+'/bot.json')) ($botList[-1] | ConvertTo-Json)
        if($role -ne 'ot'){Write-Text (Join-Path $bots ($role+'/SOUL.md')) '# 이전 지침'}
    }
    $listFile=Join-Path $scratch.FullName 'bot-list.json'
    Write-Text $listFile (ConvertTo-Json -InputObject $botList[0..6] -Depth 4)
    Write-Text (Join-Path $source 'profiles/roles.json') ($roles | ConvertTo-Json -Depth 6)
    $policy=[IO.File]::ReadAllText((Join-Path $repo 'profiles/orca-session-policy.md')).TrimEnd()
    Write-Text (Join-Path $source 'profiles/orca-session-policy.md') $policy
    $heading=($policy -split '\r?\n',2)[0]
    $customSoul=Join-Path $bots 'technical_research/SOUL.md'
    $customHeader=[string][char]0xFEFF+"# 로컬 지침`n$heading`n사용자 지정 규칙"
    Write-Text $customSoul $customHeader
    Write-Text (Join-Path $source 'packages/orca-adapter/codex-recents.mjs') @'
// This fixture checks the installed executable and never starts the app-server.
import assert from "node:assert/strict";
export function runCodexRecentsPreview({executable,botHomes}) {
    assert.equal(executable, process.execPath);
    assert.equal(botHomes.size, 8);
    return {state:"preview",unclassifiedArchives:2,idleSystemCandidates:3};
}
'@
    Write-Text $orca @'
# 운영과 격리된 로컬 봇·도구 응답을 보관한다.
$ErrorActionPreference='Stop'
if($args[0] -eq '--version'){'1.0.0';exit 0}
$list=Get-Content (Join-Path $PSScriptRoot 'bot-list.json') -Raw | ConvertFrom-Json -AsHashtable
if(($args[0..1] -join ' ') -eq 'bot list'){
    @{ok=$true;result=@{bots=$list}} | ConvertTo-Json -Depth 4 -Compress
    exit 0
}
if(($args[0..1] -join ' ') -eq 'agent installed'){
    $agents=@(@{id='codex'},@{id='claude'})
    if(!$env:AGENT_ONE_FIXTURE_HIDE_ANTIGRAVITY){$agents+=@{id='antigravity'}}
    @{ok=$true;result=@{agents=$agents}} | ConvertTo-Json -Depth 4 -Compress
    exit 0
}
$terminalFile=Join-Path $PSScriptRoot 'terminal.json'
$runFile=Join-Path $PSScriptRoot 'run.json'
$terminal=@{handle='term_fixture'; title=($args | Where-Object {$_ -like 'Agent-One reports *'} | Select-Object -First 1); connected=$true}
$run=@{id='run_fixture';coordinator_handle='term_fixture';objective='Agent-One setup and reports'}
switch($args[0..1] -join ' '){
    'terminal list' {
        $rows=@()
        if(Test-Path $terminalFile){$rows+=Get-Content $terminalFile -Raw | ConvertFrom-Json}
        @{ok=$true;result=@{terminals=$rows}} | ConvertTo-Json -Depth 5 -Compress
        exit 0
    }
    'terminal create' {
        if(Test-Path $terminalFile){throw 'Duplicate report terminal'}
        $terminal | ConvertTo-Json | Set-Content $terminalFile
        @{ok=$true;result=@{terminal=$terminal}} | ConvertTo-Json -Depth 5 -Compress
        exit 0
    }
    'orchestration run-current' {
        $current=if(Test-Path $runFile){$run}
        @{ok=$true;result=@{run=$current}} | ConvertTo-Json -Depth 5 -Compress
        exit 0
    }
    'orchestration run-create' {
        if(Test-Path $runFile){throw 'Duplicate report Run'}
        $run | ConvertTo-Json | Set-Content $runFile
        @{ok=$true;result=@{run=$run}} | ConvertTo-Json -Depth 5 -Compress
        exit 0
    }
    'orchestration run-show' {
        $run=Get-Content $runFile -Raw | ConvertFrom-Json
        @{ok=$true;result=@{run=$run}} | ConvertTo-Json -Depth 5 -Compress
        exit 0
    }
    'orchestration send' {
        $sent=Join-Path $PSScriptRoot 'sent.txt'
        if(Test-Path $sent){throw 'Duplicate provision request'}
        $bodyPath=$args[[array]::IndexOf($args,'--body-file')+1]
        Get-Content -LiteralPath $bodyPath -Raw | Set-Content -LiteralPath $sent
        @{ok=$true;result=@{message=@{id='msg_fixture'}}} | ConvertTo-Json -Depth 5 -Compress
        exit 0
    }
}
$selector=$args[[array]::IndexOf($args,'--bot')+1]
$path=Join-Path $PSScriptRoot ($selector+'.json')
if($args[2] -eq 'rm'){Remove-Item -LiteralPath $path}
if($args[2] -eq 'add'){
    if(Test-Path $path){throw 'Duplicate tool registration'}
    @{name=$args[5];detail=$args[3].Replace('"','');remote=$false} | ConvertTo-Json -Compress | Set-Content $path
}
$own=if((Test-Path $path) -and !($selector -eq 'bot_wiki' -and $env:AGENT_ONE_FIXTURE_HIDE_WIKI_TOOL)){Get-Content $path -Raw | ConvertFrom-Json}
@{ok=$true;result=@{own=@($own)}} | ConvertTo-Json -Depth 4 -Compress
exit 0
'@
    Write-Text $ownerInputs '{"ownerId":"owner","projectId":"project","libraryId":"library","origin":"https://example.invalid","nas":{"uncRoot":"unused"},"viewer":{"login":"fixture"}}'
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
    $options=@{Root=$runtime;ConfigPath=$config;OrcaBots=$bots;OrcaPath=$orca;NodePath=$NodePath;CodexPath=$NodePath;SkillStage=$stage}
    Write-Text $listFile '[]'
    $waiting=& $setup @options -Package $package -ManifestSha256 $candidate.manifestSha256 | ConvertFrom-Json
    if($waiting.status -ne 'waiting_for_seed_bot' -or $waiting.roles.Count -ne 8){throw 'Missing anchor bot was not reported'}
    Write-Text $listFile (ConvertTo-Json -InputObject $botList[0..6] -Depth 4)
    $waiting=& $setup @options | ConvertFrom-Json
    if($waiting.status -ne 'waiting_for_report_route'){throw 'Missing report route was not reported'}
    $firstOffer=& $setup @options -ReportWorkspace $scratch.FullName -RoleProviders @{technical_research='claude'} | ConvertFrom-Json
    $retryOffer=& $setup @options -ReportWorkspace $scratch.FullName -RoleProviders @{technical_research='claude'} | ConvertFrom-Json
    $sent=Get-Content -LiteralPath (Join-Path $scratch.FullName 'sent.txt') -Raw
    if($firstOffer.status -ne 'waiting_for_bot_approval' -or $retryOffer.status -ne $firstOffer.status -or
        $retryOffer.roles[0] -ne 'technical_research' -or $sent -notmatch 'technical_research' -or $sent -match 'software_pm' -or $sent -notmatch '"agent":"claude"'){
        throw 'The missing bot offer did not safely resume'
    }
    Write-Text $listFile (ConvertTo-Json -InputObject $botList -Depth 4)
    $waiting=& $setup @options | ConvertFrom-Json
    if($waiting.status -ne 'waiting_for_private_config'){throw 'Missing private configuration was not reported'}
    # 다른 공급자용 개인 스킬과 이전 판본이 등록한 Stop 훅이 있는 기존 설치를 재현한다.
    $ownSkill=Join-Path $bots 'software_pm/.claude/skills/tdd/SKILL.md'
    Write-Text $ownSkill '소유자의 스킬'
    $oldPolicy=Join-Path $bots 'secretary/.codex/agent-one-item-policy.mjs'
    $oldStop="& '"+$NodePath+"' '"+$oldPolicy+"' --turn-end '"+('a'*64)+"' 'C:\old\manage.ps1'"
    Write-Text (Join-Path $bots 'secretary/.codex/hooks.json') (
        @{hooks=@{Stop=@(@{hooks=@(@{type='command';command=$oldStop;timeout=60})})}} | ConvertTo-Json -Depth 6)
    $first=& $setup @options -OwnerSettings $ownerInputs -ReportWorkspace $scratch.FullName | ConvertFrom-Json
    $secretarySoul=Join-Path $bots 'secretary/SOUL.md'
    [IO.File]::AppendAllText($secretarySoul,"`r`n사용자가 추가한 메모")
    # A pre-marker installation can also have user notes after the generated role.
    $legacySoul=Join-Path $bots 'wiki/SOUL.md'
    $legacyText=[IO.File]::ReadAllText($legacySoul) -replace '(?m)^<!-- (?:end )?Agent-One role wiki [^\n]*-->\r?\n',''
    Write-Text $legacySoul ($legacyText+"`r`n기존 설치 메모")
    $stopHooks=@((Get-Content -LiteralPath (Join-Path $bots 'secretary/.codex/hooks.json') -Raw | ConvertFrom-Json).hooks.Stop.hooks)
    if($stopHooks.Count -ne 1 -or $stopHooks[0].command.Contains('a'*64)){throw 'The Stop hook of an earlier release was not upgraded'}
    $kept=($first.roles | Where-Object role -CEQ 'software_pm').unpreparedProviders
    if([IO.File]::ReadAllText($ownSkill) -cne '소유자의 스킬' -or @($kept).Count -ne 1 -or $kept[0] -cnotlike '.claude/skills/tdd:*'){
        throw "The owner's skill for another provider was not kept and reported"
    }
    # 소유자가 고친 팀원 파일은 유지하고, 비서 봇의 등급표가 바뀌면 나머지를 갱신한다.
    $builder=Join-Path $bots 'software_pm/.claude/agents/dev-builder.md'
    $scout=Join-Path $bots 'software_pm/.claude/agents/dev-scout.md'
    if(![IO.File]::ReadAllText($builder).Contains('model: sonnet') -or
        !(Test-Path -LiteralPath (Join-Path $bots 'secretary/.codex/agents/biseo-lookup.toml')) -or
        (Test-Path -LiteralPath (Join-Path $bots 'ot/.claude/agents'))){throw 'The team agents were not prepared for their roles'}
    [IO.File]::AppendAllText($builder,'소유자의 메모')
    Write-Text (Join-Path $bots 'secretary/guides/providers.json') '{"providers":{"claude":{"light":{"model":"fixture-light","effort":"low"}}}}'
    $second=& $setup @options -VerifyViewer -EnableLibraryCheckpoints | ConvertFrom-Json
    $team=($second.roles | Where-Object role -CEQ 'software_pm').team
    if(![IO.File]::ReadAllText($builder).EndsWith('소유자의 메모') -or ![IO.File]::ReadAllText($scout).Contains('model: fixture-light') -or
        @($team | Where-Object state -CEQ 'preserved').Count -ne 1){throw 'An edited team agent was replaced or a tier change was not applied'}
    $third=& $setup @options -VerifyViewer | ConvertFrom-Json
    if($second.codexRecents.state -ne 'preview' -or $second.codexRecents.unclassifiedArchives -ne 2 -or $second.codexRecents.idleSystemCandidates -ne 3 -or $third.status -ne 'ready'){throw 'Repeat setup did not complete'}
    foreach($role in $names.Keys){
        $soul=Join-Path $bots ($role+'/SOUL.md')
        $body=[IO.File]::ReadAllText($soul).Replace("`r`n","`n")
        if($role -eq 'technical_research'){
            $bytes=[Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($soul))
            if(!$bytes.StartsWith($customHeader,[StringComparison]::Ordinal) -or $bytes.Contains("`r") -or
                ($body.Split($heading,[StringSplitOptions]::None).Length -ne 2) -or
                ($third.roles | Where-Object role -CEQ $role).sessionPolicy -cne 'preserved_custom'){throw 'Customized LF policy was changed'}
        } else {
            if([regex]::Matches($body,[regex]::Escape($policy.Replace("`r`n","`n"))).Count -ne 1 -or
                ($third.roles | Where-Object role -CEQ $role).sessionPolicy -cne 'verified'){throw "Orca default policy differs for $role"}
            if($role -ne 'ot' -and !$body.StartsWith('# 이전 지침')){throw "User SOUL prefix lost for $role"}
        }
        if($role -eq 'wiki' -and (!$body.Contains('기존 설치 메모') -or !$body.Contains('<!-- Agent-One role wiki '))){
            throw 'Legacy role instructions were not adopted with the external note'
        }
        if($role -eq 'secretary' -and (!$body.Contains('사용자가 추가한 메모') -or !$body.Contains('checkpoint로 보관'))){
            throw 'The owner note or updated checkpoint setting was lost'
        }
        if([regex]::Matches($body,'## Agent-One 역할 스킬 실행 조건').Count -ne 1){throw "Duplicate role instructions for $role"}
    }
    $profileOf={param($Role) (Get-Content -LiteralPath $config -Raw | ConvertFrom-Json).roleProfiles | Where-Object roleId -CEQ $Role}
    if((& $profileOf 'technical_research').provider -cne 'claude' -or (& $profileOf 'secretary').provider -cne 'codex' -or
        @(foreach($role in 'technical_research','secretary'){foreach($file in '.claude/skills/tdd/SKILL.md','.agents/skills/tdd/SKILL.md',
            '.claude/agent-one-item-policy.mjs','.codex/agent-one-item-policy.mjs','.agents/agent-one-role-policy.mjs'){
            Test-Path -LiteralPath (Join-Path $bots ($role+'/'+$file))}}) -contains $false){
        throw 'A role was not prepared for every provider'
    }
    # 잘못된 공급자 선택은 개인 설정과 봇 폴더를 바꾸기 전에 거부한다.
    $beforeProviders=(Get-FileHash $config).Hash
    foreach($case in @(
        @{choice=@{quant_pm='gemini'};message='*Orca agent antigravity*'},
        @{choice=@{quant_pm='grok'};message='*codex, claude or antigravity*'},
        @{choice=@{unknown_role='claude'};message='*Unknown Agent-One role*'},
        @{choice=@{quant_pm='claude'};message='*quant_pm bot runs on codex*Orca bot settings*'},
        @{choice=@{quant_pm='antigravity'};message='*does not find the antigravity CLI*'})){
        $env:AGENT_ONE_FIXTURE_HIDE_ANTIGRAVITY='1'
        $refused=$false
        try {$null=& $setup @options -RoleProviders $case.choice} catch {$refused=$_.Exception.Message -like $case.message}
        finally {Remove-Item Env:AGENT_ONE_FIXTURE_HIDE_ANTIGRAVITY}
        if(!$refused -or (Get-FileHash $config).Hash -cne $beforeProviders){throw "Provider choice was not refused cleanly: $($case.message)"}
    }
    # 소유자가 Orca에서 비서와 PM의 에이전트를 바꾼 뒤 다시 설정한다.
    ($botList | Where-Object {$_.id -eq 'bot_secretary'}).agent='claude'
    ($botList | Where-Object {$_.id -eq 'bot_quant_pm'}).agent='antigravity'
    ($botList | Where-Object {$_.id -eq 'bot_wiki'}).agent='antigravity'
    Write-Text $listFile (ConvertTo-Json -InputObject $botList -Depth 4)
    $switched=& $setup @options -VerifyViewer -RoleProviders @{secretary='claude';quant_pm='antigravity'} | ConvertFrom-Json
    $claudeSettings=Get-Content -LiteralPath (Join-Path $bots 'secretary/.claude/settings.json') -Raw | ConvertFrom-Json
    if($switched.status -cne 'ready' -or (& $profileOf 'secretary').provider -cne 'claude' -or
        (& $profileOf 'quant_pm').provider -cne 'antigravity' -or (& $profileOf 'software_pm').provider -cne 'codex' -or
        !(Test-Path -LiteralPath (Join-Path $bots 'secretary/.claude/skills/tdd/SKILL.md')) -or
        $claudeSettings.hooks.PreToolUse.Count -ne 1 -or $claudeSettings.hooks.Stop.Count -ne 1 -or
        !(Test-Path -LiteralPath (Join-Path $bots 'wiki/.agents/agent-one-role-policy.mjs'))){
        throw 'Setup did not follow the providers selected in Orca'
    }
    $registered=Join-Path $scratch.FullName 'bot_secretary.json'
    $installedBinding=[IO.File]::ReadAllText($registered)
    $stale=$installedBinding | ConvertFrom-Json
    if($stale.detail -like '*\WindowsApps\*'){throw 'A version-specific WindowsApps shell was registered'}
    $manager=Join-Path $repo 'platform/windows/manage.ps1'
    $retired=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'WindowsApps\retired-fixture\pwsh.exe'
    $stale.detail=$retired+' -NoProfile -NonInteractive -File '+$manager+' -Action Operate -Root '+$runtime+
        ' -NodePath '+$NodePath+' -OrcaPath '+$orca+' -ConfigPath '+$config+' -Mode producer'
    $staleBytes=$stale | ConvertTo-Json -Compress
    Write-Text $registered $staleBytes
    $refused=$false
    try {$null=& $setup @options} catch {$refused=$_.Exception.Message -like '*orca bot tools rm agent-one --bot bot_secretary*'}
    if(!$refused -or [IO.File]::ReadAllText($registered) -cne $staleBytes){throw 'The stale role binding was changed or its recovery target was ambiguous'}
    Write-Text $registered $installedBinding
    if($first.status -ne 'waiting_for_viewer_verification' -or $second.status -ne 'ready' -or $second.roles.Count -ne 8 -or
        @($second.roles.ownTool | Where-Object {$_}).Count -ne 3 -or
        $second.readiness.librarianMcp -ne 'verified' -or @($second.roles.skills).Count -ne 8){
        throw 'Role installation or repeat setup differs'
    }
    $pack.Output=Join-Path $scratch.FullName 'upgrade-package'
    $pack.CoreCommit='c'*40
    $upgrade=& (Join-Path $repo 'platform/windows/package-release.ps1') @pack | ConvertFrom-Json
    $selectionPath=Join-Path $runtime 'installation.json'
    $originalSelection=(Get-FileHash $selectionPath).Hash
    $originalConfig=[IO.File]::ReadAllText($config)
    foreach($field in @('producerId','evaluatorId','librarianId','roleProfiles','foreignOwner','duplicateRole','unknownRole','report')){
        $mismatch=$originalConfig | ConvertFrom-Json -AsHashtable
        if($field -eq 'roleProfiles'){$mismatch.roleProfiles[0].botId='bot_other'}
        elseif($field -eq 'foreignOwner'){$mismatch.roleProfiles[0].ownerId='other-owner'}
        elseif($field -eq 'duplicateRole'){$mismatch.roleProfiles+=@($mismatch.roleProfiles[0])}
        elseif($field -eq 'unknownRole'){$mismatch.roleProfiles[0].roleId=$mismatch.roleProfiles[0].roleId.ToUpperInvariant()}
        elseif($field -eq 'report'){$mismatch.report.senderHandle='term_other'}
        else {$mismatch[$field]='bot_other'}
        Write-Text $config ($mismatch | ConvertTo-Json -Depth 10)
        $configHash=(Get-FileHash $config).Hash
        $refused=$false
        try {$null=& $setup @options -Package $pack.Output -ManifestSha256 $upgrade.manifestSha256}
        catch {$refused=$_.Exception.Message -like '*verified private configuration*' -or $_.Exception.Message -like '*does not own*'}
        if(!$refused -or (Get-FileHash $selectionPath).Hash -cne $originalSelection -or
            (Get-FileHash $config).Hash -cne $configHash -or
            (Test-Path -LiteralPath (Join-Path $runtime ('releases/'+$upgrade.manifestSha256)))){
            throw "Package setup changed state before validating existing $field"
        }
    }
    Write-Text $config $originalConfig
    $privateDir=Split-Path -Parent $config
    $everyone=[Security.Principal.SecurityIdentifier]::new('S-1-1-0')
    foreach($name in @('config','runtime.sqlite','runtime.sqlite-wal','runtime.sqlite-shm','runtime.sqlite-journal','directory')){
        $path=if($name -eq 'directory'){$privateDir}elseif($name -eq 'config'){$config}else{Join-Path $privateDir $name}
        if(!(Test-Path -LiteralPath $path)){Write-Text $path 'fixture'}
        $originalAcl=Get-Acl -LiteralPath $path
        $untrustedAcl=Get-Acl -LiteralPath $path
        $untrustedAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','Allow'))
        Set-Acl -LiteralPath $path -AclObject $untrustedAcl
        try {
            $refused=$false
            try {$null=& $setup @options -Package $pack.Output -ManifestSha256 $upgrade.manifestSha256}
            catch {$refused=$_.Exception.Message -like '*ACLs must be private*'}
            if(!$refused -or (Get-FileHash $selectionPath).Hash -cne $originalSelection -or
                [IO.File]::ReadAllText($config) -cne $originalConfig -or
                (Test-Path -LiteralPath (Join-Path $runtime ('releases/'+$upgrade.manifestSha256)))){
                throw "Setup accepted untrusted access on $name before activation"
            }
        } finally {Set-Acl -LiteralPath $path -AclObject $originalAcl}
    }
    $pack.Output=Join-Path $scratch.FullName 'without-checkpoints'
    $pack.Files=@($fileList | Where-Object {$_ -cne 'packages/library/checkpoints.mjs'})
    $older=& (Join-Path $repo 'platform/windows/package-release.ps1') @pack | ConvertFrom-Json
    $refused=$false
    try {$null=& $setup @options -Package $pack.Output -ManifestSha256 $older.manifestSha256 -EnableLibraryCheckpoints}
    catch {$refused=$_.Exception.Message -like '*checkpoint support first*'}
    if(!$refused -or (Get-FileHash $selectionPath).Hash -cne $originalSelection -or
        (Test-Path -LiteralPath (Join-Path $runtime ('releases/'+$older.manifestSha256)))){
        throw 'An incompatible checkpoint choice changed the active installation'
    }
    foreach($mode in @('capture','librarian','registered-tool')){
        $savedChoice=$originalConfig | ConvertFrom-Json -AsHashtable
        $savedChoice.checkpointCapture=$mode -eq 'capture'
        if($mode -ne 'librarian'){$savedChoice.Remove('librarianId')}
        if($mode -ne 'registered-tool'){$env:AGENT_ONE_FIXTURE_HIDE_WIKI_TOOL='1'}
        Write-Text $config ($savedChoice | ConvertTo-Json -Depth 10)
        $configHash=(Get-FileHash $config).Hash
        $refused=$false
        try {$null=& $setup @options -Package $pack.Output -ManifestSha256 $older.manifestSha256}
        catch {$refused=$_.Exception.Message -like '*checkpoint support first*'}
        finally {Remove-Item Env:AGENT_ONE_FIXTURE_HIDE_WIKI_TOOL -ErrorAction SilentlyContinue}
        if(!$refused -or (Get-FileHash $selectionPath).Hash -cne $originalSelection -or
            (Get-FileHash $config).Hash -cne $configHash -or (Test-Path -LiteralPath (Join-Path $runtime ('releases/'+$older.manifestSha256)))){
            throw "Omitting the switch discarded the existing $mode choice"
        }
    }
    Write-Text $config $originalConfig
    $stable=Get-FileHash $secretarySoul
    $edited=Join-Path $bots 'audit_pm/SOUL.md'
    $customRole=[IO.File]::ReadAllText($edited).Replace('## Agent-One 역할 스킬 실행 조건','## 사용자가 수정한 스킬 조건')
    Write-Text $edited $customRole
    $review=& $setup @options -VerifyViewer | ConvertFrom-Json
    if($review.status -cne 'waiting_for_role_instructions_review' -or
        ($review.roles | Where-Object role -CEQ 'audit_pm').instructions -cne 'preserved_custom' -or
        [IO.File]::ReadAllText($edited) -cne $customRole -or (Get-FileHash $secretarySoul).Hash -cne $stable.Hash){
        throw 'A repeat setup changed the custom role or a verified SOUL'
    }
    $env:AGENT_ONE_FIXTURE_DENY_VIEWER='1'
    $refused=$false
    try {$null=& $setup @options -VerifyViewer} catch {$refused=$_.Exception.Message -like '*Tailscale owner*'}
    finally {Remove-Item Env:AGENT_ONE_FIXTURE_DENY_VIEWER}
    if(!$refused){throw 'The setup accepted missing Tailscale owner identity'}
    $env:AGENT_ONE_FIXTURE_WRONG_VIEWER='1'
    $refused=$false
    try {$null=& $setup @options -VerifyViewer} catch {$refused=$_.Exception.Message -like '*updated Windows viewer*'}
    finally {Remove-Item Env:AGENT_ONE_FIXTURE_WRONG_VIEWER}
    if(!$refused){throw 'The setup accepted a different route with a generic not-found response'}
    $resolver=Join-Path $scratch.FullName 'resolver.ps1'
    Write-Text $resolver @'
function Get-ProjectPort { param($Project,$Profile,$Service) 18443 }
function Assert-ProjectPortsAvailable { throw 'Should detect the legacy viewer before checking a free port' }
'@
    $env:AGENT_ONE_FIXTURE_LEGACY_VIEWER='1'
    $refused=$false
    try {$null=& $setup @options -PortResolver $resolver} catch {$refused=$_.Exception.Message -like '*older Agent-One viewer*'}
    finally {Remove-Item Env:AGENT_ONE_FIXTURE_LEGACY_VIEWER}
    if(!$refused){throw 'The setup did not diagnose an older viewer still on the registered port'}
    $configured=Get-Content -LiteralPath $config -Raw | ConvertFrom-Json
    if($configured.producerId -ne 'bot_secretary' -or $configured.evaluatorId -ne 'bot_ot' -or
        $configured.librarianId -ne 'bot_wiki' -or !$configured.checkpointCapture -or
        $configured.viewer.PSObject.Properties['passwordSha256'] -or $configured.report.runId -ne 'run_fixture'){throw 'Private role or report bindings differ'}
    $software=$configured.roleProfiles | Where-Object roleId -CEQ 'software_pm'
    if($configured.roleProfiles.Count -ne 8 -or $software.botId -cne 'bot_software_pm' -or
        $software.skills.tdd.sha256 -cne $fingerprint -or
        ![IO.Path]::IsPathFullyQualified($software.skills.tdd.path)){throw 'The role assignment pins differ'}
    $env:AGENT_ONE_FIXTURE_DENY_MCP='1'
    $refused=$false
    try {$null=& $setup @options -VerifyViewer} catch {$refused=$_.Exception.Message -like '*capability list*'}
    finally {Remove-Item Env:AGENT_ONE_FIXTURE_DENY_MCP}
    if(!$refused){throw 'The setup accepted a broken MCP'}
    # 업데이트 뒤 맞춤: 앞선 판본이 넣은 스킬은 새 판본으로 바뀌고, 소유자가 고친 스킬은 남는다.
    $quantSkill=Join-Path $bots 'quant_pm/skills/tdd/SKILL.md'
    Write-Text $quantSkill ('---'+[Environment]::NewLine+'name: tdd'+[Environment]::NewLine+'description: 앞선 판본'+[Environment]::NewLine+'---')
    $older=Join-Path $scratch.FullName 'skills-older'
    Write-Text (Join-Path $older 'manifest.json') (@{tdd=@{state='staged';revision=('9'*40);files=@{'SKILL.md'=(Get-FileHash $quantSkill).Hash.ToLowerInvariant()}}} | ConvertTo-Json -Depth 5)
    $auditSkill=Join-Path $bots 'audit_pm/skills/tdd/SKILL.md'
    Write-Text $auditSkill '소유자가 고친 스킬'
    $refused=$false
    try {$null=& $setup @options} catch {$refused=$_.Exception.Message -like '*different bytes*'}
    if(!$refused){throw 'A first-time setup overwrote an owner edited skill'}
    # 저장소 밖에서 만든 예전 실행기 연결은 설치판의 표준 연결로 바뀐다.
    $legacy=[pscustomobject]@{name='agent-one';detail=($NodePath.Replace('\','/')+' C:/Users/owner/.orca/agent-one-launchers/operate.cjs producer');remote=$false}
    Write-Text $registered ($legacy | ConvertTo-Json -Compress)
    # Orca가 만든 Claude 봇처럼 제공자 스킬 폴더를 봇의 skills 폴더로 잇는 연결로 바꿔도 맞춤이 끝나야 한다.
    foreach($agentFolder in '.claude','.agents'){
        $orcaSkills=Join-Path $bots ('quant_pm/'+$agentFolder+'/skills')
        foreach($entry in @(Get-ChildItem -LiteralPath $orcaSkills -Force -ErrorAction SilentlyContinue)){
            if($entry.LinkType -ne 'Junction'){throw 'Unexpected file in the setup fixture skill folder'}
            [IO.Directory]::Delete($entry.FullName,$false)
        }
        if(Test-Path -LiteralPath $orcaSkills){[IO.Directory]::Delete($orcaSkills,$false)}
        $null=New-Item -Path $orcaSkills -ItemType Junction -Target (Join-Path $bots 'quant_pm/skills')
    }
    $reconciled=& $setup @options -Reconcile | ConvertFrom-Json
    if(([IO.File]::ReadAllText($registered) | ConvertFrom-Json).detail -cne ($installedBinding | ConvertFrom-Json).detail -or
        @($reconciled.migrated).Count -ne 1){
        throw 'Reconcile did not replace the local launcher with the installed binding'
    }
    if((Get-FileHash $quantSkill).Hash.ToLowerInvariant() -cne $fingerprint -or [IO.File]::ReadAllText($auditSkill) -cne '소유자가 고친 스킬' -or
        @($reconciled.kept | Where-Object {$_ -like 'skill tdd on audit_pm*'}).Count -ne 1 -or @($reconciled.roles).Count -ne 8){
        throw 'Reconcile did not update the delivered skill or did not keep the owner edit'
    }
    Write-Text $auditSkill ([IO.File]::ReadAllText($skill))
    [IO.File]::AppendAllText($skill,'tampered')
    $refused=$false
    try {$null=& $setup @options} catch {$refused=$_.Exception.Message -like '*bytes differ*'}
    if(!$refused){throw 'A changed staged skill was accepted'}
    # 받기에 실패한 스킬 준비 폴더는 다시 쓰지 않는다. 다음 실행이 새로 준비하고, 받지 못했으면 skills_pending으로 알린다.
    $activeSelection=([IO.File]::ReadAllText((Join-Path $runtime 'installation.json')) | ConvertFrom-Json).active
    $managedStage=Join-Path (Split-Path -Parent $config) ('skills-'+$activeSelection)
    Write-Text (Join-Path $managedStage 'manifest.json') (@{tdd=@{state='download_failed'}} | ConvertTo-Json -Depth 3)
    Write-Text (Join-Path $managedStage 'stale.txt') '받기에 실패한 준비 폴더'
    $managedOptions=$options.Clone()
    $managedOptions.Remove('SkillStage')
    $retried=& $setup @managedOptions -Reconcile | ConvertFrom-Json
    $retriedLock=[IO.File]::ReadAllText((Join-Path $managedStage 'manifest.json')) | ConvertFrom-Json
    if(Test-Path -LiteralPath (Join-Path $managedStage 'stale.txt')){throw 'A skill stage with a failed download was reused'}
    # 다른 점검이 status를 바꿀 수 있으므로 받지 못한 스킬은 역할 결과에서 본다.
    if(@($retried.roles | ForEach-Object {$_.unavailableSkills}) -cnotcontains 'tdd' -or $retriedLock.tdd.state -eq 'download_failed' -or $retriedLock.tdd.state -eq 'staged'){
        throw 'A skill stage with a failed download was not prepared again'
    }
} finally {
    $resolved=(Resolve-Path -LiteralPath $scratch.FullName).Path
    if($resolved -ne $scratch.FullName -or (Split-Path -Parent $resolved) -ne ([IO.Path]::GetTempPath().TrimEnd('\'))){
        throw 'Refusing to remove files outside the dedicated setup fixture'
    }
    foreach($skillHome in @($names.Keys | ForEach-Object {$role=$_; '.agents','.claude' | ForEach-Object {"$role/$_"}})){
        $role=$skillHome.Split('/')[0]
        # 시험이 봇의 skills 폴더로 잇도록 바꾼 제공자 폴더 연결을 먼저 떼어 낸다. 남겨 두면 아래 재귀 삭제가 연결에서 "The parameter is incorrect"로 실패한다.
        $discovery=Join-Path $bots ($skillHome+'/skills')
        $discoveryLink=Get-Item -LiteralPath $discovery -Force -ErrorAction SilentlyContinue
        if($discoveryLink.LinkType){
            if($discoveryLink.LinkType -ne 'Junction' -or
                [IO.Path]::GetFullPath([string]$discoveryLink.Target).TrimEnd('\') -ine [IO.Path]::GetFullPath((Join-Path $bots ($role+'/skills'))).TrimEnd('\')){
                throw 'Unexpected skill folder link in the setup fixture'
            }
            [IO.Directory]::Delete($discovery,$false)
        }
        $junction=Join-Path $bots ($skillHome+'/skills/tdd')
        $link=Get-Item -LiteralPath $junction -Force -ErrorAction SilentlyContinue
        if($link.LinkType){
            if($link.LinkType -ne 'Junction' -or $link.Target -ine (Join-Path $bots ($role+'/skills/tdd'))){
                throw 'Unexpected junction in the setup fixture'
            }
            [IO.Directory]::Delete($junction,$false)
        }
    }
    $scratch.Delete($true)
}
[pscustomobject]@{roles=8;tools=3;offerDeduplicated=$true;reportCreated=$true;viewerOwnerRequired=$true;viewerPasswordless=$true;legacyViewerDetected=$true;wrongRouteRejected=$true;mcpFailureRejected=$true;
    repeat=$true;providerChoice=$true;tamperRejected=$true;ownerConfigGenerated=$true;fixtureReclaimed=$true} | ConvertTo-Json -Compress
