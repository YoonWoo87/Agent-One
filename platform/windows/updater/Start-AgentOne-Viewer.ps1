# 설치된 Agent-One 판본의 원문 뷰어를 등록된 포트에서 실행한다. 예약 작업이 5분마다 확인하고 꺼져 있으면 다시 켠다.
$ErrorActionPreference='Stop'
$settings=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'settings.json') -Raw | ConvertFrom-Json
$active=(Get-Content -LiteralPath (Join-Path $settings.installRoot 'installation.json') -Raw | ConvertFrom-Json).active
if($active -cnotmatch '^[a-f0-9]{64}$'){throw 'Invalid active Agent-One manifest'}
$manager=Join-Path (Split-Path -Parent $settings.installRoot) "Distribution\managers\$active\manage.ps1"
$resolver=Join-Path (Split-Path -Parent $settings.portRegistry) 'Resolve-ProjectPorts.ps1'
$pwsh=Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending |
    ForEach-Object {Join-Path $_.InstallLocation 'dependencies\native\powershell\pwsh.exe'} |
    Where-Object {Test-Path -LiteralPath $_ -PathType Leaf} | Select-Object -First 1
if(!$pwsh){throw 'PowerShell 7 is unavailable for the viewer'}
& $pwsh -NoProfile -NonInteractive -File $manager -Action Operate -Root $settings.installRoot -NodePath $settings.node -OrcaPath $settings.orca -ConfigPath $settings.privateConfig -Mode viewer -PortResolver ([IO.Path]::GetFullPath($resolver))
exit $LASTEXITCODE
