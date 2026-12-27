# 예약 작업이 5분마다 실행한다. 설치된 판본의 GitHub 자동 처리를 한 번 돌리고(할 일이 없으면 20분마다만 GitHub를 읽는다) 결과를 기록한다.
$ErrorActionPreference='Stop'
$settings=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'settings.json') -Raw | ConvertFrom-Json
# 이 PC에서만 끄려면 settings.json에 "autopilot": "off"를 넣는다. 양쪽 PC를 모두 멈추려면 GitHub에 auto:paused 라벨을 쓴다.
if($settings.autopilot -ceq 'off'){exit 0}
$active=(Get-Content -LiteralPath (Join-Path $settings.installRoot 'installation.json') -Raw | ConvertFrom-Json).active
if($active -cnotmatch '^[a-f0-9]{64}$'){throw 'Invalid active Agent-One manifest'}
$script=Join-Path $settings.installRoot "releases\$active\packages\runtime\github-autopilot.mjs"
if(!(Test-Path -LiteralPath $script -PathType Leaf)){exit 0}
$bots=Join-Path $env:USERPROFILE '.orca\bots'
# 알림은 Sonnet 개발 PM의 전용 대화가 받고(비서의 무거운 문맥을 알림마다 읽지 않게), 그 대화가 없으면 비서 Home Chat이 열어 준다.
function Find-RoleBot([string]$role){
    $found=Get-ChildItem -LiteralPath $bots -Directory | Where-Object {
        $soul=Join-Path $_.FullName 'SOUL.md'
        (Test-Path -LiteralPath $soul -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $_.FullName 'bot.json')) -and
            [IO.File]::ReadAllText($soul) -cmatch "(?m)^Agent-One 역할 ID: $role\s*$"
    } | Select-Object -First 1
    if($found){(Get-Content -LiteralPath (Join-Path $found.FullName 'bot.json') -Raw | ConvertFrom-Json).id}else{$null}
}
$secretary=Find-RoleBot 'secretary'
$pm=Find-RoleBot 'software_pm'
$botId=if($pm -and $secretary){"$pm,$secretary"}elseif($pm){$pm}elseif($secretary){$secretary}else{'none'}
$git=(Get-Command git.exe -ErrorAction Stop).Source
$env:AGENT_ONE_PWSH=Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending |
    ForEach-Object {Join-Path $_.InstallLocation 'dependencies\native\powershell\pwsh.exe'} |
    Where-Object {Test-Path -LiteralPath $_ -PathType Leaf} | Select-Object -First 1
$arguments=@($script,(Join-Path $PSScriptRoot 'autopilot.json'),'windows',$settings.gh,$settings.orca,$botId,$git)
if($settings.agentOneRepo){$arguments+=$settings.agentOneRepo}
$log=Join-Path $PSScriptRoot 'autopilot.log'
if((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 1MB){Move-Item -LiteralPath $log -Destination "$log.1" -Force}
# 자식 프로그램의 오류 출력이 이 스크립트를 중단시키지 않게 하고, 결과는 종료 코드로 판정한다.
$ErrorActionPreference='Continue'
$output=& $settings.node @arguments 2>&1
$code=$LASTEXITCODE
Add-Content -LiteralPath $log -Value ("{0} exit={1} {2}" -f (Get-Date).ToString('o'),$code,(($output | Out-String).Trim())) -Encoding utf8
# dev에 병합했으면 10분 확인을 기다리지 않고 dev 빌드(보통 1분 안)가 끝날 즈음 업데이트 작업을 바로 시작한다. 이미 돌고 있으면 그 실행이 dev-merged 파일을 보고 끝난 뒤 바로 한 번 더 확인한다.
if($settings.channel -ceq 'dev' -and "$output" -cmatch '"type":"merge","target":\d+,"ok":true'){
    Start-Sleep -Seconds 75
    Set-Content -LiteralPath (Join-Path $PSScriptRoot 'dev-merged') -Value (Get-Date).ToString('o')
    Start-ScheduledTask -TaskName 'Agent-One signed Windows update' -ErrorAction SilentlyContinue
}
exit $code
