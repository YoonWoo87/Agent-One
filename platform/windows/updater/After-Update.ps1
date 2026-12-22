# 설치된 판본이 업데이트 뒤 할 일을 맡는다. 훅, 팀원과 SOUL 팀 구간, 업데이트 스크립트를 판본에 맞추고, 설치 스크립트를 맞춤 모드로 다시 실행해 새로 설치한 것과 같게 만들며, 비서에게 바뀐 점 브리핑을 맡긴다.
param([Parameter(Mandatory)][string]$UpdaterRoot)
$ErrorActionPreference='Stop'
# 설치 스크립트와 Node 도구의 JSON 출력을 UTF-8로 읽는다. 기본 코드 페이지로 읽으면 한글이 들어간 결과를 해석하지 못한다.
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$settings=Get-Content -LiteralPath (Join-Path $UpdaterRoot 'settings.json') -Raw | ConvertFrom-Json
$active=(Get-Content -LiteralPath (Join-Path $settings.installRoot 'installation.json') -Raw | ConvertFrom-Json).active
if($active -cnotmatch '^[a-f0-9]{64}$'){throw 'Invalid active Agent-One manifest'}
$release=Join-Path $settings.installRoot "releases\$active"
$bots=Join-Path $env:USERPROFILE '.orca\bots'
$failures=[Collections.Generic.List[string]]::new()
function Write-Receipt([string]$name,$data){$data | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $UpdaterRoot $name) -Encoding utf8}
function Read-Receipt([string]$name){
    $path=Join-Path $UpdaterRoot $name
    if(Test-Path -LiteralPath $path -PathType Leaf){Get-Content -LiteralPath $path -Raw | ConvertFrom-Json}
}

# 1. 명령 검사 훅. PowerShell 7 경로는 Codex 런타임 판본마다 달라지므로 바뀌면 차례 종료 훅도 다시 맞춘다.
try {
    $pwsh=Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending |
        ForEach-Object {Join-Path $_.InstallLocation 'dependencies\native\powershell\pwsh.exe'} |
        Where-Object {Test-Path -LiteralPath $_ -PathType Leaf} | Select-Object -First 1
    $saved=Read-Receipt 'hooks-refreshed.json'
    $hook=Join-Path $release 'packages/runtime/orca-wait-command-hook.mjs'
    if(($active -cne $saved.active -or $pwsh -ne $saved.pwsh) -and (Test-Path -LiteralPath $hook -PathType Leaf)){
        $results=@()
        if([IO.File]::ReadAllText($hook).Contains('--provider=all')){
            foreach($policy in Get-ChildItem "$bots\*\.claude\agent-one-item-policy.mjs" -Force){
                $botHome=$policy.Directory.Parent.FullName
                $raw=& $settings.node $hook --install --provider=all $botHome
                $results+=[pscustomobject]@{bot=$policy.Directory.Parent.Name;result=($raw | ConvertFrom-Json)}
            }
            # 공급자 하나의 설정이 충돌해도 나머지는 갱신된다. 충돌은 기록으로 남긴다.
            $claude=@($results | Where-Object {($_.result.providers | Where-Object provider -EQ 'claude').state -ne 'installed'})
            if(!$results.Count -or $claude.Count){throw 'Claude hook refresh failed'}
            # 비서는 할 일이 남은 채 차례를 끝내지 않도록 설치된 판본의 종료 확인을 붙인다.
            if(!$pwsh){throw 'PowerShell 7 is unavailable for the turn-end hook'}
            $manager=Join-Path (Split-Path -Parent $settings.installRoot) "Distribution\managers\$active\manage.ps1"
            if(!(Test-Path -LiteralPath $manager)){
                $source=Get-ChildItem (Join-Path $UpdaterRoot 'releases\*\.install-*\Agent-One\manifest.sha256') -Force |
                    Where-Object {(Get-Content -LiteralPath $_.FullName -Raw).Trim().StartsWith($active)} | Select-Object -First 1
                if(!$source){throw 'Manager for the active release is unavailable'}
                $folder=Split-Path -Parent $manager
                $null=New-Item -ItemType Directory -Path $folder -Force
                Copy-Item -Path (Join-Path $source.Directory.FullName 'platform\windows\*.ps1') -Destination $folder
            }
            $raw=& $settings.node $hook --install --provider=claude "$bots\biseo" $active $manager $settings.installRoot $settings.privateConfig $settings.orca $pwsh
            if($LASTEXITCODE -ne 0){throw 'Turn-end hook registration failed'}
            $results+=[pscustomobject]@{bot='biseo';hook='turn-end';result=($raw | ConvertFrom-Json)}
        }
        Write-Receipt 'hooks-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');active=$active;bots=$results})
        Write-Receipt 'hooks-refreshed.json' ([pscustomobject]@{active=$active;pwsh=$pwsh})
    }
} catch {$failures.Add('hooks: '+$_.Exception.Message)}

# 1-1. 시험과 빌드를 돌리는 담당 봇에 무거운 명령 줄 세우기 훅을 단다.
try {
    $gate=Join-Path $release 'packages/runtime/heavy-command-gate.mjs'
    if((Read-Receipt 'heavy-gate-result.json').active -cne $active -and (Test-Path -LiteralPath $gate -PathType Leaf)){
        $results=@()
        foreach($botDir in Get-ChildItem -LiteralPath $bots -Directory){
            $soul=Join-Path $botDir.FullName 'SOUL.md'
            if(!(Test-Path -LiteralPath $soul -PathType Leaf) -or
                [IO.File]::ReadAllText($soul) -cnotmatch '(?m)^Agent-One 역할 ID: (?:software_pm|ui_ux_pm|audit_pm|quant_pm|ot)\s*$'){continue}
            $raw=& $settings.node $gate --install $botDir.FullName
            $results+=[pscustomobject]@{bot=$botDir.Name;result=($raw | ConvertFrom-Json)}
        }
        if(@($results | Where-Object {($_.result.providers | Where-Object provider -EQ 'claude').state -ne 'installed'}).Count){throw 'Heavy command gate installation failed'}
        Write-Receipt 'heavy-gate-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');active=$active;bots=$results})
    }
} catch {$failures.Add('heavy gate: '+$_.Exception.Message)}

# 2. 팀원 파일과 SOUL 팀 구간. 직전에 맞춘 판본을 기준으로 바뀐 문단을 넣고, 소유자가 고친 부분은 유지한다.
try {
    $team=Read-Receipt 'team-result.json'
    $sync=Join-Path $release 'packages\profile-binding\team-sync.mts'
    if($team.active -cne $active -and (Test-Path -LiteralPath $sync -PathType Leaf)){
        $pairs=@(); $secretary=$null
        foreach($botDir in Get-ChildItem -LiteralPath $bots -Directory){
            $soul=Join-Path $botDir.FullName 'SOUL.md'
            if(!(Test-Path -LiteralPath $soul -PathType Leaf)){continue}
            if([IO.File]::ReadAllText($soul) -notmatch '(?m)^Agent-One 역할 ID: ([a-z_]+)'){continue}
            $pairs+=$botDir.FullName+'='+$Matches[1]
            if($Matches[1] -ceq 'secretary'){$secretary=$botDir.FullName}
        }
        $options=@('--backups='+(Join-Path (Split-Path -Parent $settings.privateConfig) 'soul-backups'))
        if($team.active -cmatch '^[a-f0-9]{64}$' -and (Test-Path -LiteralPath (Join-Path $settings.installRoot "releases\$($team.active)"))){
            $options+='--baseline='+(Join-Path $settings.installRoot "releases\$($team.active)")
        }
        if($secretary -and (Test-Path -LiteralPath (Join-Path $secretary 'guides\providers.json'))){$options+='--tiers='+(Join-Path $secretary 'guides\providers.json')}
        if($pairs.Count){
            $raw=& $settings.node $sync @options $release @pairs
            if($LASTEXITCODE -ne 0){throw 'Team sync failed'}
            Write-Receipt 'team-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');active=$active;bots=($raw | ConvertFrom-Json).bots})
        }
    }
} catch {$failures.Add('team: '+$_.Exception.Message)}

# 3. 업데이트 스크립트는 설치된 판본의 것으로 바꾼다. 판본에 없는 스크립트는 지우지 않고 기록한다.
$shipped=Join-Path $release 'platform\windows\updater'
$drift=[ordered]@{at=(Get-Date).ToString('o');active=$active;replaced=@();localOnly=@();failed=@();skipped=$null}
# 되돌린 판본은 더 오래된 신뢰 키를 가질 수 있으므로, 업데이트로 설치한 판본일 때만 스크립트를 바꾼다.
$applied=Read-Receipt 'last-applied.json'
$commit=(Get-Content -LiteralPath (Join-Path $release 'windows-release.json') -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json).handoff.coreCommit
$files=@(Get-ChildItem -LiteralPath $shipped -File)
# dev 채널이 설치한 판본도 마찬가지다. Mac은 원래 고른 판본의 업데이트 도구를 쓴다.
$devApplied=if($settings.channel -ceq 'dev'){Read-Receipt 'dev-applied.json'}
if(!$commit -or $commit -cnotin @($applied.commit,$devApplied.commit)){$drift.skipped='active release was not installed by the updater';$files=@()}
foreach($file in $files){
    $target=Join-Path $UpdaterRoot $file.Name
    if($file.Name -ceq 'After-Update.ps1'){continue}
    if((Test-Path -LiteralPath $target) -and [Linq.Enumerable]::SequenceEqual([IO.File]::ReadAllBytes($target),[IO.File]::ReadAllBytes($file.FullName))){continue}
    $temporary=$target+'.'+[guid]::NewGuid().ToString('N')
    try {
        Copy-Item -LiteralPath $file.FullName -Destination $temporary
        # Replace swaps the file in one step, so a failure never leaves the script missing.
        if(Test-Path -LiteralPath $target){[IO.File]::Replace($temporary,$target,[NullString]::Value)}else{[IO.File]::Move($temporary,$target)}
        $drift.replaced+=$file.Name
    } catch {$drift.failed+=$file.Name}
    finally {if(Test-Path -LiteralPath $temporary){Remove-Item -LiteralPath $temporary -Force}}
}
foreach($file in Get-ChildItem -LiteralPath $UpdaterRoot -File | Where-Object {$_.Extension -in @('.ps1','.psm1','.mjs','.js','.vbs','.cmd','.bat')}){
    if(!(Test-Path -LiteralPath (Join-Path $shipped $file.Name))){$drift.localOnly+=$file.Name}
}
Write-Receipt 'drift-result.json' ([pscustomobject]$drift)
if($drift.failed.Count){$failures.Add('updater files: '+($drift.failed -join ', '))}

# 4. 이전 판본으로 실행 중인 뷰어만 닫고 설치된 판본으로 다시 켠다.
try {
    $task='Agent-One viewer'
    if(Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue){
        $stale=@(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
            $_.CommandLine -match '(?i)operate\.mjs.*\sviewer(?:\s|$)' -and $_.CommandLine.Contains((Join-Path $settings.installRoot 'releases')) -and !$_.CommandLine.Contains($active)})
        if($stale.Count){
            $stale | ForEach-Object {Stop-Process -Id $_.ProcessId -Force}
            Start-Sleep -Seconds 5
            Start-ScheduledTask -TaskName $task
        }
    }
} catch {$failures.Add('viewer: '+$_.Exception.Message)}
# 5. 업데이트로 새 판본이 설치되면 비서의 "Agent-One 업데이트 소식" 대화에 바뀐 점 브리핑을 판본마다 한 번 맡긴다.
try {
    $brief=Join-Path $release 'packages\runtime\update-briefing.mjs'
    $secretary=Get-ChildItem -LiteralPath $bots -Directory | Where-Object {
        $soul=Join-Path $_.FullName 'SOUL.md'
        (Test-Path -LiteralPath $soul -PathType Leaf) -and [IO.File]::ReadAllText($soul) -cmatch '(?m)^Agent-One 역할 ID: secretary\s*$'
    } | Select-Object -First 1
    $botId=if($secretary -and (Test-Path -LiteralPath (Join-Path $secretary.FullName 'bot.json'))){(Get-Content -LiteralPath (Join-Path $secretary.FullName 'bot.json') -Raw | ConvertFrom-Json).id}
    $reason=$null
    if(!(Test-Path -LiteralPath $brief -PathType Leaf)){$reason='release has no briefing'}
    elseif(!$applied -or !$commit -or $applied.commit -cne $commit){$reason='active release was not installed by the updater'}
    elseif(!$botId){$reason='secretary bot is not found'}
    elseif(!$settings.orca -or !$settings.gh){$reason='orca or gh is not configured'}
    if($reason){Write-Receipt 'briefing-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');active=$active;state='skipped';reason=$reason})}
    else {
        $raw=& $settings.node $brief (Join-Path $UpdaterRoot 'briefing.json') $applied.tag $botId $settings.orca $settings.gh
        if($LASTEXITCODE -ne 0){throw 'Update briefing failed'}
        Write-Receipt 'briefing-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');active=$active;result=($raw | ConvertFrom-Json)})
    }
} catch {
    # 브리핑은 매시간 다시 시도되므로, 실패를 업데이트 실패로 올리지 않고 결과 파일에만 남긴다.
    Write-Receipt 'briefing-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');active=$active;state='failed';reason=$_.Exception.Message})
}
# 판본에 없는 로컬 스크립트는 기록만 하지 않고, 비서가 사용자 승인을 받아 지우도록 부탁한다. 같은 목록은 한 번만 부탁한다.
try {
    if($botId -and $settings.orca -and (Test-Path -LiteralPath $brief -PathType Leaf)){
        $raw=& $settings.node $brief --cleanup (Join-Path $UpdaterRoot 'briefing.json') $UpdaterRoot $botId $settings.orca @($drift.localOnly)
        if($LASTEXITCODE -ne 0){throw 'Cleanup request failed'}
        Write-Receipt 'cleanup-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');result=($raw | ConvertFrom-Json)})
    }
} catch {Write-Receipt 'cleanup-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');state='failed';reason=$_.Exception.Message})}
# Agent-One 봇들의 열린 Item을 모델 없이 규칙으로 점검해 멈춘 Item만 담당 대화에 알린다. 점검기 스스로 1시간에 한 번만 돈다.
try {
    $health=Join-Path $release 'packages\runtime\item-health.mjs'
    if($botId -and $settings.orca -and $settings.gh -and $applied.tag -and (Test-Path -LiteralPath $health -PathType Leaf)){
        $raw=& $settings.node $health (Join-Path $UpdaterRoot 'item-health.json') $applied.tag $botId $settings.orca $settings.gh
        if($LASTEXITCODE -ne 0){throw 'Item health check failed'}
        Write-Receipt 'item-health-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');result=($raw | ConvertFrom-Json)})
    }
} catch {Write-Receipt 'item-health-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');state='failed';reason=$_.Exception.Message})}
# 새 Claude 모델이 나오면 봇이 따라가게, 일하는 대화가 없을 때 Claude Code를 업데이트하고 버전이 박힌 봇 모델을 별칭으로 바꾼다. 스스로 6시간에 한 번만 돈다.
# 이 PC에서만 끄려면 settings.json에 "claudeUpdate": "off"를 넣는다.
try {
    $models=Join-Path $release 'packages\runtime\claude-models.mjs'
    if($botId -and $settings.orca -and $settings.claudeUpdate -cne 'off' -and (Test-Path -LiteralPath $models -PathType Leaf)){
        $raw=& $settings.node $models (Join-Path $UpdaterRoot 'claude-models.json') $settings.orca $bots
        if($LASTEXITCODE -ne 0){throw 'Claude model check failed'}
        Write-Receipt 'claude-models-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');result=($raw | ConvertFrom-Json)})
    }
} catch {Write-Receipt 'claude-models-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');state='failed';reason=$_.Exception.Message})}
# 사용 한도가 예정보다 일찍 풀리면, Orca가 원래 초기화 시각까지 붙잡아 둔 봇 대화를 한 번 깨운다.
try {
    $resume=Join-Path $release 'packages\runtime\limit-resume.mjs'
    if($botId -and $settings.orca -and (Test-Path -LiteralPath $resume -PathType Leaf)){
        $raw=& $settings.node $resume (Join-Path $UpdaterRoot 'limit-resume.json') $settings.orca $bots
        if($LASTEXITCODE -ne 0){throw 'Usage limit resume check failed'}
        Write-Receipt 'limit-resume-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');result=($raw | ConvertFrom-Json)})
    }
} catch {Write-Receipt 'limit-resume-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');state='failed';reason=$_.Exception.Message})}
# 예약 작업의 기본 우선순위(7)는 '보통보다 낮음'이라 봇의 계산과 빌드가 CPU를 채우면 설치가 몇 십 분씩 밀린다. 다른 프로그램과 같은 '보통'(4)으로 올린다.
function Set-NormalPriority($Task){
    if($Task.Settings.Priority -ne 7){return}
    $Task.Settings.Priority=4
    $null=Set-ScheduledTask -TaskName $Task.TaskName -TaskPath $Task.TaskPath -Settings $Task.Settings
}
# 6. GitHub 자동 처리 예약 작업. 5분마다 깨어나고, 할 일이 없으면 20분마다만 두 담당자의 PR·이슈를 확인한다. 1분 주기는 실행의 95% 이상이 할 일 없이 끝났다.
# 이미 있으면 그대로 두고, 예전 1분 주기만 5분으로 바꾼다. 실행 중인 처리는 끊기지 않는다.
try {
    $task='Agent-One GitHub autopilot'
    $starter=Join-Path $UpdaterRoot 'Start-AgentOne-Autopilot.ps1'
    $hidden=Join-Path $UpdaterRoot 'Run-Hidden.vbs'
    if(!(Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $starter) -and (Test-Path -LiteralPath $hidden)){
        $command="& '$($starter.Replace("'","''"))'; exit `$LASTEXITCODE"
        $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
        $action=New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\wscript.exe" -Argument "//B //NoLogo `"$hidden`" `"$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe`" $encoded"
        $trigger=New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
        $options=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 60) -StartWhenAvailable -Priority 4
        Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Settings $options -Description 'Agent-One이 두 담당자의 PR·이슈를 확인해 병합과 출시를 처리한다' | Out-Null
    }elseif($existing=Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue){
        $timed=@($existing.Triggers | Where-Object {$_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger'})
        if($timed.Count -eq 1 -and $timed[0].Repetition.Interval -eq 'PT1M'){
            $timed[0].Repetition.Interval='PT5M'
            $null=Set-ScheduledTask -TaskName $existing.TaskName -TaskPath $existing.TaskPath -Trigger $existing.Triggers
        }
        Set-NormalPriority $existing
    }
} catch {$failures.Add('autopilot: '+$_.Exception.Message)}
# 7. 결함 수정판을 빨리 설치하도록 서명 업데이트 예약 작업을 1시간이 아니라 10분마다 실행한다. 로그온 트리거와 다른 설정은 그대로 둔다.
try {
    $task=Get-ScheduledTask -TaskName 'Agent-One signed Windows update' -ErrorAction SilentlyContinue
    # 이 업데이트 폴더를 실행하는 작업만 바꾼다. 시험용 폴더나 다른 설치의 작업은 건드리지 않는다.
    if($task -and @($task.Actions | Where-Object {"$($_.Arguments)".IndexOf($UpdaterRoot.TrimEnd('\'),[StringComparison]::OrdinalIgnoreCase) -ge 0}).Count){
        $timed=@($task.Triggers | Where-Object {$_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger'})
        if($timed.Count -eq 1 -and $timed[0].Repetition.Interval -ne 'PT10M'){
            $timed[0].Repetition.Interval='PT10M'
            $null=Set-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Trigger $task.Triggers
        }
        # 봇 여럿이 빌드까지 돌려 PC가 느리면 12분 안에 설치를 마치지 못하고 끊긴다. 겹쳐 실행되지는 않으므로(IgnoreNew) 60분까지 준다.
        if($task.Settings.ExecutionTimeLimit -eq 'PT12M'){
            $task.Settings.ExecutionTimeLimit='PT60M'
            $null=Set-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Settings $task.Settings
        }
        Set-NormalPriority $task
    }
} catch {$failures.Add('update interval: '+$_.Exception.Message)}
# 8. 새로 설치한 것과 같은 결과가 되도록 이 판본의 설치 스크립트를 맞춤 모드로 한 번 다시 실행한다.
# 도구 연결, 훅, SOUL, 스킬과 역할 설정이 모두 같은 코드로 맞춰진다. 소유자가 고친 연결·스킬은 그대로 두고 기록한다.
try {
    $done=Read-Receipt 'setup-result.json'
    if($done.active -cne $active -or $done.state -cne 'reconciled'){
        $managerDir=Join-Path (Split-Path -Parent $settings.installRoot) "Distribution\managers\$active"
        $source=Get-ChildItem (Join-Path $UpdaterRoot 'releases\*\.install-*\Agent-One\manifest.sha256') -Force -ErrorAction SilentlyContinue |
            Where-Object {(Get-Content -LiteralPath $_.FullName -Raw).Trim().StartsWith($active)} | Select-Object -First 1
        if($source){
            # 서명을 확인한 배포본에서 이 판본의 설치 스크립트를 관리자 폴더에 채운다. 이미 있는 파일은 그대로 둔다.
            $null=New-Item -ItemType Directory -Path $managerDir -Force
            foreach($file in Get-ChildItem -Path (Join-Path $source.Directory.FullName 'platform\windows\*') -Include '*.ps1','*.mjs' -File){
                $target=Join-Path $managerDir $file.Name
                if(!(Test-Path -LiteralPath $target)){Copy-Item -LiteralPath $file.FullName -Destination $target}
            }
        }
        $setup=Join-Path $managerDir 'setup.ps1'
        $shell=if($pwsh){$pwsh}else{(Get-Command pwsh.exe -ErrorAction SilentlyContinue).Source}
        if(!(Test-Path -LiteralPath $setup) -or !(Test-Path -LiteralPath (Join-Path $managerDir 'stage-skills.mjs')) -or !$shell){
            Write-Receipt 'setup-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');active=$active;state='setup_unavailable'})
        } else {
            $errorLog=Join-Path $UpdaterRoot 'setup-error.log'
            # Windows PowerShell 5.1은 Stop일 때 자식의 오류 출력 한 줄에도 멈추므로 이 실행 동안만 푼다.
            $ErrorActionPreference='Continue'
            $raw=& $shell -NoProfile -NonInteractive -File $setup -Root $settings.installRoot -ConfigPath $settings.privateConfig `
                -NodePath $settings.node -OrcaPath $settings.orca -Manager (Join-Path $managerDir 'manage.ps1') -Reconcile 2>$errorLog
            $code=$LASTEXITCODE
            $ErrorActionPreference='Stop'
            # 실패하면 이유를 결과에 남긴다.
            $reason=if($code -ne 0 -and (Test-Path -LiteralPath $errorLog)){"$(Get-Content -LiteralPath $errorLog -Raw)" -replace '\x1b\[[0-9;]*m','' -replace '\s+',' '}
            $result=try {($raw | Select-Object -Last 1) | ConvertFrom-Json} catch {$null}
            # 스킬을 받지 못한 채 끝난 맞춤(skills_pending)은 끝난 것이 아니다. 기록하지 않아야 다음 실행이 같은 판본을 다시 받는다.
            $pending=@($result.roles | ForEach-Object {$_.unavailableSkills} | Where-Object {$_ -is [string] -and $_} | Sort-Object -Unique)
            $state=if($code -ne 0 -or !$result){'failed'}elseif($result.status -ceq 'skills_pending' -or $pending.Count){'skills_pending'}else{'reconciled'}
            Write-Receipt 'setup-result.json' ([pscustomobject]@{at=(Get-Date).ToString('o');active=$active;state=$state;status=$result.status;pendingSkills=$pending;kept=$result.kept;reason=$reason})
            if($state -ceq 'skills_pending'){throw ('Setup reconcile left skills pending: '+($pending -join ', '))}
            if($state -cne 'reconciled'){throw 'Setup reconcile failed'}
        }
    }
} catch {$failures.Add('setup: '+$_.Exception.Message)}
if($failures.Count){throw ($failures -join '; ')}
