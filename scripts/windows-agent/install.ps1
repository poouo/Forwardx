#requires -Version 5.1
[CmdletBinding(DefaultParameterSetName="Discovery")]
param(
    [string]$PanelUrl,
    [Parameter(ParameterSetName="Discovery")][string]$DiscoveryKey,
    [Parameter(ParameterSetName="Recovery",Mandatory)][string]$Token,
    [Parameter(ParameterSetName="PromptRecovery",Mandatory)][switch]$Recover,
    [Parameter(ParameterSetName="Upgrade",Mandatory)][switch]$Upgrade,
    [Parameter(ParameterSetName="ConfigApp",Mandatory)][switch]$FromConfigApp,
    [Parameter(ParameterSetName="Uninstall",Mandatory)][switch]$Uninstall,
    [Parameter(ParameterSetName="Check",Mandatory)][switch]$Check
)
$ErrorActionPreference = "Stop"
$serviceName = "ForwardXAgent"
$source = Join-Path $PSScriptRoot "forwardx-agent.exe"
$root = Join-Path ([Environment]::GetFolderPath("ProgramFiles")) "ForwardX Agent"
$binary = Join-Path $root "forwardx-agent.exe"
$config = Join-Path $root "config.json"
$utf8 = New-Object System.Text.UTF8Encoding($false)
$engines = @("forwardx-fxp.exe","forwardx-runtime.exe")
if (-not $Uninstall) {
    $engineHashes = [IO.File]::ReadAllLines((Join-Path $PSScriptRoot "engines.sha256"))
    $files = @()
    foreach ($name in @("forwardx-agent.exe") + $engines) {
        $src = Join-Path $PSScriptRoot $name
        $dst = Join-Path $root $name
        $hash = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
        if ($name -ne "forwardx-agent.exe" -and $engineHashes -notcontains "$hash  $name") {
            throw "Runtime checksum mismatch: $name"
        }
        $files += [PSCustomObject]@{Source=$src;Destination=$dst;Hash=$hash;Replaced=$false;Original=(Test-Path -LiteralPath $dst)}
    }
    $expected = [IO.File]::ReadAllText((Join-Path $PSScriptRoot "agent.sha256")).Trim()
    if ($expected -notmatch "^[a-fA-F0-9]{64}$" -or (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $expected) {
        throw "Agent checksum mismatch. Download the bundle again."
    }
    $version = & $source --version
    if ($LASTEXITCODE -ne 0 -or !$version) { throw "This Agent cannot run on this computer." }
    if ($Check) {
        $gui = Join-Path $PSScriptRoot "ForwardX.Config.exe"
        $expectedGui = [IO.File]::ReadAllText((Join-Path $PSScriptRoot "config-app.sha256")).Trim()
        if ((Get-FileHash -LiteralPath $gui -Algorithm SHA256).Hash -ne $expectedGui) { throw "Configuration app checksum mismatch." }
    }
    Write-Host "ForwardX Agent $version - checksum OK"
    if ($Check) { return }
}
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw "Run in an elevated PowerShell." }
if (![Environment]::Is64BitProcess) { throw "Use 64-bit PowerShell." }
$service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
$wasRunning = $service -and $service.Status -ne "Stopped"
function Stop-ForwardXAgent {
    if ($service -and $service.Status -ne "Stopped") {
        Stop-Service -Name $serviceName -ErrorAction Stop
        $service.WaitForStatus("Stopped", [TimeSpan]::FromSeconds(25))
    }
}
if ($Uninstall) {
    Stop-ForwardXAgent
    if ($service) {
        & "$env:SystemRoot\System32\sc.exe" delete $serviceName
        if ($LASTEXITCODE -ne 0) { throw "Cannot remove service." }
    }
    foreach ($name in @("forwardx-agent.exe") + $engines) {
        $dst = Join-Path $root $name
        if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst }
    }
    Write-Host "Service removed. Configuration and logs retained at $root"
    return
}
if ($source -eq $binary) { throw "Run the installer from an extracted bundle outside the service directory." }
if (!(Test-Path -LiteralPath $root)) { New-Item -ItemType Directory -Path $root | Out-Null }
if ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Invalid service directory." }
# Only SYSTEM and the local Administrators group may access the Agent token.
& "$env:SystemRoot\System32\icacls.exe" $root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Cannot protect service directory." }
$exists = Test-Path -LiteralPath $config
if ($Upgrade -and !$exists) { throw "Missing configuration. Install first." }
if ($FromConfigApp) {
    # No credentials in process arguments, history or temporary request files.
    $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
    try { $request = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
    $PanelUrl = [string]$request.panelUrl
    $interval = [int]$request.interval
    if ($interval -lt 3 -or $interval -gt 15) { throw "Invalid interval." }
    $expectedConfig = if ($exists) { (Get-FileHash -LiteralPath $config -Algorithm SHA256).Hash } else { "" }
    if ($request.expectedConfig -ne $expectedConfig) { throw "CONFIG_CHANGED" }
    $settings = if ($exists) { [IO.File]::ReadAllText($config) | ConvertFrom-Json } else { [PSCustomObject]@{} }
    switch ($request.mode) {
        "edit" {
            if (!$exists) { throw "CONFIG_CHANGED" }
            $Token = [string]$settings.token
        }
        "recover" { $Token = [string]$request.secret }
        "discover" {
            if ($exists) { throw "CONFIG_CHANGED" }
            $DiscoveryKey = [string]$request.secret
        }
        default { throw "Invalid enrollment mode." }
    }
    if ($request.mode -ne "discover" -and !$Token) { throw "Missing token." }
    if ($request.mode -eq "discover" -and !$DiscoveryKey) { throw "Missing discovery key." }
    $proxyUrl = [string]$request.proxyUrl
    if ($request.keepProxy) { $proxyUrl = [string]$settings.proxyUrl }
    $setup = @{action="validate"; panelUrl=$PanelUrl; proxyUrl=$proxyUrl}
    function Invoke-ForwardXSetup {
        $OutputEncoding = $utf8
        $reply = ($setup | ConvertTo-Json -Compress | & $source --windows-setup) | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or $reply.code -ne "ok") { throw "SETUP_FAILED_$($reply.code)" }
        return $reply
    }
    Invoke-ForwardXSetup | Out-Null
    # Ordinary edits never replace the installed executables.
    if ($service -and (Test-Path -LiteralPath $binary)) { $files = @() }
}
if (!$Upgrade) {
    if (!$PanelUrl) { $PanelUrl = Read-Host "Panel URL" }
    $PanelUrl = $PanelUrl.Trim().TrimEnd("/")
    $uri = [uri]$PanelUrl
    if (!$uri.IsAbsoluteUri -or $uri.Scheme -notin @("https","http") -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
        throw "Invalid panel URL"
    }
    if ($uri.Scheme -ne "https" -and !$uri.IsLoopback) { throw "Use an HTTPS panel URL for enrollment." }
    if ($Recover) {
        $secret = Read-Host "Agent token" -AsSecureString
        $Token = (New-Object Net.NetworkCredential("", $secret)).Password
        if (!$Token) { throw "Agent token is required." }
    }
    if (!$Token) {
        if ($exists) { throw "Already configured. Use -Upgrade to preserve the existing identity or -Recover to recover a host." }
        if (!$DiscoveryKey) {
            $secret = Read-Host "Panel discovery key" -AsSecureString
            $DiscoveryKey = (New-Object Net.NetworkCredential("", $secret)).Password
        }
        if ($DiscoveryKey -notmatch '^[a-f0-9]{64}$') { throw "Invalid discovery key." }
        $idPath = Join-Path $root "discovery.id"
        if (!(Test-Path -LiteralPath $idPath)) {
            $bytes = New-Object byte[] 32
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
            [IO.File]::WriteAllText($idPath, [BitConverter]::ToString($bytes).Replace("-", "").ToLowerInvariant(), $utf8)
        }
        if ($FromConfigApp) {
            $setup.action = "discover"
            $setup.discoveryKey = $DiscoveryKey
            $setup.registrationId = [IO.File]::ReadAllText($idPath)
            $reply = Invoke-ForwardXSetup
        } else {
            $body = @{ registrationId=[IO.File]::ReadAllText($idPath); hostname=$env:COMPUTERNAME } | ConvertTo-Json -Compress
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            $reply = Invoke-RestMethod -Method Post -Uri "$PanelUrl/api/agent/discover" -Headers @{ Authorization="Bearer $DiscoveryKey" } -ContentType "application/json" -Body $body -TimeoutSec 30 -MaximumRedirection 0
        }
        $Token = $reply.token
    }
    if (!$Token -or $Token -notmatch '^[a-zA-Z0-9_-]{16,256}$') { throw "Invalid Agent token." }
    if ($FromConfigApp) {
        if ($settings.panelUrl -cne $PanelUrl -or $settings.token -cne $Token) {
            foreach ($name in "migrationFallbackPanelUrl","panelMigrationId","panelMigrationStartedAt") {
                $settings.PSObject.Properties.Remove($name)
            }
        }
        $settings | Add-Member -NotePropertyMembers @{panelUrl=$PanelUrl;token=$Token;interval=$interval;proxyUrl=$proxyUrl} -Force
        $json = $settings | ConvertTo-Json -Compress -Depth 32
    } else {
        $json = @{panelUrl=$PanelUrl;token=$Token;interval=10} | ConvertTo-Json -Compress
    }
}
$oldBinary = Test-Path -LiteralPath $binary
if ($exists) { $oldConfig = [IO.File]::ReadAllBytes($config) }
foreach ($file in $files) {
    $staged = $file.Destination + ".new"
    Copy-Item -LiteralPath $file.Source -Destination $staged -Force
    if ((Get-FileHash -LiteralPath $staged -Algorithm SHA256).Hash -ne $file.Hash) { throw "Staged file verification failed." }
}
Stop-ForwardXAgent
$created = $false
$configWritten = $false
try {
    if ($FromConfigApp) {
        $currentConfig = if (Test-Path -LiteralPath $config) { (Get-FileHash -LiteralPath $config -Algorithm SHA256).Hash } else { "" }
        if ($currentConfig -ne $expectedConfig) { throw "CONFIG_CHANGED" }
    }
    foreach ($file in $files) {
        $dst = $file.Destination
        if ($file.Original) { [IO.File]::Replace("$dst.new", $dst, "$dst.previous") }
        else { [IO.File]::Move("$dst.new", $dst) }
        $file.Replaced = $true
    }
    if (!$Upgrade) {
        $tempConfig = Join-Path $root ([IO.Path]::GetRandomFileName())
        try {
            [IO.File]::WriteAllText($tempConfig, $json, $utf8)
            # Windows PowerShell 5.1 converts $null to an invalid empty backup path.
            if ($exists) { [IO.File]::Replace($tempConfig, $config, [NullString]::Value) }
            else { [IO.File]::Move($tempConfig, $config) }
            $configWritten = $true
        } finally {
            if (Test-Path -LiteralPath $tempConfig) { Remove-Item -LiteralPath $tempConfig }
        }
    }
    if (!$service) {
        $command = '"{0}" --config "{1}"' -f $binary, $config
        New-Service -Name $serviceName -BinaryPathName $command -DisplayName "ForwardX Agent" -StartupType Automatic | Out-Null
        $created = $true
    }
    & "$env:SystemRoot\System32\sc.exe" failure $serviceName reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Cannot configure service recovery." }
    Start-Service -Name $serviceName
    (Get-Service -Name $serviceName).WaitForStatus("Running", [TimeSpan]::FromSeconds(25))
} catch {
    Stop-Service -Name $serviceName -ErrorAction SilentlyContinue
    if ($created) { & "$env:SystemRoot\System32\sc.exe" delete $serviceName | Out-Null }
    foreach ($file in $files) {
        if (!$file.Replaced) { continue }
        $dst = $file.Destination
        if ($file.Original) { Copy-Item -LiteralPath "$dst.previous" -Destination $dst -Force }
        else { Remove-Item -LiteralPath $dst -Force }
    }
    if ($configWritten -and $exists) { [IO.File]::WriteAllBytes($config, $oldConfig) }
    elseif ($configWritten -and (Test-Path -LiteralPath $config)) { Remove-Item -LiteralPath $config }
    if ($service -and $oldBinary -and $wasRunning) { Start-Service -Name $serviceName }
    throw
}
foreach ($file in $files) {
    $backup = $file.Destination + ".previous"
    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup }
}
Write-Host "ForwardX Agent is running. Logs: $root\logs"
