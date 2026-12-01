# PowerShell 인자 전달과 Windows 파일 공유 잠금 아래 원본 보존을 시험한다.
#Requires -Version 7
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This probe requires native Windows.' }

$folder = [IO.Directory]::CreateTempSubdirectory('agent-one-w01-')
$target = Join-Path $folder.FullName '합성 자료 café.txt'
$stage = Join-Path $folder.FullName '새 판본 staging.txt'
try {
    $argv = @($target, 'quote "inside"', 'space and trailing slash\', '한글 café')
    $inputJson = ConvertTo-Json -Compress -InputObject $argv
    $actualJson = & node --input-type=module -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- @argv
    if ($LASTEXITCODE -ne 0 -or $inputJson -cne $actualJson) { throw 'PowerShell argument round-trip failed.' }
    'PASS PowerShell preserves argument boundaries, quotes, trailing slash and Unicode'

    [IO.File]::WriteAllText($target, 'original')
    [IO.File]::WriteAllText($stage, 'replacement')
    $lock = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
    try {
        $blocked = $false
        try {
            [IO.File]::Move($stage, $target, $true)
        } catch [IO.IOException], [UnauthorizedAccessException] {
            $blocked = $true
        }
        if (-not $blocked) { throw 'Exclusive lock did not reject replacement.' }
    } finally {
        $lock.Dispose()
    }
    if ([IO.File]::ReadAllText($target) -cne 'original' -or
        [IO.File]::ReadAllText($stage) -cne 'replacement') { throw 'Denied replacement did not preserve the files.' }

    [IO.File]::Move($stage, $target, $true)
    if ([IO.File]::ReadAllText($target) -cne 'replacement' -or [IO.File]::Exists($stage)) {
        throw 'Replacement did not complete after releasing the lock.'
    }
    'PASS exclusive lock preserves original and staged bytes, and explicit retry succeeds'

    $originalAcl = Get-Acl -LiteralPath $target
    $restrictedAcl = Get-Acl -LiteralPath $target
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $denyWrite = [Security.AccessControl.FileSystemAccessRule]::new(
            $identity.User, 'WriteData', 'Deny'
        )
        $restrictedAcl.AddAccessRule($denyWrite)
        Set-Acl -LiteralPath $target -AclObject $restrictedAcl
        $denied = $false
        try {
            [IO.File]::WriteAllText($target, 'must not be written')
        } catch [UnauthorizedAccessException] {
            $denied = $true
        }
        if (-not $denied -or [IO.File]::ReadAllText($target) -cne 'replacement') {
            throw 'The synthetic ACL did not deny writing while preserving read access and bytes.'
        }
        'PASS local file ACL denies writing and preserves original bytes'
    } finally {
        $identity.Dispose()
        Set-Acl -LiteralPath $target -AclObject $originalAcl
    }
} finally {
    [IO.File]::Delete($target)
    [IO.File]::Delete($stage)
    $folder.Delete()
}
