# 검토할 Windows 릴리스 디렉터리와 파일 해시 명세를 만든다.
#Requires -Version 7
param(
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Output,
    [Parameter(Mandatory)][string]$Entrypoint,
    [Parameter(Mandatory)][string[]]$Files,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$CoreCommit,
    [Parameter(Mandatory)][string]$ContractRef,
    [Parameter(Mandatory)][ValidatePattern('^v?\d+\.\d+\.\d+$')][string]$NodeVersion,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$OrcaVersion
)
$ErrorActionPreference='Stop'
if(-not $IsWindows){throw 'Windows release packaging requires Windows'}
. (Join-Path $PSScriptRoot 'release-files.ps1')
if(-not [IO.Path]::IsPathFullyQualified($Source) -or -not [IO.Path]::IsPathFullyQualified($Output)){
    throw 'Use absolute source and output directories'
}
$sourceRoot=[IO.Path]::GetFullPath($Source)
$resultRoot=[IO.Path]::GetFullPath($Output)
$parent=Split-Path -Parent $resultRoot
Confirm-PlainTree $sourceRoot
Confirm-PlainTree $parent
if(Test-Path -LiteralPath $resultRoot){throw 'Release output already exists'}
$seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach($relative in $Files){
    if($relative -ieq 'windows-release.json' -or -not $seen.Add($relative)){throw 'Duplicate or reserved release file name'}
    $null=Confirm-PlainPath (Resolve-PackageFile $sourceRoot $relative) $false
}
if($Entrypoint -cnotin $Files -or $Entrypoint -notmatch '\.m?js$'){throw 'Select the JavaScript entrypoint explicitly'}
$architecture=switch([Runtime.InteropServices.RuntimeInformation]::OSArchitecture){
    'Arm64' {'arm64'}
    'X64' {'x64'}
    default {throw 'Unsupported Windows architecture'}
}
$names=[string[]]$Files.Clone()
[Array]::Sort($names,[StringComparer]::Ordinal)
$stage=Join-Path $parent ('.package-'+[guid]::NewGuid().ToString('N'))
try {
    Confirm-PlainTree $stage -Create
    $entries=foreach($relative in $names){
        $from=Resolve-PackageFile $sourceRoot $relative
        $null=Confirm-PlainPath $from $false
        $to=Resolve-PackageFile $stage $relative -CreateParent
        [IO.File]::Copy($from,$to,$false)
        [ordered]@{path=$relative;size=(Get-Item -LiteralPath $to -Force).Length;sha256=(Hash-File $to)}
    }
    $manifest=Join-Path $stage 'windows-release.json'
    [ordered]@{
        version=1
        handoff=[ordered]@{coreCommit=$CoreCommit;contractRef=$ContractRef;os='windows';architecture=$architecture;
            nodeVersion=$NodeVersion.TrimStart('v');orcaVersion=$OrcaVersion}
        entrypoint=$Entrypoint;files=@($entries)
    } | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $manifest -Encoding utf8
    $digest=Hash-File $manifest
    if((Get-Item -LiteralPath $stage -Force).Parent.FullName -ne $parent -or (Split-Path -Parent $resultRoot) -ne $parent){
        throw 'Unexpected release staging path'
    }
    [IO.Directory]::Move($stage,$resultRoot)
    [pscustomobject]@{status='packaged';manifestSha256=$digest;files=$names.Count}|ConvertTo-Json -Compress
} finally {
    if(Test-Path -LiteralPath $stage) {
        $entry=Confirm-PlainPath $stage $true
        if($entry.FullName -ne $stage -or $entry.Parent.FullName -ne $parent){throw 'Unexpected package cleanup path'}
        [IO.Directory]::Delete($stage,$true)
    }
}
