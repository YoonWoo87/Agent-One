# Windows에 등록된 PowerShell 7을 찾아 같은 역할의 Agent-One 관리자를 실행한다.
#Requires -Version 5.1
param(
    [Parameter(Mandatory)][string]$Manager,
    [Parameter(Mandatory)][ValidateSet('Operate')][string]$Action,
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$NodePath,
    [Parameter(Mandatory)][string]$OrcaPath,
    [Parameter(Mandatory)][string]$ConfigPath,
    [Parameter(Mandatory)][ValidateSet('producer','evaluator','librarian')][string]$Mode
)
$ErrorActionPreference='Stop'
$programs=[Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
$shellPath=Join-Path $programs 'PowerShell\7\pwsh.exe'
if(![IO.File]::Exists($shellPath)){
    Import-Module (Join-Path $PSHOME 'Modules\Appx\Appx.psd1')
    $store=(Join-Path $programs 'WindowsApps')+'\'
    $shellPath=$null
    $packages=Appx\Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime.*' |
        Where-Object {$_.PublisherId -ceq '3k8sg7r9htsxt' -and $_.InstallLocation -and
            $_.InstallLocation.StartsWith($store,[StringComparison]::OrdinalIgnoreCase)} |
        Sort-Object {[version]$_.Version} -Descending
    foreach($package in $packages){
        $candidate=Join-Path $package.InstallLocation 'dependencies\native\powershell\pwsh.exe'
        if([IO.File]::Exists($candidate)){$shellPath=$candidate;break}
    }
}
if(!$shellPath){throw 'A registered Codex runtime or a standard PowerShell 7 installation is required'}
& $shellPath -NoProfile -NonInteractive -File $Manager -Action $Action -Root $Root -NodePath $NodePath -OrcaPath $OrcaPath -ConfigPath $ConfigPath -Mode $Mode
exit $LASTEXITCODE
