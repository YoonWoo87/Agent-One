# 병합된 정확한 커밋의 Windows 패키지를 격리 폴더에서 확인하고 Windows 키로 서명해 Windows 전용 정식판으로 게시한다.
# 마지막 줄에 결과 JSON 한 줄을 쓴다. 검사가 아직 끝나지 않았으면 {"state":"waiting"}을 쓰고 아무것도 바꾸지 않는다.
param(
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Commit,
    [Parameter(Mandatory)][string]$WorkRoot,
    [Parameter(Mandatory)][string]$Gh,
    [Parameter(Mandatory)][string]$SshKeygen,
    [Parameter(Mandatory)][string]$NodePath,
    [Parameter(Mandatory)][string]$OrcaPath,
    [string]$NotesFile,
    # 주어지면 게시할 때 GitHub 게시판의 이 분류에 출시 글을 연다.
    [string]$DiscussionCategory,
    [string]$KeyFile=(Join-Path $env:USERPROFILE '.ssh\agent-one-windows-release-ed25519.pub'),
    [string]$Repo='YoonWoo87/Agent-One',
    # 게시하지 않고 4단계(격리 설치·업데이트·되돌리기)까지만 확인한다.
    [switch]$CheckOnly
)
$ErrorActionPreference='Stop'
$tag="agent-one-windows-x64-v$Version"
$short=$Commit.Substring(0,7)
$zipName="Agent-One-windows-x64-$short.zip"
$sumsName="SHA256SUMS-$short.txt"
$identity='agent-one-windows-release'
function Invoke-Gh { $out=& $Gh @args; if($LASTEXITCODE -ne 0){throw "gh $($args[0]) $($args[1]) failed"}; $out }
function Write-Result($value){ $value | ConvertTo-Json -Compress -Depth 5; exit 0 }
function Get-Sha([string]$path){ (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }

# 1. 같은 태그가 이미 게시돼 있으면 같은 커밋인지만 확인한다.
$existing=& $Gh release view $tag --repo $Repo --json 'isDraft,url,targetCommitish' 2>$null
if($LASTEXITCODE -eq 0){
    $release=$existing | ConvertFrom-Json
    if(!$release.isDraft){
        if($release.targetCommitish -cne $Commit){throw "Release $tag is already published from another commit"}
        Write-Result @{state='published';tag=$tag;url=$release.url}
    }
    # 앞선 시도가 남긴 초안은 어느 커밋이든 지우고 처음부터 다시 만든다.
    Invoke-Gh release delete $tag --repo $Repo --yes --cleanup-tag | Out-Null
}

# 2. main에 들어간 이 커밋의 Windows 검사가 모두 끝나고 통과해야 한다. Mac 검사는 Mac 출시가 따로 확인한다.
$runs=Invoke-Gh api "repos/$Repo/commits/$Commit/check-runs?per_page=100" | ConvertFrom-Json
$checks=@($runs.check_runs | Where-Object { $_.name -notmatch 'mac' })
if(!$checks.Count -or @($checks | Where-Object status -ne 'completed').Count){Write-Result @{state='waiting';reason='checks running'}}
$bad=@($checks | Where-Object {$_.conclusion -notin @('success','neutral','skipped')})
if($bad.Count){throw "Checks failed on $short`: $(($bad | ForEach-Object name) -join ', ')"}
foreach($required in @('windows')){ if(!($checks | Where-Object name -eq $required)){Write-Result @{state='waiting';reason="$required check missing"}} }

# 3. 새 작업 폴더에 CI 산출물을 받아 매니페스트, 해시, 커밋을 대조한다.
$work=Join-Path $WorkRoot "v$Version-$short"
if(Test-Path -LiteralPath $work){Remove-Item -LiteralPath $work -Recurse -Force}
$artifact=Join-Path $work 'artifact'
$null=New-Item -ItemType Directory -Path $artifact -Force
$run=(Invoke-Gh run list --repo $Repo --workflow release-assets.yml --branch main --event push --json 'databaseId,conclusion,headSha' --limit 30 | ConvertFrom-Json) |
    Where-Object headSha -ceq $Commit | Select-Object -First 1
if(!$run -or $run.conclusion -ne 'success'){throw "No successful release-assets run for $short"}
Invoke-Gh run download $run.databaseId --repo $Repo --name "agent-one-windows-$Commit" --dir $artifact | Out-Null
$zip=Join-Path $artifact $zipName
$core=Get-Content -LiteralPath (Join-Path $artifact 'windows-core.json') -Raw | ConvertFrom-Json
$digest=Get-Sha $zip
if($core.commit -cne $Commit -or $core.sha256 -cne $digest){throw 'Windows package differs from its build record'}

# 4. 격리 폴더에서 직전 정식판 설치, 새 판본으로 업데이트, 직전 판본으로 되돌리기를 확인한다.
$previous=(Invoke-Gh release list --repo $Repo --exclude-drafts --exclude-pre-releases --limit 40 --json 'tagName,publishedAt' | ConvertFrom-Json) |
    Where-Object {$_.tagName -match '^agent-one-(windows-x64-)?v\d+\.\d+\.\d+$'} | Sort-Object {[datetime]$_.publishedAt} -Descending | Select-Object -First 1
if(!$previous){throw 'No earlier release to update from'}
$prior=Join-Path $work 'previous'
$null=New-Item -ItemType Directory -Path $prior
Invoke-Gh release download $previous.tagName --repo $Repo --pattern 'Agent-One-windows-x64-*.zip' --pattern 'SHA256SUMS-*.txt' --dir $prior | Out-Null
$priorZip=Get-ChildItem -LiteralPath $prior -Filter 'Agent-One-windows-x64-*.zip' | Select-Object -First 1
$priorSum=(Get-Content -LiteralPath (Get-ChildItem -LiteralPath $prior -Filter 'SHA256SUMS-*.txt' | Select-Object -First 1).FullName) -split '\s+' | Select-Object -First 1
if(!$priorZip -or (Get-Sha $priorZip.FullName) -cne $priorSum){throw "Earlier release $($previous.tagName) does not match its checksum"}
$sandbox=Join-Path $work 'sandbox'
function Expand-Package([string]$archive,[string]$name){
    $target=Join-Path $sandbox $name
    Expand-Archive -LiteralPath $archive -DestinationPath $target
    $dist=Join-Path $target 'Agent-One'
    [pscustomobject]@{dist=$dist;manifest=(Get-Content -LiteralPath (Join-Path $dist 'manifest.sha256') -Raw).Trim();manager=(Join-Path $dist 'platform\windows\manage.ps1')}
}
$old=Expand-Package $priorZip.FullName 'old'
$new=Expand-Package $zip 'new'
$root=Join-Path $sandbox 'install'
$runtime=@{Root=$root;NodePath=$NodePath;OrcaPath=$OrcaPath}
function Invoke-Manage($package,[string]$action,[hashtable]$extra=@{}){
    $raw=& $package.manager -Action $action @runtime @extra
    $raw | ConvertFrom-Json
}
$null=Invoke-Manage $old Install @{ManifestSha256=$old.manifest;Package=(Join-Path $old.dist 'package')}
$updated=Invoke-Manage $new Install @{ManifestSha256=$new.manifest;Package=(Join-Path $new.dist 'package')}
$seen=Invoke-Manage $new Diagnose
if(!$updated.verified -or $seen.active -cne $new.manifest -or $seen.handoff.coreCommit -cne $Commit){throw 'Update to the new package was not verified'}
$null=Invoke-Manage $new Rollback
$back=Invoke-Manage $old Diagnose
if($back.active -cne $old.manifest){throw 'Rollback to the earlier release was not verified'}
if($CheckOnly){Write-Result @{state='checked';from=$previous.tagName;sha256=$digest;manifest=$new.manifest}}

# 5. Windows 패키지 한 줄만 담은 체크섬에 Windows 키로 서명하고, 이 커밋의 허용 서명자 목록으로 검증한다.
$outbox=Join-Path $work 'outbox'
$null=New-Item -ItemType Directory -Path $outbox
Copy-Item -LiteralPath $zip -Destination $outbox
$sums=Join-Path $outbox $sumsName
[IO.File]::WriteAllText($sums,"$digest  $zipName`n")
& $SshKeygen -Y sign -f $KeyFile -n $identity $sums 2>$null | Out-Null
if($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath "$sums.sig")){throw 'Signing failed. Is the Windows key loaded in ssh-agent?'}
$signers=Join-Path $work 'allowed_signers'
$content=Invoke-Gh api "repos/$Repo/contents/release/allowed_signers?ref=$Commit" --jq .content
[IO.File]::WriteAllBytes($signers,[Convert]::FromBase64String(($content -join '')))
function Test-Signature([string]$file){
    # 파이프로 넘기면 줄바꿈이 바뀔 수 있으므로 cmd의 입력 리디렉션으로 원본 바이트를 넘긴다.
    $null=cmd /c "`"$SshKeygen`" -Y verify -f `"$signers`" -I $identity -n $identity -s `"$file.sig`" < `"$file`" 2>nul"

    if($LASTEXITCODE -ne 0){throw "Signature check failed for $file"}
}
Test-Signature $sums

# 6. 초안에 올리고, 다시 내려받은 파일로 검증한 뒤 게시한다. 예전 공동 정식판의 최신 표시를 건드리지 않도록 --latest=false를 쓴다.
$notes=Join-Path $work 'notes.md'
$body=@("Windows x64 전용 정식판입니다. Mac은 같은 번호의 Mac 전용판을 Mac이 직접 게시합니다.","")
if($NotesFile -and (Test-Path -LiteralPath $NotesFile)){$body+=Get-Content -LiteralPath $NotesFile -Raw; $body+=''}
$body+=@('## 확인','',"- 커밋 ``$Commit``",'- 독립 검수 승인, Mac·Windows 필수 검사 통과(Agent-One 자동 처리가 병합 전에 확인)',
    "- 패키지 해시 ``$digest``, 매니페스트 ``$($new.manifest)``",
    "- 격리 폴더에서 $($previous.tagName) 설치, 이 판본으로 업데이트, 되돌리기 확인",
    "- 서명 신원과 영역은 ``$identity``, 공개키는 ``release/allowed_signers``에 있습니다.",'','_Agent-One 자동 출시가 게시했습니다._')
[IO.File]::WriteAllText($notes,($body -join "`n"))
Invoke-Gh release create $tag --repo $Repo --draft --target $Commit --title "Agent-One Core v$Version (Windows x64)" --notes-file $notes `
    (Join-Path $outbox $zipName) $sums "$sums.sig" | Out-Null
$check=Join-Path $work 'check'
$null=New-Item -ItemType Directory -Path $check
Invoke-Gh release download $tag --repo $Repo --dir $check | Out-Null
if((Get-Sha (Join-Path $check $zipName)) -cne $digest){throw 'Uploaded package differs'}
Test-Signature (Join-Path $check $sumsName)
$draft=Invoke-Gh release view $tag --repo $Repo --json targetCommitish | ConvertFrom-Json
if($draft.targetCommitish -cne $Commit){throw 'Draft points at another commit'}
# 게시판 글은 판본마다 하나다. 서명·확인 사이에 다른 OS가 먼저 글을 열었으면 열지 않는다. 글 때문에 출시가 막히지 않게 실패하면 글 없이 게시한다.
$publishArgs=@('release','edit',$tag,'--repo',$Repo,'--draft=false','--latest=false')
if($DiscussionCategory){
    foreach($other in @("agent-one-v$Version","agent-one-macos-arm64-v$Version")){
        $url=& $Gh api "repos/$Repo/releases/tags/$other" --jq '.discussion_url // ""' 2>$null
        if($LASTEXITCODE -eq 0 -and "$url".Trim()){$DiscussionCategory=$null; break}
    }
}
$published=$false
if($DiscussionCategory){
    & $Gh @publishArgs --discussion-category $DiscussionCategory | Out-Null
    $published=$LASTEXITCODE -eq 0
}
if(!$published){Invoke-Gh @publishArgs | Out-Null}
$tagCommit=(Invoke-Gh api "repos/$Repo/commits/$tag" --jq .sha | Out-String).Trim()
if($tagCommit -cne $Commit){throw "Published tag points at $tagCommit"}
$url=(Invoke-Gh release view $tag --repo $Repo --json url --jq .url | Out-String).Trim()
Remove-Item -LiteralPath $sandbox -Recurse -Force -ErrorAction SilentlyContinue
Write-Result @{state='published';tag=$tag;url=$url;sha256=$digest;manifest=$new.manifest}
