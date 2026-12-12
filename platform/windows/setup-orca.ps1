# Orca의 보고 수신함과 소유자 승인용 봇 생성 요청을 초기 설정에 연결한다.

function Get-SetupBots {
    $inventory=(Invoke-Orca @('bot','list')).bots
    $result=@{}
    foreach($role in $names.Keys){
        $matches=@($inventory | Where-Object name -CEQ $names[$role])
        if($matches.Count -gt 1){throw "Ambiguous Orca bot for $role"}
        if($matches.Count -eq 1){
            if($matches[0].paused){throw "Resume the existing Orca bot for $role"}
            $result[$role]=$matches[0]
        }
    }
    if($Reconcile){
        # 맞춤 모드에서는 이름을 바꾼 봇도 SOUL에 적힌 역할 ID로 찾는다.
        foreach($folder in Get-ChildItem -LiteralPath $OrcaBots -Directory -Force -ErrorAction SilentlyContinue){
            $soul=Join-Path $folder.FullName 'SOUL.md'; $meta=Join-Path $folder.FullName 'bot.json'
            if(($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) -or !(Test-Path -LiteralPath $soul -PathType Leaf) -or
                !(Test-Path -LiteralPath $meta -PathType Leaf)){continue}
            $marker=[regex]::Match([IO.File]::ReadAllText($soul),'(?m)^Agent-One 역할 ID: ([a-z_]+)\s*$')
            if(!$marker.Success){continue}
            $role=$marker.Groups[1].Value
            if(!$names.Contains($role) -or $result.ContainsKey($role)){continue}
            $id=([IO.File]::ReadAllText($meta) | ConvertFrom-Json).id
            $matches=@($inventory | Where-Object id -CEQ $id)
            if($matches.Count -eq 1 -and !$matches[0].paused){
                $result[$role]=$matches[0]
                $names[$role]=$matches[0].name
            }
        }
    }
    return $result
}

# Orca는 만들어진 봇의 에이전트를 CLI로 바꾸지 않으므로 선택과 실제 봇을 대조만 한다.
function Confirm-RoleProviders($Choices,$Bindings){
    foreach($role in $Choices.Keys){
        if(!$names.Contains($role)){throw 'Unknown Agent-One role in the provider mapping'}
        if($Choices[$role] -ceq 'gemini'){
            throw 'Gemini roles run on the Orca agent antigravity. Gemini CLI has no verified Orca worker or model support'
        }
        if($Choices[$role] -cnotin $roleAgents.Keys){throw "Choose codex, claude or antigravity for $role"}
    }
    $used=@(@($Choices.Values)+@($Bindings.Values.agent) | Where-Object {$_ -cin $roleAgents.Keys -and $_ -cne 'codex'} | Sort-Object -Unique)
    if($used.Count){
        $installed=@((Invoke-Orca @('agent','installed')).agents.id)
        foreach($agent in $used){
            if($agent -cnotin $installed){throw "Orca does not find the $agent CLI on this PC"}
        }
    }
    foreach($role in $Choices.Keys){
        if($Bindings[$role] -and $Bindings[$role].agent -cne $Choices[$role]){
            throw "The existing $role bot runs on $($Bindings[$role].agent). Change its agent to $($Choices[$role]) in Orca bot settings, then run setup again"
        }
    }
}

function Confirm-SetupReport($Report){
    if($Report.runId -cnotmatch '^run_[a-zA-Z0-9]+$' -or $Report.senderHandle -cnotmatch '^term_[a-zA-Z0-9_-]+$'){
        throw 'Use a local Orca report Run and its sender'
    }
    $run=(Invoke-Orca @('orchestration','run-show','--id',$Report.runId,'--full')).run
    if($run.id -cne $Report.runId -or $run.coordinator_handle -cne $Report.senderHandle){
        throw 'The configured report sender does not own its Orca Run'
    }
}

function Get-SetupReport {
    if(Test-Path -LiteralPath $ConfigPath -PathType Leaf){return (Read-JsonFile $ConfigPath).report}
    if($OwnerSettings){
        $inputs=Read-JsonFile $OwnerSettings
        if($inputs.report){return $inputs.report}
    }
    if(!$ReportWorkspace){return}
    if(![IO.Path]::IsPathFullyQualified($ReportWorkspace)){throw 'Use the absolute path of a local Orca workspace'}
    $selector='path:'+[IO.Path]::GetFullPath($ReportWorkspace)
    $title='Agent-One reports '+(Get-SetupFingerprint $Root).Substring(0,12)
    $rows=Invoke-Orca @('terminal','list','--worktree',$selector,'--limit','100')
    if($rows.truncated){throw 'The Orca workspace terminal list is incomplete'}
    $terminals=@($rows.terminals | Where-Object {$_.title -ceq $title -or $_.paneTitle -ceq $title})
    if($terminals.Count -gt 1){throw 'More than one Orca terminal has the dedicated report title'}
    if($terminals.Count -eq 1){
        $terminal=$terminals[0]
        if(!$terminal.connected -or $terminal.orphaned){throw 'The dedicated report terminal is disconnected'}
    } else {
        $terminal=(Invoke-Orca @('terminal','create','--worktree',$selector,'--title',$title,'--keep-open')).terminal
    }
    if($terminal.handle -cnotmatch '^term_[a-zA-Z0-9_-]+$'){throw 'Orca did not return a report terminal handle'}
    $objective='Agent-One setup and reports'
    $run=(Invoke-Orca @('orchestration','run-current','--from',$terminal.handle,'--full')).run
    if($run -and $run.objective -cne $objective){throw 'The report terminal is bound to another Orca Run'}
    if(!$run){
        $run=(Invoke-Orca @('orchestration','run-create','--from',$terminal.handle,'--objective',$objective,'--full')).run
    }
    $report=@{runId=$run.id;senderHandle=$terminal.handle}
    Confirm-SetupReport $report
    return $report
}

function Request-SetupBots($Report,$Bot,[string[]]$Missing){
    Confirm-SetupReport $Report
    $plan=Join-Path $Root ('bot-offer-'+(Get-SetupFingerprint ($Bot.id+'|'+($names.Values -join '|')))+'.json')
    if(Get-Item -LiteralPath $plan -Force -ErrorAction SilentlyContinue){return (Read-JsonFile $plan).status}
    $payload=[ordered]@{status='offer_unconfirmed'; roles=$Missing}
    $claim=[IO.File]::Open($plan,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try {
        $bytes=[Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress))
        $claim.Write($bytes)
        $claim.Flush($true)
    } finally {$claim.Dispose()}
    $planNames=@($Missing | ForEach-Object {
        [ordered]@{name=$names[$_];role=$_;purpose=$roles[$_].displayName;agent=if($RoleProviders[$_]){$RoleProviders[$_]}else{'codex'}} })
    $body='Agent-One 소유자가 실행한 첫 설정입니다. 현재 로컬 봇 목록을 먼저 확인하세요. '+
        '아래 이름 중 없는 봇에만 공식 orca bot create --offer 승인 카드를 한 장씩 올리세요. '+
        '카드의 이름, 목적, agent는 각 항목에 주어진 값을 사용하세요. 이름이 이미 있거나 카드가 대기 중이면 재생성하지 마세요. '+
        '카드 생성 외의 작업과 도구·스킬 설정은 설치 프로그램이 이어갑니다.'+[Environment]::NewLine+
        (ConvertTo-Json -InputObject $planNames -Compress)
    $bodyFile=Join-Path $Root ('.agent-one-offer-'+[guid]::NewGuid().ToString('N')+'.txt')
    try {
        [IO.File]::WriteAllText($bodyFile,$body)
        $sent=Invoke-Orca @('orchestration','send','--to',('bot:'+$Bot.id),'--type','handoff','--subject','Agent-One 역할 생성 승인',
            '--from',$Report.senderHandle,'--run',$Report.runId,'--body-file',$bodyFile,'--full')
        $payload.status='waiting_for_bot_approval'
        if($sent.message.id -cmatch '^msg_[a-zA-Z0-9]+$'){$payload.messageId=$sent.message.id}
        Set-VerifiedFile $plan ([Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress)))
    } catch {
        Write-Verbose 'The offer request was not confirmed. Inspect the provisioning bot before retrying.'
    } finally {[IO.File]::Delete($bodyFile)}
    return $payload.status
}

function Set-SetupSoul([string]$Path,[string]$Role,[string]$RoleText,[string]$Policy){
    $utf8=[Text.UTF8Encoding]::new($false,$true)
    $text=''
    if(Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue){
        $file=Confirm-PlainPath $Path $false
        # Decode strictly, including any UTF-8 BOM so writing preserves it.
        $text=$utf8.GetString([IO.File]::ReadAllBytes($file.FullName))
    }
    $original=$text
    $newline=if($text.Contains("`r`n")){"`r`n"}elseif($text.Contains("`n")){"`n"}else{[Environment]::NewLine}
    $body=($RoleText.TrimEnd() -replace '\r?\n',$newline)
    $prefix="<!-- Agent-One role $Role "
    $suffix="<!-- end Agent-One role $Role -->"
    $pattern=[regex]::Escape($prefix)+'(?<hash>[a-f0-9]{64}) -->\r?\n(?<body>[\s\S]*?)\r?\n'+[regex]::Escape($suffix)
    $blocks=[regex]::Matches($text,$pattern)
    $hash=Get-SetupFingerprint ($body.Replace("`r`n","`n"))
    $block=$prefix+$hash+' -->'+$newline+$body+$newline+$suffix
    $instructions='verified'
    if($text.Contains($prefix) -or $text.Contains($suffix)){
        if($blocks.Count -eq 1 -and ([regex]::Matches($text,[regex]::Escape($prefix))).Count -eq 1 -and
            ([regex]::Matches($text,[regex]::Escape($suffix))).Count -eq 1 -and
            (Get-SetupFingerprint ($blocks[0].Groups['body'].Value.Replace("`r`n","`n"))) -ceq $blocks[0].Groups['hash'].Value){
            $text=$text.Remove($blocks[0].Index,$blocks[0].Length).Insert($blocks[0].Index,$block)
        } else {$instructions='preserved_custom'}
    } else {
        # Adopt an exact unmarked installation, keeping all surrounding user text.
        $escapedLines=@(($RoleText.TrimEnd() -split '\r?\n') | ForEach-Object {[regex]::Escape($_)})
        $legacy=$escapedLines -join '\r?\n'
        $matches=[regex]::Matches($text,$legacy)
        if($matches.Count -eq 1){
            $text=$text.Remove($matches[0].Index,$matches[0].Length).Insert($matches[0].Index,$block)
        } elseif($text.Contains("Agent-One 역할 ID: $Role") -or $matches.Count -gt 1){
            $instructions='preserved_custom'
        } else {
            if($text.Length){$text+=$newline+$newline}
            $text+=$block+$newline
        }
    }
    $policyState='unavailable'
    if($Policy){
        $policyBody=$Policy.TrimEnd() -replace '\r?\n',$newline
        $lines=$text.TrimStart([char]0xFEFF).Replace("`r`n","`n").Split("`n")
        $heading=($policyBody -split '\r?\n',2)[0]
        if($lines -cnotcontains $heading){$text+=$newline+$policyBody+$newline}
        $policyState=if($text.Replace("`r`n","`n").Contains($policyBody.Replace("`r`n","`n"))){'verified'}else{'preserved_custom'}
    }
    if(![string]::Equals($text,$original,[StringComparison]::Ordinal)){ Set-VerifiedFile $Path ($utf8.GetBytes($text)) }
    return @{instructions=$instructions;sessionPolicy=$policyState}
}
