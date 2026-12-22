# 서명된 Agent-One 정식 릴리스를 확인하고 Win32 실행이 종료된 뒤 설치판을 갱신한다.
param([switch]$StageOnly, [string]$TestRoot)

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) {
    $pwsh = Get-Command pwsh.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
    if (!$pwsh) {
        $pwsh = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' |
            Sort-Object Version -Descending |
            ForEach-Object { Join-Path $_.InstallLocation 'dependencies/native/powershell/pwsh.exe' } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    }
    if (!$pwsh) { throw 'PowerShell 7 is unavailable for Agent-One' }
    $arguments = @('-NoProfile', '-NonInteractive', '-File', $PSCommandPath)
    if ($StageOnly) { $arguments += '-StageOnly' }
    if ($TestRoot) { $arguments += @('-TestRoot', $TestRoot) }
    & $pwsh @arguments
    exit $LASTEXITCODE
}
if ($TestRoot -and !$StageOnly) { throw 'An isolated root is accepted only with -StageOnly' }

$repo = 'YoonWoo87/Agent-One'
# 공동 정식판과 Windows 단독 정식판은 서로 다른 키와 영역으로만 검증한다.
$trustedKeys = @{
    'agent-one-release' = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHn7G4LeyRqhrfYVcSNIsShzpXHfVLkVTxHyILVQ7vXb'
    'agent-one-windows-release' = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBbKPo1NtYbfulIfmhvA2d/DmPR8I/GLK4/SaR5/fCDr'
}
$baselineTag = 'agent-one-v1.1.3'
$baselineCommit = '9fb0aefc18021f138d53dcad6bdb06c3b8056fb3'
$settings = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'settings.json') -Raw | ConvertFrom-Json
$install = if ($TestRoot) { [IO.Path]::GetFullPath($TestRoot) } else { $settings.installRoot }
$channel = if ($StageOnly) { 'preview' } else { 'production' }
$receiptPath = Join-Path $PSScriptRoot "$channel-result.json"
$lock = [IO.File]::Open((Join-Path $PSScriptRoot "$channel.lock"), 'OpenOrCreate', 'ReadWrite', 'None')
$statePath = Join-Path $PSScriptRoot 'last-applied.json'
$attemptPath = Join-Path $PSScriptRoot 'last-attempt.json'
$devStatePath = Join-Path $PSScriptRoot 'dev-applied.json'
$devPendingPath = Join-Path $PSScriptRoot 'dev-pending.json'
$pointer = Join-Path $install 'installation.json'

function Write-Json([string]$path, $data) {
    $tmp = $path + '.tmp'
    $data | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $tmp -Encoding utf8
    [IO.File]::Move($tmp, $path, $true)
}

function Write-Result([string]$status, [hashtable]$details) {
    $result = [ordered]@{ at = [DateTimeOffset]::Now.ToString('o'); status = $status }
    foreach ($key in $details.Keys) { $result[$key] = $details[$key] }
    Write-Json $receiptPath $result
    $result | ConvertTo-Json -Depth 8
}

# PC가 바쁘면 GitHub 연결이 끊긴다(TLS handshake timeout). 다음 10분 확인까지 미루지 않고 조회를 두 번 더 시도한다. 결과는 $LASTEXITCODE로 본다.
function Invoke-GhRead {
    for ($try = 1; $try -le 3; $try++) {
        $reply = & $settings.gh @args
        if ($LASTEXITCODE -eq 0) { return $reply }
        if ($try -lt 3) { Start-Sleep -Seconds 5 }
    }
}

function Read-Install {
    $state = Get-Content -LiteralPath $pointer -Raw | ConvertFrom-Json
    if ($state.active -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid active Agent-One manifest' }
    $manifest = Join-Path (Join-Path (Join-Path $install 'releases') $state.active) 'windows-release.json'
    if ((Get-FileHash -LiteralPath $manifest).Hash -ne $state.active) { throw 'Active manifest hash differs' }
    $record = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
    [pscustomobject]@{ digest = $state.active; commit = $record.handoff.coreCommit; contractRef = $record.handoff.contractRef }
}

function Invoke-Manager([string]$action, [string]$root, [hashtable]$parameters) {
    $global:LASTEXITCODE = 0
    $raw = & $manager -Action $action -Root $root -NodePath $settings.node -OrcaPath $settings.orca @parameters
    if ($LASTEXITCODE -ne 0) { throw "Windows manager $action failed" }
    $raw | ConvertFrom-Json
}

function Get-AgentOneProcesses {
    @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {
        $_.CommandLine -and $_.CommandLine.Contains((Join-Path $settings.installRoot 'releases'), [StringComparison]::OrdinalIgnoreCase) -and
        $_.CommandLine -match '(?i)operate\.mjs'
    })
}

# 설치는 새 판본 폴더를 추가하고 포인터만 바꾼다. 뷰어는 설치 뒤 다시 켜므로 제외하고, Orca가 켜져 있으면 일하는 봇이 없을 때만 조용한 때로 본다.
function Test-InUse {
    # 일하던 Agent-One 대화를 멈추게 했거나(비우기 완료 또는 유예 시간 초과) 바로 설치하는 dev 빌드이면 더 기다리지 않는다.
    if ($script:drainReady) { return $false }
    if (@(Get-Process -Name Orca -ErrorAction SilentlyContinue).Count -eq 0) {
        return @(Get-AgentOneProcesses | Where-Object { $_.CommandLine -notmatch '(?i)\sviewer(?:\s|$)' }).Count -gt 0
    }
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $raw = & $settings.orca agent list --state working --environment local --json
    if ($LASTEXITCODE -ne 0) { return $true }
    $reply = $raw | ConvertFrom-Json
    !$reply.ok -or $null -eq $reply.result.agents -or @($reply.result.agents).Count -gt 0
}

# 새 판본은 결함 수정이므로 진행 중인 일보다 먼저 설치한다. 활성판의 update-drain.mjs가 Agent-One 대화에 체크포인트 뒤 멈춤을 요청한다.
# 그 모듈이 없는 예전 판본에서는 예전처럼 조용할 때를 기다린다.
$script:drainReady = $false
$script:drainModule = $null
$script:installAttempted = $false
$script:drainFinished = $false
$script:installCleared = $false
function Invoke-UpdateDrain([string]$tag, [string]$commit, $current) {
    $module = $script:drainModule
    if (!$module) {
        Write-Result 'verified_waiting_for_quiet_window' @{ tag = $tag; commit = $commit; current = $current.commit } | Out-Host
        return $false
    }
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $raw = & $settings.node $module drain (Split-Path -Parent $settings.privateConfig) $tag $commit $settings.orca (Join-Path $env:USERPROFILE '.orca\bots')
    $drain = try { ($raw | Select-Object -Last 1) | ConvertFrom-Json } catch { $null }
    if ($drain.state -ceq 'ready') {
        $script:drainReady = $true
        return $true
    }
    $status = if ($drain.state -in @('draining', 'held_for_nas')) { 'verified_draining_running_work' } else { 'verified_waiting_for_quiet_window' }
    Write-Result $status @{ tag = $tag; commit = $commit; current = $current.commit; drain = $drain } | Out-Host
    return $false
}
# NAS 배포가 진행 중이거나 확인할 수 없으면(그 기능이 없는 예전 활성판) 참이다.
function Test-NasBusy {
    if (!$script:drainModule) { return $true }
    $raw = & $settings.node $script:drainModule nas-busy (Split-Path -Parent $settings.privateConfig)
    $reply = try { ($raw | Select-Object -Last 1) | ConvertFrom-Json } catch { $null }
    $reply.busy -isnot [bool] -or $reply.busy
}
# 앞선 실행에서 멈추게 한 대화가 있으면 이어서 하라고 알린다. 멈춘 대화가 없으면 아무것도 보내지 않는다.
function Complete-UpdateDrain([string]$outcome) {
    if (!$script:drainModule) { return }
    $script:drainFinished = $true
    try { $null = & $settings.node $script:drainModule finish (Split-Path -Parent $settings.privateConfig) $settings.orca $outcome } catch {}
}

try {
    $current = Read-Install
    $module = Join-Path $install "releases\$($current.digest)\packages\runtime\update-drain.mjs"
    if (!$StageOnly -and $settings.orca -and (Test-Path -LiteralPath $module -PathType Leaf)) { $script:drainModule = $module }
    # settings.json의 "channel": "dev"이면 정식판 대신 dev 브랜치의 CI 빌드를 설치한다.
    $devChannel = !$StageOnly -and $settings.channel -ceq 'dev'
    $devState = if (Test-Path -LiteralPath $devStatePath) { Get-Content -LiteralPath $devStatePath -Raw | ConvertFrom-Json }
    if ($devChannel) {
        # 개발 단계(dev 채널): 서명·출시 없이 dev 브랜치의 최신 CI 빌드를 받는다. Windows 빌드가 통과한 가장 최근 dev 푸시를 고른다.
        # Mac 빌드는 실행기를 15분씩 기다리기도 하므로 실행 전체가 끝나기를 기다리지 않고 Windows 작업의 결과만 본다.
        $runs = Invoke-GhRead run list --repo $repo --workflow release-assets.yml --branch dev --event push --json 'databaseId,headSha' --limit 20
        if ($LASTEXITCODE -ne 0) { throw 'Dev build listing failed' }
        $build = $null
        foreach ($candidate in @($runs | ConvertFrom-Json | Where-Object { $_.headSha -cmatch '^[a-f0-9]{40}$' })) {
            $conclusion = Invoke-GhRead api "repos/$repo/actions/runs/$($candidate.databaseId)/jobs?per_page=100" --jq '.jobs[] | select(.name == "windows") | .conclusion'
            if ($LASTEXITCODE -eq 0 -and "$conclusion".Trim() -ceq 'success') { $build = $candidate; break }
        }
        if (!$build) {
            Write-Result 'dev_build_unavailable' @{ current = $current.commit }
            return
        }
        $commit = $build.headSha
        $tag = 'dev-' + $commit.Substring(0, 7)
        # dev 브랜치 이력에 있는 커밋만 받는다(다른 브랜치의 같은 이름 실행을 막는다).
        $placement = Invoke-GhRead api "repos/$repo/compare/$commit...dev" --jq '.status'
        if ($LASTEXITCODE -ne 0 -or "$placement".Trim() -notin @('identical', 'ahead')) { throw 'Dev build is not on the dev branch' }
        if ($commit -ceq $current.commit) {
            if (Test-Path -LiteralPath $devPendingPath) { Remove-Item -LiteralPath $devPendingPath -Force }
            Write-Result 'dev_current' @{ tag = $tag; commit = $commit; runningManagedProcesses = @(Get-AgentOneProcesses).Count }
            return
        }
        $pending = if (Test-Path -LiteralPath $devPendingPath) { Get-Content -LiteralPath $devPendingPath -Raw | ConvertFrom-Json }
        if (!$pending) {
            $pending = [pscustomobject]@{ since = [DateTimeOffset]::Now.ToString('o') }
            Write-Json $devPendingPath $pending
        }
        if (Test-Path -LiteralPath $attemptPath) {
            $attempt = Get-Content -LiteralPath $attemptPath -Raw | ConvertFrom-Json
            if ($attempt.tag -ceq $tag) {
                Write-Result 'held_after_activation_attempt' @{ tag = $tag; current = $current.commit }
                return
            }
        }
        $short = $commit.Substring(0, 7)
        $zip = "Agent-One-windows-x64-$short.zip"
        $cacheRoot = Join-Path $PSScriptRoot 'releases'
        $cache = Join-Path $cacheRoot $tag
        if (!(Test-Path -LiteralPath $cache -PathType Container)) {
            $stage = Join-Path $cacheRoot ('.download-' + [guid]::NewGuid().ToString('N'))
            New-Item -ItemType Directory -Path $stage -Force | Out-Null
            & $settings.gh run download $build.databaseId --repo $repo --name "agent-one-windows-$commit" --dir $stage
            if ($LASTEXITCODE -ne 0) { throw 'Dev build artifact could not be fetched' }
            [IO.Directory]::Move($stage, $cache)
        }
        # 서명 대신 CI 빌드 기록의 커밋과 해시를 대조한다.
        $archive = Join-Path $cache $zip
        $core = Get-Content -LiteralPath (Join-Path $cache 'windows-core.json') -Raw | ConvertFrom-Json
        if ($core.commit -cne $commit -or $core.sha256 -cne (Get-FileHash -LiteralPath $archive).Hash.ToLowerInvariant()) {
            throw 'Dev package differs from its build record'
        }
    } else {
        $tagPattern = '^agent-one(?:-windows-x64)?-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$'
        $list = & $settings.gh api --paginate "repos/$repo/releases?per_page=100" --jq '.[] | select(.draft == false and .prerelease == false) | .tag_name'
        if ($LASTEXITCODE -ne 0) { throw 'GitHub release listing failed' }
        $stable = @($list | ForEach-Object {
            if ($_ -cmatch $tagPattern) {
                [pscustomobject]@{ tag = $_; version = [version]$Matches[1] }
            }
        } | Sort-Object version -Descending)
        if (!$stable.Count) { throw 'No stable Windows release found' }
        $tag = $stable[0].tag
        $version = $stable[0].version
        if ($stable.Count -gt 1 -and $stable[1].version -eq $version) { throw 'Ambiguous Windows release version' }
        $raw = & $settings.gh release view $tag --repo $repo --json targetCommitish,isDraft,isPrerelease,assets
        if ($LASTEXITCODE -ne 0) { throw 'Stable release metadata unavailable' }
        $metadata = $raw | ConvertFrom-Json
        $commit = $metadata.targetCommitish
        if ($metadata.isDraft -or $metadata.isPrerelease -or $commit -cnotmatch '^[a-f0-9]{40}$') {
            throw 'Release is not bound to an exact stable commit'
        }
        $tagCommit = & $settings.gh api "repos/$repo/commits/$tag" --jq '.sha'
        if ($LASTEXITCODE -ne 0 -or $tagCommit -cne $commit) { throw 'Release tag differs from its published target' }
        $last = if (Test-Path -LiteralPath $statePath) { Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json }
            else { [pscustomobject]@{ tag = $baselineTag; commit = $baselineCommit } }
        if ($last.tag -cnotmatch $tagPattern -or $last.commit -cnotmatch '^[a-f0-9]{40}$') {
            throw 'Invalid local update receipt'
        }
        $lastVersion = [version]($last.tag -creplace $tagPattern, '$1')
        if ($version -lt $lastVersion -or ($version -eq $lastVersion -and ($commit -cne $last.commit -or $tag -cne $last.tag))) {
            throw 'Stable release regressed or its published target changed'
        }
        if ($commit -ceq $current.commit) {
            $processes = @(Get-AgentOneProcesses)
            $stale = @($processes | Where-Object { !$_.CommandLine.Contains($current.digest, [StringComparison]::OrdinalIgnoreCase) })
            $status = if ($stale.Count) { 'installed_waiting_for_runtime_reconnect' } elseif ($processes.Count) {
                'installed_current_runtime_observed'
            } else { 'installed_current_runtime_not_started' }
            $viewer = @($processes | Where-Object { $_.CommandLine -match '(?i)\sviewer(?:\s|$)' })
            $health = 'not_running'
            if ($viewer.Count -eq 1) {
                try {
                    $registry = Get-Content -LiteralPath $settings.portRegistry -Raw | ConvertFrom-Json
                    $project = $registry.projects | Where-Object { $_.id -ceq 'agent-one' }
                    $profile = $project.profiles | Where-Object { $_.id -ceq 'i02-windows' }
                    $service = $profile.services | Where-Object { $_.id -ceq 'viewer' }
                    if (@($service).Count -ne 1 -or $service.port -lt 1 -or $service.port -gt 65535) { throw 'Viewer port is unavailable' }
                    $response = Invoke-WebRequest -Uri ('http://127.0.0.1:' + $service.port + '/__agent_one_local_health') -TimeoutSec 3 -MaximumRedirection 0
                    $body = if ($response.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($response.Content) } else { [string]$response.Content }
                    $health = if ($response.StatusCode -eq 200 -and $body -ceq 'ready') { 'ready' } else { 'unverified' }
                } catch { $health = 'unverified' }
            }
            Write-Result $status @{ tag = $tag; commit = $commit; runningManagedProcesses = $processes.Count; staleProcesses = $stale.Count; viewerHealth = $health }
            return
        }
        # dev 채널에서 정식판으로 돌아온 경우는 되돌린 것이 아니므로 같은 정식판을 다시 설치한다.
        if (!$StageOnly -and $tag -ceq $last.tag -and !($devState -and $devState.commit -ceq $current.commit)) {
            Write-Result 'held_after_local_rollback' @{ tag = $tag; current = $current.commit }
            return
        }
        if (!$StageOnly -and (Test-Path -LiteralPath $attemptPath)) {
            $attempt = Get-Content -LiteralPath $attemptPath -Raw | ConvertFrom-Json
            if ($attempt.tag -ceq $tag) {
                Write-Result 'held_after_activation_attempt' @{ tag = $tag; current = $current.commit }
                return
            }
        }

        $short = $commit.Substring(0, 7)
        $zip = "Agent-One-windows-x64-$short.zip"
        $sums = "SHA256SUMS-$short.txt"
        $signature = "$sums.sig"
        $signer = if ($tag -clike 'agent-one-windows-x64-v*') { 'agent-one-windows-release' } else { 'agent-one-release' }
        $files = @($zip, $sums, $signature)
        foreach ($name in $files) {
            if (@($metadata.assets | Where-Object { $_.name -ceq $name }).Count -ne 1) { throw "Release asset unavailable: $name" }
        }
        $cacheRoot = Join-Path $PSScriptRoot 'releases'
        $cache = Join-Path $cacheRoot "$tag-$short"
        if (!(Test-Path -LiteralPath $cache -PathType Container)) {
            $stage = Join-Path $cacheRoot ('.download-' + [guid]::NewGuid().ToString('N'))
            New-Item -ItemType Directory -Path $stage -Force | Out-Null
            $arguments = @('release', 'download', $tag, '--repo', $repo, '--dir', $stage)
            foreach ($name in $files) { $arguments += @('--pattern', $name) }
            & $settings.gh @arguments
            if ($LASTEXITCODE -ne 0) { throw 'Official release assets could not be fetched' }
            [IO.Directory]::Move($stage, $cache)
        }
        $allowed = Join-Path $cache 'allowed-signers'
        [IO.File]::WriteAllText($allowed, $signer + ' ' + $trustedKeys[$signer] + [char]10)
        $verifySignature = @'
const fs = require("node:fs"), cp = require("node:child_process");
const [ssh, allowed, signer, signature, sums] = process.argv.slice(1);
const r = cp.spawnSync(ssh, ["-Y","verify","-f",allowed,"-I",signer,
    "-n",signer,"-s",signature], {input: fs.readFileSync(sums), timeout: 10000, windowsHide: true});
if (r.status !== 0) process.exit(1);
'@
        & $settings.node -e $verifySignature $settings.sshKeygen $allowed $signer (Join-Path $cache $signature) (Join-Path $cache $sums)
        if ($LASTEXITCODE -ne 0) { throw 'Release checksum signature rejected' }
        $sumsText = Get-Content -LiteralPath (Join-Path $cache $sums) -Raw
        $entry = [regex]::Matches($sumsText, '(?m)^([a-fA-F0-9]{64})[ \t]+\*?' + [regex]::Escape($zip) + '\r?$')
        $archive = Join-Path $cache $zip
        if ($entry.Count -ne 1 -or (Get-FileHash -LiteralPath $archive).Hash -ne $entry[0].Groups[1].Value) {
            throw 'Windows asset checksum rejected'
        }
    }
    if (!$StageOnly -and (Test-InUse)) {
        if ($devChannel) {
            # 설치는 새 판본 폴더를 더하고 포인터만 바꾸므로, dev 빌드는 일하는 대화를 멈추지 않고 바로 설치한다. NAS 배포 중일 때만 미룬다.
            if (Test-NasBusy) {
                Write-Result 'dev_held_for_nas' @{ tag = $tag; commit = $commit; current = $current.commit; pendingSince = $pending.since }
                return
            }
            $script:drainReady = $true
        } elseif (!(Invoke-UpdateDrain $tag $commit $current)) { return }
    }
    $script:installCleared = $true

    $expanded = Join-Path $cache ('.install-' + [guid]::NewGuid().ToString('N'))
    Expand-Archive -LiteralPath $archive -DestinationPath $expanded
    $distribution = Join-Path $expanded 'Agent-One'
    $package = Join-Path $distribution 'package'
    $manager = Join-Path $distribution 'platform/windows/manage.ps1'
    $manifestHash = (Get-Content -LiteralPath (Join-Path $distribution 'manifest.sha256') -Raw).Trim()
    if ($manifestHash -cnotmatch '^([a-f0-9]{64})(?:[ \t]+windows-release\.json)?$') { throw 'Malformed Windows manifest checksum' }
    $digest = $Matches[1]
    $manifest = Get-Content -LiteralPath (Join-Path $package 'windows-release.json') -Raw | ConvertFrom-Json
    if ($manifest.handoff.coreCommit -cne $commit) { throw 'Windows package manifest is not bound to the signed release' }
    if (!$current.contractRef -or $manifest.handoff.contractRef -cne $current.contractRef) {
        Complete-UpdateDrain 'failed'
        Write-Result 'held_for_contract_change' @{ tag = $tag; commit = $commit; current = $current.commit }
        return
    }
    $probe = Join-Path $expanded '.isolated-probe'
    $null = Invoke-Manager Install $probe @{ Package = $package; ManifestSha256 = $digest }
    if ((Invoke-Manager Diagnose $probe @{}).active -cne $digest) { throw 'Isolated activation check failed' }
    if ($StageOnly) {
        Write-Result 'verified_package_staged' @{ tag = $tag; commit = $commit; current = $current.commit; stagedManifest = $digest }
        return
    }
    if ((Read-Install).digest -cne $current.digest -or (Test-InUse)) {
        Write-Result 'verified_waiting_for_quiet_window' @{ tag = $tag; commit = $commit; current = $current.commit }
        return
    }

    $db = Join-Path (Split-Path -Parent $settings.privateConfig) 'runtime.sqlite'
    $backup = Join-Path (Split-Path -Parent $settings.privateConfig) ("runtime.pre-$tag-" + [DateTimeOffset]::Now.ToString('yyyyMMddHHmmssfff') + '.sqlite')
    $saveDb = @'
const { DatabaseSync, backup } = require("node:sqlite");
const [from, to] = process.argv.slice(1);
(async () => {
  const source = new DatabaseSync(from, {readOnly: true});
  try { await backup(source, to); } finally { source.close(); }
  const copy = new DatabaseSync(to, {readOnly: true});
  try { if (Object.values(copy.prepare("PRAGMA quick_check").get())[0] !== "ok") process.exitCode = 1; }
  finally { copy.close(); }
})().catch(() => process.exitCode = 1);
'@
    if (!(Test-Path -LiteralPath $db -PathType Leaf)) { throw 'Existing Agent-One private database unavailable' }
    & $settings.node -e $saveDb $db $backup
    if ($LASTEXITCODE -ne 0) { throw 'Agent-One SQLite backup failed' }
    if ((Read-Install).digest -cne $current.digest -or (Test-InUse)) {
        Write-Result 'verified_waiting_for_quiet_window' @{ tag = $tag; commit = $commit; current = $current.commit }
        return
    }
    $script:installAttempted = $true
    Write-Json $attemptPath @{ tag = $tag; commit = $commit; previous = $current.commit }
    try {
        $null = Invoke-Manager Install $install @{ Package = $package; ManifestSha256 = $digest }
        if ((Invoke-Manager Diagnose $install @{}).active -cne $digest) { throw 'Live manifest did not match staged release' }
    } catch {
        if ((Read-Install).digest -ceq $digest -and !(Test-InUse)) {
            $null = Invoke-Manager Rollback $install @{}
            if ((Read-Install).digest -cne $current.digest) { throw 'Failed activation could not be rolled back' }
        }
        throw
    }
    if ($devChannel) {
        Write-Json $devStatePath @{tag = $tag; commit = $commit}
        if (Test-Path -LiteralPath $devPendingPath) { Remove-Item -LiteralPath $devPendingPath -Force }
    }
    else {
        Write-Json $statePath @{tag = $tag; commit = $commit}
        if (Test-Path -LiteralPath $devStatePath) { Remove-Item -LiteralPath $devStatePath -Force }
    }
    Complete-UpdateDrain 'installed'
    Write-Result 'installed_next_connection_expected' @{ tag = $tag; commit = $commit; previous = $current.commit }
} catch {
    if ($script:installAttempted) { Complete-UpdateDrain 'failed' }
    Write-Result 'failed' @{ error = $_.Exception.Message }
    throw
} finally {
    # 설치해도 되는 때(비우기 완료 또는 조용함)가 된 뒤 설치를 시도하기 전에 끝난 경우(압축 해제·매니페스트 확인·백업 실패, 조용한 때 재확인)에도
    # 앞선 확인에서 멈춘 대화를 푼다. 이미 풀었으면 아무것도 보내지 않는다.
    if ($script:installCleared -and !$script:drainFinished) { Complete-UpdateDrain 'failed' }
    $lock.Dispose()
}
