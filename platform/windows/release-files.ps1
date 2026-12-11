# Windows 릴리스 경로, 재분석 지점과 파일 해시를 검사한다.
function Confirm-PlainPath([string]$Path,[bool]$Directory){
    $entry=Get-Item -LiteralPath $Path -Force
    if($entry.PSIsContainer -ne $Directory -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)){
        throw 'Unexpected file type or reparse point'
    }
    $entry
}
function Confirm-PlainTree([string]$Directory,[switch]$Create){
    $parents=[Collections.Generic.Stack[string]]::new()
    $cursor=[IO.Path]::GetFullPath($Directory)
    while($cursor){$parents.Push($cursor);$cursor=[IO.Path]::GetDirectoryName($cursor)}
    while($parents.Count){
        $current=$parents.Pop()
        if($Create -and -not (Test-Path -LiteralPath $current)){[void][IO.Directory]::CreateDirectory($current)}
        $null=Confirm-PlainPath $current $true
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

function Confirm-OwnerPrivateAcl([string]$Path,[switch]$RequireOwner,[switch]$InheritToChildren){
    $account=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted=@($account,'S-1-5-18','S-1-5-32-544')
    $acl=Get-Acl -LiteralPath $Path
    $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
    $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if($owner -notin $trusted -or ($RequireOwner -and $owner -ne $account) -or
        @($rules | Where-Object {$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $trusted}).Count){
        throw 'Configuration, database and local archive ACLs must be private to the Windows owner'
    }
    if($InheritToChildren -and !@($rules | Where-Object {$_.IdentityReference.Value -eq $account -and
        $_.AccessControlType -eq 'Allow' -and $_.PropagationFlags -eq 'None' -and
        $_.InheritanceFlags -eq 'ContainerInherit, ObjectInherit' -and
        ($_.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl}).Count){
        throw 'Local archive ACLs must propagate private access to folders and files'
    }
}

function Initialize-OwnerPrivateDirectory([string]$Path){
    Confirm-PlainTree (Split-Path -Parent $Path)
    if(!(Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue)){
        $owner=[Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl=[Security.AccessControl.DirectorySecurity]::new()
        $acl.SetOwner($owner)
        $acl.SetAccessRuleProtection($true,$false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
        [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($Path),$acl)
    }
    $null=Confirm-PlainPath $Path $true
    Confirm-OwnerPrivateAcl $Path -RequireOwner
}

function Confirm-LocalArchiveDirectory([string]$Path,[string]$InstallRoot,[switch]$Create){
    if($Path -notmatch '^[A-Za-z]:\\.+' -or [IO.Path]::GetFullPath($Path) -ine $Path -or
        $Path.EndsWith('\') -or [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path)).DriveType -ne 'Fixed'){
        throw 'Use a dedicated archive directory on a local fixed drive'
    }
    if($InstallRoot){
        $install=[IO.Path]::TrimEndingDirectorySeparator($InstallRoot)
        if($Path -ieq $install -or $Path.StartsWith($install+'\',[StringComparison]::OrdinalIgnoreCase)){
            throw 'Keep the local archive outside the release installation'
        }
    }
    if($Create){Initialize-OwnerPrivateDirectory $Path}
    else {Confirm-PlainTree $Path}
    Confirm-OwnerPrivateAcl $Path -RequireOwner -InheritToChildren
    $store=Join-Path $Path '.agent-one-archive-v1'
    if(Get-Item -LiteralPath $store -Force -ErrorAction SilentlyContinue){
        $null=Confirm-PlainPath $store $true
        Confirm-OwnerPrivateAcl $store -InheritToChildren
        if($Create){
            Get-ChildItem -LiteralPath $store -Force -Recurse | ForEach-Object {
                if($_.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Unexpected reparse point in the local archive'}
                Confirm-OwnerPrivateAcl $_.FullName -InheritToChildren:$_.PSIsContainer
            }
        }
    }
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
    $paths=@($configDirectory,$full)
    foreach($name in 'runtime.sqlite','runtime.sqlite-wal','runtime.sqlite-shm','runtime.sqlite-journal'){
        $database=Join-Path $configDirectory $name
        if(Test-Path -LiteralPath $database){
            $null=Confirm-PlainPath $database $false
            $paths+=$database
        }
    }
    foreach($private in $paths){
        Confirm-OwnerPrivateAcl $private -RequireOwner:($private -in @($configDirectory,$full))
    }
    return $full
}
