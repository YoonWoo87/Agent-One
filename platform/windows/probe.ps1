# Windows Orca와 로컬 저장 환경의 공유 가능한 진단 결과를 출력한다.
#Requires -Version 7
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This probe requires native Windows.' }

function Invoke-OrcaJson([string[]]$Arguments, [switch]$LocalSettings) {
    if (-not $LocalSettings) { $Arguments += @('--environment', 'local') }
    try {
        (& $orca @Arguments --json 2>$null) -join [Environment]::NewLine | ConvertFrom-Json
    } catch {
        @{ ok = $false; error = @{ code = 'no_json_response' } }
    }
}

$orca = $env:ORCA_CLI_COMMAND
if (-not $orca) { $orca = (Get-Command orca.exe -ErrorAction SilentlyContinue).Source }
if (-not $orca) { throw 'Orca CLI is unavailable.' }
$orcaVersion = & $orca --version
if ($LASTEXITCODE -ne 0) { throw 'Orca CLI version query failed.' }

$runtime = Invoke-OrcaJson @('status')
$providers = Invoke-OrcaJson @('agent', 'installed')
$hooks = Invoke-OrcaJson @('agent', 'hooks', 'status') -LocalSettings
$bots = Invoke-OrcaJson @('bot', 'list')
$service = Invoke-OrcaJson @('serve', 'service', 'status')

$tailnet = @{ state = 'cli_missing' }
if (Get-Command tailscale.exe -ErrorAction SilentlyContinue) {
    $response = & tailscale.exe status --json 2>$null
    try {
        $status = ($response -join [Environment]::NewLine) | ConvertFrom-Json
        $tailnet = @{
            state = $status.BackendState
            hasTailnet = ($null -ne $status.CurrentTailnet)
            healthCount = @($status.Health | Where-Object { $_ }).Count
        }
    } catch { $tailnet = @{ state = 'unverified' } }
}

$smb = @{ mappingCount = $null; connectionCount = $null; queryErrors = @() }
foreach ($query in @('Get-SmbMapping', 'Get-SmbConnection')) {
    $key = @{ 'Get-SmbMapping' = 'mappingCount'; 'Get-SmbConnection' = 'connectionCount' }[$query]
    try {
        $smb[$key] = @(& $query -ErrorAction Stop).Count
    } catch {
        $smb.queryErrors += $query
    }
}

[ordered]@{
    os = [Runtime.InteropServices.RuntimeInformation]::OSDescription
    arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    powerShell = $PSVersionTable.PSVersion.ToString()
    orca = $orcaVersion
    runtime = @{
        ok = $runtime.ok
        appVersion = $runtime.result.runtime.appVersion
        running = $runtime.result.app.running
        reachable = $runtime.result.runtime.reachable
        error = $runtime.error.code
    }
    providers = @{
        ok = $providers.ok
        ids = @($providers.result.agents | ForEach-Object { $_.id })
        error = $providers.error.code
    }
    hooks = @{ ok = $hooks.ok; enabled = $hooks.result.enabled; error = $hooks.error.code }
    bots = @{
        ok = $bots.ok
        count = if ($bots.ok) { @($bots.result.bots | Where-Object { $_ }).Count }
        error = $bots.error.code
    }
    userService = @{ ok = $service.ok; error = $service.error.code }
    smb = $smb
    tailscale = $tailnet
} | ConvertTo-Json -Depth 5

if (-not ($runtime.ok -and $runtime.result.runtime.reachable -and $providers.ok)) {
    throw 'Local Orca runtime or provider discovery is unverified.'
}
