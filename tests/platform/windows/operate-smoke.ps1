# Windows 운영 명령이 검증된 설치물과 사용자 전용 설정에서만 실행되는지 확인한다.
#Requires -Version 7
param([Parameter(Mandatory)][string]$NodePath,[Parameter(Mandatory)][string]$OrcaPath)
$ErrorActionPreference='Stop'
$manager=(Resolve-Path 'platform/windows/manage.ps1').Path
$packager=(Resolve-Path 'platform/windows/package-release.ps1').Path
$scratch=[IO.Directory]::CreateTempSubdirectory('agent-one-operate-')
$installed=Join-Path $scratch.FullName '설치 파일'
$private=Join-Path $scratch.FullName '개인 상태'
$config=Join-Path $private 'config.json'
$pwsh=(Get-Process -Id $PID).Path

function Invoke-Operation([string[]]$Arguments,[string]$InputText){
    $process=[Diagnostics.ProcessStartInfo]::new($pwsh)
    foreach($argument in @('-NoProfile','-NonInteractive','-File',$manager,'-Root',$installed,
        '-NodePath',$NodePath,'-OrcaPath',$OrcaPath)+$Arguments){$process.ArgumentList.Add($argument)}
    $process.RedirectStandardInput=$true
    $process.RedirectStandardOutput=$true
    $process.RedirectStandardError=$true
    $child=[Diagnostics.Process]::Start($process)
    try {
        $child.StandardInput.WriteLine($InputText)
        $child.StandardInput.Close()
        $output=$child.StandardOutput.ReadToEndAsync()
        $errorText=$child.StandardError.ReadToEndAsync()
        if(!$child.WaitForExit(30000)){$child.Kill($true);throw 'Windows operation did not exit'}
        [pscustomobject]@{code=$child.ExitCode;output=$output.Result;error=$errorText.Result}
    } finally {$child.Dispose()}
}

try {
    $source=Join-Path $scratch.FullName 'source'
    $package=Join-Path $scratch.FullName 'package'
    $entry='platform/windows/operate.mjs'
    $sourceEntry=Join-Path $source $entry
    $null=[IO.Directory]::CreateDirectory((Split-Path -Parent $sourceEntry))
    [IO.File]::WriteAllText($sourceEntry,@'
// 선택된 런처로 전달되는 운영 입력을 확인하는 시험 엔트리다.
import { readFileSync } from "node:fs";
const [config, mode, orca] = process.argv.slice(2);
console.log(JSON.stringify({ mode, orca, config: JSON.parse(readFileSync(config)), input: JSON.parse(readFileSync(0, "utf8")) }));
'@)
    $packageArgs=@{Source=$source;Output=$package;Entrypoint=$entry;Files=@($entry);CoreCommit=('a'*40);
        ContractRef='fixture:operate';NodeVersion=((& $NodePath --version)-join '').TrimStart('v');OrcaVersion='1.4.285'}
    $manifest=& $packager @packageArgs | ConvertFrom-Json
    $setup=Invoke-Operation @('-Action','Install','-Package',$package,'-ManifestSha256',$manifest.manifestSha256) '{}'
    if($setup.code){throw $setup.error}
    $diagnosis=Invoke-Operation @('-Action','Diagnose') '{}'
    $observed=((& $OrcaPath --version)-join '').Trim()
    if($diagnosis.code -or ($diagnosis.output | ConvertFrom-Json).installedOrca -cne $observed){throw 'The runtime rejected the active Orca build'}

    $null=[IO.Directory]::CreateDirectory($private)
    $owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl=Get-Acl -LiteralPath $private
    $acl.SetOwner($owner)
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    Set-Acl -LiteralPath $private -AclObject $acl
    [IO.File]::WriteAllText($config,'{"project":"fixture"}')
    $acl=Get-Acl -LiteralPath $config
    $acl.SetOwner($owner)
    Set-Acl -LiteralPath $config -AclObject $acl
    $request='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
    $invocation=@('-Action','Operate','-Mode','producer','-ConfigPath',$config)
    $started=Invoke-Operation $invocation $request
    if($started.code){throw $started.error}
    $answer=$started.output|ConvertFrom-Json
    if($answer.mode -ne 'producer' -or $answer.orca -ne $OrcaPath -or $answer.config.project -ne 'fixture' -or $answer.input.method -ne 'tools/list'){
        throw 'Operational launcher changed its private config, runtime mode, or standard input'
    }

    $stopArgs=@('-Action','Operate','-Mode','item-turn-end','-ConfigPath',$config,'-ManifestSha256')
    $turn=Invoke-Operation ($stopArgs+@($manifest.manifestSha256)) $request
    if($turn.code -or ($turn.output|ConvertFrom-Json).mode -cne 'item-turn-end'){throw 'Registered Stop release did not run'}
    $stale=Invoke-Operation ($stopArgs+@(('b'*64))) $request
    if($stale.code -or $stale.output){throw 'A stale Stop hook ran after the selected release changed'}

    $viewer=Invoke-Operation @('-Action','Operate','-Mode','viewer','-ConfigPath',$config) $request
    if(!$viewer.code -or $viewer.error -notmatch 'registered Windows viewer port resolver'){throw 'Viewer must require the registered port resolver'}
    $acl=Get-Acl -LiteralPath $config
    $everyone=[Security.Principal.SecurityIdentifier]::new('S-1-1-0')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone,'Read','Allow'))
    Set-Acl -LiteralPath $config -AclObject $acl
    $unsafe=Invoke-Operation $invocation $request
    if(!$unsafe.code -or $unsafe.error -notmatch 'ACLs must be private'){throw 'Windows accepted a configuration readable by other users'}
    [pscustomobject]@{activeReleaseVerified=$true;standardInputPreserved=$true;publicConfigRejected=$true;viewerPortResolverRequired=$true}|ConvertTo-Json -Compress
} finally {
    $resolved=(Resolve-Path -LiteralPath $scratch.FullName).Path
    if($resolved -ne $scratch.FullName -or (Split-Path -Parent $resolved) -ne ([IO.Path]::GetTempPath().TrimEnd('\'))){throw 'Refusing to remove files outside the test directory'}
    $scratch.Delete($true)
}
