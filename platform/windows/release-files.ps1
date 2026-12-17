# Windows 릴리스 경로, 재분석 지점과 파일 해시를 검사한다.
function Confirm-PlainPath([string]$Path,[bool]$Directory){
    $entry=Get-Item -LiteralPath $Path -Force
    if($entry.PSIsContainer -ne $Directory -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)){
        throw 'Unexpected file type or reparse point'
    }
    $entry
}
# 확인한 폴더를 프로세스 안에서 기억하는 캐시는 기본으로 꺼 둔다. 설치·준비·패키징은 폴더를 지우고 다시 만들기 때문에 매번 다시 확인해야 한다.
function Enable-PlainTreeCache{
    $script:ConfirmedPlainDirectories=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
}
function Confirm-PlainTree([string]$Directory,[switch]$Create){
    $parents=[Collections.Generic.Stack[string]]::new()
    $cursor=[IO.Path]::GetFullPath($Directory)
    while($cursor){$parents.Push($cursor);$cursor=[IO.Path]::GetDirectoryName($cursor)}
    while($parents.Count){
        $current=$parents.Pop()
        # 패키지 파일마다 같은 상위 폴더를 다시 확인하면 봇 도구(MCP) 시작이 십수 초 늦어진다. 읽기만 하는 Operate가 Enable-PlainTreeCache로 켠 경우에만 이 프로세스에서 확인한 폴더를 다시 보지 않는다.
        if($null -ne $script:ConfirmedPlainDirectories -and $script:ConfirmedPlainDirectories.Contains($current)){continue}
        if($Create -and -not (Test-Path -LiteralPath $current)){[void][IO.Directory]::CreateDirectory($current)}
        $null=Confirm-PlainPath $current $true
        if($null -ne $script:ConfirmedPlainDirectories){[void]$script:ConfirmedPlainDirectories.Add($current)}
    }
}
function Hash-File([string]$Path){
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Resolve-PackageFile([string]$Directory,[string]$Relative,[switch]$CreateParent){
    $parts=$Relative.Split('/')
    foreach($part in $parts){
        if(-not $part -or $part -in @('.','..') -or $part -match '[<>:"\\|?*\x00-\x1f]|^[ ]|[. ]$' -or
            (($part -split '\.',2)[0].TrimEnd() -match '^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$')){
            throw 'Package entry is not a portable relative path'
        }
    }
    $file=Join-Path $Directory ($parts -join [IO.Path]::DirectorySeparatorChar)
    Confirm-PlainTree (Split-Path -Parent $file) -Create:$CreateParent
    $file
}

function Resolve-PrivateConfig([string]$Path,[string]$InstallRoot){
    if(-not $Path -or -not [IO.Path]::IsPathFullyQualified($Path)){throw 'Use an absolute local configuration path'}
    $full=[IO.Path]::GetFullPath($Path)
    $drive=[IO.Path]::GetPathRoot($full)
    if($drive -notmatch '^[A-Za-z]:\\$' -or [IO.DriveInfo]::new($drive).DriveType -ne 'Fixed'){
        throw 'Use a local fixed drive for the private configuration and database'
    }
    $configDirectory=Split-Path -Parent $full
    $installation=[IO.Path]::TrimEndingDirectorySeparator($InstallRoot)
    if($configDirectory -ieq $installation -or $configDirectory.StartsWith($installation+'\',[StringComparison]::OrdinalIgnoreCase)){
        throw 'Keep private state outside the release installation'
    }
    Confirm-PlainTree $configDirectory
    $null=Confirm-PlainPath $full $false
    $account=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted=@($account,'S-1-5-18','S-1-5-32-544')
    $paths=@($configDirectory,$full)
    foreach($name in 'runtime.sqlite','runtime.sqlite-wal','runtime.sqlite-shm','runtime.sqlite-journal'){
        $database=Join-Path $configDirectory $name
        if(Test-Path -LiteralPath $database){
            $null=Confirm-PlainPath $database $false
            $paths+=$database
        }
    }
    foreach($private in $paths){
        $acl=Get-Acl -LiteralPath $private
        $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
        if($owner -notin $trusted -or ($private -in @($configDirectory,$full) -and $owner -ne $account) -or
            @($rules|Where-Object {$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $trusted}).Count){
            throw 'Configuration and database ACLs must be private to the Windows owner'
        }
    }
    return $full
}
