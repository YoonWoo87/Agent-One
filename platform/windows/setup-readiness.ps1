# 실제 MCP 응답과 사설 원문 라우트의 인증을 확인한다.

function Test-SetupMcp([string]$Mode,[string[]]$Expected){
    $requests=@(
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"agent-one-setup","version":"1"}}}',
        '{"jsonrpc":"2.0","method":"notifications/initialized"}',
        '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
    )
    $responses=$requests | & $pwsh -NoProfile -NonInteractive -File $Manager -Root $Root -NodePath $NodePath -OrcaPath $OrcaPath -Action Operate -Mode $Mode -ConfigPath $ConfigPath
    if($LASTEXITCODE -ne 0){throw "Agent-One $Mode MCP did not start"}
    $replies=@($responses | ForEach-Object {$_ | ConvertFrom-Json})
    $init=@($replies | Where-Object id -EQ 1)
    $listed=@($replies | Where-Object id -EQ 2)
    $observed=@($listed[0].result.tools.name | Where-Object {$_})
    if($init.Count -ne 1 -or $init[0].result.serverInfo.name -cne 'agent-one' -or
        $listed.Count -ne 1 -or $observed.Count -ne $Expected.Count -or (Compare-Object $observed $Expected -CaseSensitive)){
        throw "Agent-One $Mode MCP returned an unexpected capability list"
    }
}

function Get-SetupViewerDigest([securestring]$Password){
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($Password)
    try {Get-SetupFingerprint ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr))}
    finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)}
}

function Test-SetupViewer($Config,[securestring]$Password){
    $origin=[uri]$Config.origin
    if(!$origin.IsAbsoluteUri -or $origin.Scheme -cne 'https' -or $origin.UserInfo -or $origin.PathAndQuery -ne '/' -or $origin.Fragment){
        throw 'Use the configured private HTTPS viewer origin'
    }
    $address=[uri]::new($origin,('/agent-one-i02/original?source=setup-'+[guid]::NewGuid().ToString('N')+
        '&revision=1&manifest='+('0'*64)+'&file=setup.txt'))
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($Password)
    try {
        $secret=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
        $request=@{Uri=$address; Method='Head'; TimeoutSec=8; MaximumRedirection=0; SkipHttpErrorCheck=$true; ErrorAction='Stop'}
        $unauthorized=Invoke-WebRequest @request
        if($unauthorized.StatusCode -ne 401 -or ($unauthorized.Headers['WWW-Authenticate'] -join '') -cne 'Basic realm="Agent-One"'){
            throw 'The private viewer did not confirm the active owner identity'
        }
        $auth=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('agent-one:'+$secret))
        $authorized=Invoke-WebRequest @request -Headers @{Authorization=('Basic '+$auth)}
        if($authorized.StatusCode -ne 404 -or ($authorized.Headers['X-Content-Type-Options'] -join '') -ine 'nosniff'){
            throw 'The private viewer did not accept the owner credentials'
        }
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    }
}

function Test-SetupViewerHealth([string]$Address,[int]$Timeout){
    try {
        $response=Invoke-WebRequest -Uri $Address -TimeoutSec $Timeout -MaximumRedirection 0 -ErrorAction Stop
        $body=$response.Content
        if($body -is [byte[]]){$body=[Text.Encoding]::UTF8.GetString($body)}
        return $response.StatusCode -eq 200 -and $body -ceq 'ready'
    } catch {return $false}
}

function Start-SetupViewer([string]$Resolver){
    if(![IO.Path]::IsPathFullyQualified($Resolver)){throw 'Use the registered viewer port resolver'}
    . ((Confirm-PlainPath $Resolver $false).FullName)
    $port=Get-ProjectPort -Project agent-one -Profile i02-windows -Service viewer
    $health="http://127.0.0.1:$port/__agent_one_local_health"
    if(Test-SetupViewerHealth $health 2){return $port}
    Assert-ProjectPortsAvailable -Project agent-one -Profile i02-windows
    $start=[Diagnostics.ProcessStartInfo]::new($pwsh)
    $start.CreateNoWindow=$true
    $start.WindowStyle=[Diagnostics.ProcessWindowStyle]::Hidden
    foreach($argument in @('-NoProfile','-NonInteractive','-File',$Manager,'-Action','Operate','-Mode','viewer',
        '-Root',$Root,'-NodePath',$NodePath,'-OrcaPath',$OrcaPath,'-ConfigPath',$ConfigPath,'-PortResolver',$Resolver)){
        $start.ArgumentList.Add($argument)
    }
    $process=[Diagnostics.Process]::Start($start)
    try {
        for($attempt=0;$attempt -lt 8 -and !$process.HasExited;$attempt++){
            Start-Sleep -Milliseconds 400
            if(Test-SetupViewerHealth $health 1){return $port}
        }
        if(!$process.HasExited){$process.Kill($true)}
        throw 'The registered private viewer did not start'
    } finally {$process.Dispose()}
}

function Confirm-SetupServe($Config,[int]$Port){
    $tailscale=(Get-Command tailscale.exe).Source
    $status=& $tailscale status --json | ConvertFrom-Json -AsHashtable
    $origin=[uri]$Config.origin
    if($LASTEXITCODE -ne 0 -or $status.BackendState -cne 'Running' -or !$status.Self.DNSName -or
        $origin.Scheme -cne 'https' -or $origin.Port -ne 443 -or $origin.Host -ine $status.Self.DNSName.TrimEnd('.')){
        throw 'Private Serve must use the signed-in local Tailscale hostname'
    }
    $binding=$origin.Host+':443'
    $mount='/agent-one-i02'
    $target="http://127.0.0.1:$Port"
    $served=& $tailscale serve status --json | ConvertFrom-Json -AsHashtable
    if($LASTEXITCODE -ne 0 -or !$served){throw 'Could not read Tailscale Serve settings'}
    if($served.AllowFunnel -and $served.AllowFunnel[$binding]){throw 'The Agent-One HTTPS hostname must be private'}
    $current=if($served.Web -and $served.Web[$binding]){$served.Web[$binding].Handlers[$mount]}
    if($current -and $current.Proxy -cne $target){throw 'Another service already owns the Agent-One Serve path'}
    if(!$current){
        $null=& $tailscale serve --bg --https=443 "--set-path=$mount" $target
        if($LASTEXITCODE -ne 0){throw 'Tailscale did not configure the private Agent-One route'}
        $served=& $tailscale serve status --json | ConvertFrom-Json -AsHashtable
        if($LASTEXITCODE -ne 0 -or !$served.Web -or !$served.Web[$binding] -or
            $served.Web[$binding].Handlers[$mount].Proxy -cne $target -or
            ($served.AllowFunnel -and $served.AllowFunnel[$binding])){
            throw 'The configured Serve route failed readback'
        }
    }
}
