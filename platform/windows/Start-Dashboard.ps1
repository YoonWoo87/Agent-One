# 중앙 포트 배정과 개인 파일 권한을 확인한 뒤 Windows 대시보드를 시작한다.
#Requires -Version 5.1
param(
    [Parameter(Mandatory)][string]$RegistryResolver,
    [Parameter(Mandatory)][string]$NodePath,
    [Parameter(Mandatory)][string]$OrcaPath,
    [Parameter(Mandatory)][string]$GitHubPath,
    [switch]$AutoUpdate
)
$ErrorActionPreference='Stop'
. $RegistryResolver -RegistryPath (Join-Path (Split-Path -Parent $RegistryResolver) 'port-registry.json')
$port=Get-ProjectPort -Project agent-one -Profile dashboard-windows -Service viewer
$httpsPort=Get-ProjectPort -Project agent-one -Profile dashboard-windows -Service serve-https
$coreViewerPort=$null
try { $coreViewerPort=Get-ProjectPort -Project agent-one -Profile i02-windows -Service viewer } catch { }
Assert-ProjectPortsAvailable -Project agent-one -Profile dashboard-windows -ExcludePort $httpsPort
$base=Join-Path $env:LOCALAPPDATA 'Agent-One'
$dashboard=Join-Path $base 'Dashboard'
$production=Join-Path $base 'Production'
$database=Join-Path $production 'runtime.sqlite'
$config=Join-Path $production 'config.json'
$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted=@($owner,'S-1-5-18','S-1-5-32-544')
foreach($path in @($dashboard,$production,$database,$config)) {
    $item=Get-Item -LiteralPath $path -Force
    if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Dashboard paths cannot use reparse points'}
    $parent=if($item -is [IO.FileInfo]){$item.Directory}else{$item.Parent}
    for($ancestor=$parent; $ancestor; $ancestor=$ancestor.Parent) {
        if($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Dashboard paths cannot use reparse points'}
    }
    $acl=Get-Acl -LiteralPath $path
    $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted -or
        @($rules | Where-Object {$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $trusted}).Count){
        throw 'Dashboard paths must be private to the Windows owner'
    }
}
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
# PC를 켠 직후에는 Tailscale이 아직 연결 중이므로 5분까지 기다린다.
$status=$null
for($attempt=0;$attempt -lt 60 -and !($status -and $status.BackendState -eq 'Running' -and $status.Self.DNSName);$attempt++){
    if($attempt){Start-Sleep -Seconds 5}
    try{$status=ConvertFrom-Json -InputObject ((tailscale status --json --peers=false) -join "`n") -ErrorAction Stop}
    catch{$status=$null}
}
if(!$status -or $status.BackendState -ne 'Running' -or !$status.Self.DNSName){throw 'Tailscale must be online'}
$hostName=$status.Self.DNSName.TrimEnd('.')
$legacyOrigin="https://${hostName}:$httpsPort"
$serveLines=tailscale serve status --json
if($LASTEXITCODE -ne 0){throw 'Tailscale Serve status query failed'}
try{$serve=ConvertFrom-Json -InputObject ($serveLines -join "`n") -ErrorAction Stop}
catch{throw 'Could not decode the local Tailscale Serve status'}
$defaultAuthority="${hostName}:443"
$web=if($serve){$serve.PSObject.Properties['Web']}
$defaultRoute=if($web){$web.Value.PSObject.Properties[$defaultAuthority]}
$rootRoute=if($defaultRoute){$defaultRoute.Value.Handlers.PSObject.Properties['/']}
$rootProxy=if($rootRoute){$rootRoute.Value.PSObject.Properties['Proxy']}
$funnel=if($serve){$serve.PSObject.Properties['AllowFunnel']}
$defaultFunnel=if($funnel){$funnel.Value.PSObject.Properties[$defaultAuthority]}
$shortAddress=$rootProxy -and $rootProxy.Value -eq "http://127.0.0.1:$port" -and
    !($defaultFunnel -and $defaultFunnel.Value)
$settingsPath=Join-Path $dashboard 'settings.json'
$settings=[ordered]@{
    origin=$(if($shortAddress){"https://$hostName"}else{$legacyOrigin})
    legacyOrigin=$(if($shortAddress){$legacyOrigin})
    port=$port; autoUpdate=$AutoUpdate.IsPresent
    productionConfig=$config; database=$database; coreInstall=(Join-Path $base 'Runtime')
    coreViewerPort=$coreViewerPort
    orcaExecutable=$OrcaPath; github=$GitHubPath
    sshKeygen=(Get-Command ssh-keygen.exe).Source; tar=(Get-Command tar.exe).Source
    releaseKey=(Join-Path $dashboard 'agent-one-release-ed25519.pub')
}
$settings | ConvertTo-Json | Set-Content -LiteralPath $settingsPath -Encoding utf8
$process=New-Object Diagnostics.ProcessStartInfo
$process.FileName=$NodePath
$process.Arguments='"'+(Join-Path $dashboard 'dashboard-supervisor.mjs')+'" "'+$settingsPath+'"'
$process.WorkingDirectory=$dashboard
$process.UseShellExecute=$false
$process.CreateNoWindow=$true
$supervisor=[Diagnostics.Process]::Start($process)
try {
    $supervisor.WaitForExit()
    if ($supervisor.ExitCode -eq -1073741510) { exit 1 }
    exit $supervisor.ExitCode
} finally {
    $supervisor.Dispose()
}
