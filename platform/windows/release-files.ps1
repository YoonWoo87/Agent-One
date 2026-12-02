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
