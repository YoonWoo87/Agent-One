# Windows 로컬 보안 입력으로 대시보드 전용 로그인 정보를 저장한다.
#Requires -Version 7.2
$ErrorActionPreference='Stop'
$dashboard=Join-Path $env:LOCALAPPDATA 'Agent-One\Dashboard'
$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted=@($owner.Value,'S-1-5-18','S-1-5-32-544')
$directory=Get-Item -LiteralPath $dashboard -Force
$acl=Get-Acl -LiteralPath $dashboard
if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value -or
    @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) |
      Where-Object {$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $trusted}).Count) {
    throw '대시보드 폴더의 소유자 권한을 확인할 수 없습니다.'
}

$settings=Get-Content -LiteralPath (Join-Path $dashboard 'settings.json') -Raw | ConvertFrom-Json
$origin=[Uri]$settings.origin
if ($origin.Scheme -ne 'https' -or $origin.UserInfo -or $origin.AbsolutePath -ne '/' -or
    $origin.Host -notlike '*.ts.net') { throw '대시보드 사설 HTTPS 주소를 확인할 수 없습니다.' }
$healthUri="http://127.0.0.1:$($settings.port)/__agent_one_dashboard_health"
function Read-DashboardHealth {
    try { Invoke-RestMethod $healthUri -NoProxy -TimeoutSec 2 }
    catch { $null }
}
function Confirm-DashboardHealth {
    $health=Read-DashboardHealth
    if (!$health) {
        $task=Get-ScheduledTask -TaskName 'Agent-One Dashboard'
        if ($task.State -ne 'Running') { Start-ScheduledTask -InputObject $task }
        Write-Host '대시보드를 시작하는 중입니다.'
        foreach ($attempt in 1..20) {
            Start-Sleep -Milliseconds 400
            $health=Read-DashboardHealth
            if ($health) { break }
        }
        if (!$health) { throw '대시보드가 시작되지 않았습니다. 창의 오류 내용을 확인해 주세요.' }
    }
    if ($health.credentialSchema -ne 1) { throw '새 로그인 설정을 지원하는 대시보드가 실행 중이어야 합니다.' }
}
Confirm-DashboardHealth
$path=Join-Path $dashboard 'credentials.json'
$temp=Join-Path $dashboard ('credentials-'+[guid]::NewGuid().ToString('N')+'.tmp')
$lock=[IO.File]::Open((Join-Path $dashboard 'credential-setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $before=$null
    if (Test-Path -LiteralPath $path) {
        if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw '기존 대시보드 로그인 파일이 연결 경로입니다.'
        }
        $before=[IO.File]::ReadAllBytes($path)
    }
    do {$username=Read-Host '새 대시보드 아이디 (영문·숫자·점·밑줄·하이픈)'}
    until ($username -cmatch '^[A-Za-z0-9._-]{1,64}$')
    do {
        $entry=Read-Host '새 비밀번호 (12자 이상)' -AsSecureString
        $confirm=Read-Host '새 비밀번호 다시 입력' -AsSecureString
        $password=ConvertFrom-SecureString $entry -AsPlainText
        $confirmation=ConvertFrom-SecureString $confirm -AsPlainText
        $entry.Dispose()
        $confirm.Dispose()
        $valid=($password -ceq $confirmation -and $password.Length -ge 12 -and
            [Text.Encoding]::UTF8.GetByteCount($password) -le 512 -and !$password.Contains([char]0))
        if (!$valid) {Write-Host '입력한 두 비밀번호와 길이를 다시 확인해 주세요.'}
    } until ($valid)
    $salt=[Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
    $verifier=[Security.Cryptography.Rfc2898DeriveBytes]::Pbkdf2($password,$salt,600000,'SHA256',32)
    $record=[ordered]@{schema=1;username=$username;salt=[Convert]::ToHexString($salt).ToLowerInvariant()
        verifier=[Convert]::ToHexString($verifier).ToLowerInvariant()}
    Confirm-DashboardHealth
    [IO.File]::WriteAllText($temp,($record | ConvertTo-Json -Compress))
    [IO.File]::Move($temp,$path,$true)
    try {
        $authorization='Basic '+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("${username}:$password"))
        $request=@{Uri=$origin;Headers=@{Authorization=$authorization};SkipHttpErrorCheck=$true;MaximumRedirection=0;TimeoutSec=15}
        $result=Invoke-WebRequest @request
        if ($result.StatusCode -ne 200) {throw '새 로그인 확인 실패'}
    } catch {
        if ($null -eq $before) {[IO.File]::Delete($path)}
        else {
            [IO.File]::WriteAllBytes($temp,$before)
            [IO.File]::Move($temp,$path,$true)
        }
        throw '새 로그인 확인에 실패했습니다. 이전 인증 설정을 복구했습니다.'
    }
    [IO.File]::WriteAllText((Join-Path $dashboard 'credential-change-receipt.json'),
        (@{schema=1;at=[DateTime]::UtcNow.ToString('o');status='verified'} | ConvertTo-Json -Compress))
    Write-Host '대시보드 새 로그인 확인 완료.'
} finally {
    $password=$confirmation=$authorization=$null
    $lock.Dispose()
    [IO.File]::Delete($temp)
}
