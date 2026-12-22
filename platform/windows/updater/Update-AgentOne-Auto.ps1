# 예약 작업이 실행한다. 서명된 새 정식판을 Orca가 조용할 때 설치하고, 설치된 판본의 업데이트 뒤 단계를 실행한다.
$ErrorActionPreference='Stop'
# 자동 처리가 dev에 병합하면 dev-merged 파일을 새로 쓴다. 이 실행 도중에 병합됐으면 다음 예약을 기다리지 않고 바로 한 번 더 확인한다.
$merged=Join-Path $PSScriptRoot 'dev-merged'
do {
    $started=Get-Date
    $updateError=$null
    & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File (Join-Path $PSScriptRoot 'Update-AgentOne.ps1')
    if($LASTEXITCODE -ne 0){$updateError=$LASTEXITCODE}
    $settings=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'settings.json') -Raw | ConvertFrom-Json
    $active=(Get-Content -LiteralPath (Join-Path $settings.installRoot 'installation.json') -Raw | ConvertFrom-Json).active
    if($active -cnotmatch '^[a-f0-9]{64}$'){throw 'Invalid active Agent-One manifest'}
    # 업데이트 뒤 할 일은 서명된 판본 안의 스크립트가 맡는다. 이 PC에서 따로 고치지 않는다.
    $after=Join-Path $settings.installRoot "releases\$active\platform\windows\updater\After-Update.ps1"
    if(Test-Path -LiteralPath $after -PathType Leaf){
        try { & $after -UpdaterRoot $PSScriptRoot } catch { if(!$updateError){$updateError=1} }
    }
} while((Test-Path -LiteralPath $merged) -and (Get-Item -LiteralPath $merged).LastWriteTime -gt $started)
if($updateError){exit $updateError}
