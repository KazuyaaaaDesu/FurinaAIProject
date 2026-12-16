<#
Lumi first-install bootstrap.

Modes (exactly one, default -Check):
  -Check   read-only inventory; reports present / missing / unhealthy
  -DryRun  prints exactly what -Apply would run; executes nothing
  -Apply   performs the pinned steps; each network/install step needs confirmation
           unless -Yes is passed (the launcher passes -Yes after its consent screen)

Never reads or prints credentials, never writes into data/, never pushes.
#>
[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$DryRun,
    [switch]$Apply,
    [switch]$Yes,
    [switch]$Json,
    [string]$RepoRoot = ''
)

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $base = $PSScriptRoot
    if ([string]::IsNullOrWhiteSpace($base)) {
        $base = Split-Path -Parent $MyInvocation.MyCommand.Path
    }
    $RepoRoot = Split-Path -Parent $base
}

$ErrorActionPreference = 'Stop'
$script:results = New-Object System.Collections.ArrayList
$script:plan = New-Object System.Collections.ArrayList

function Add-Result {
    param([string]$Id, [string]$Status, [string]$Detail)
    [void]$script:results.Add([ordered]@{ id = $Id; status = $Status; detail = $Detail })
}

function Test-Loopback {
    param([string]$Url)
    try {
        $u = [System.Uri]$Url
        if ($u.Scheme -ne 'http' -and $u.Scheme -ne 'https') { return $false }
        if (-not [string]::IsNullOrEmpty($u.UserInfo)) { return $false }
        return ($u.Host -eq '127.0.0.1' -or $u.Host -eq 'localhost' -or $u.Host -eq '[::1]' -or $u.Host -eq '::1')
    } catch { return $false }
}

function Test-Health {
    param([string]$Url)
    try {
        $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
        return ($response.StatusCode -ge 200 -and $response.StatusCode -lt 500)
    } catch { return $false }
}

function Get-DotnetSdkInfo {
    $candidates = @(
        'dotnet.exe',
        (Join-Path $env:USERPROFILE '.dotnet\dotnet.exe'),
        (Join-Path $env:LOCALAPPDATA 'Microsoft\dotnet\dotnet.exe')
    )
    $firstFound = $null
    foreach ($candidate in $candidates) {
        $command = $null
        try { $command = Get-Command $candidate -ErrorAction Stop } catch { continue }
        if (-not $command) { continue }
        $sdks = @()
        try { $sdks = @(& $command.Source --list-sdks 2>$null) } catch { }
        $hasTen = @($sdks | Where-Object { $_ -match '^10\.' }).Count -gt 0
        if ($hasTen) {
            return @{ path = $command.Source; sdk10 = $true; sdks = $sdks }
        }
        if (-not $firstFound) {
            $firstFound = @{ path = $command.Source; sdk10 = $false; sdks = $sdks }
        }
    }
    return $firstFound
}

function Confirm-Step {
    param([string]$Prompt)
    if ($Yes) { return $true }
    $answer = Read-Host "$Prompt [y/N]"
    return ($answer -match '^(y|yes)$')
}

function Format-Argument {
    param([string]$Value)
    if ($Value -match '[\s"]') {
        return '"' + ($Value -replace '"', '\"') + '"'
    }
    return $Value
}

function Invoke-Pinned {
    param([string[]]$Command, [string]$WorkingDirectory)
    $exe = $Command[0]
    $arguments = @()
    if ($Command.Length -gt 1) {
        $arguments = $Command[1..($Command.Length - 1)] | ForEach-Object { Format-Argument $_ }
    }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exe
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.Arguments = ($arguments -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $process = [System.Diagnostics.Process]::Start($psi)
    $stdout = $process.StandardOutput.ReadToEnd()
    $stderr = $process.StandardError.ReadToEnd()
    $process.WaitForExit()
    return [ordered]@{
        exitCode = $process.ExitCode
        output   = (($stdout + "`n" + $stderr).Trim() -split "`n" | Select-Object -Last 8) -join "`n"
    }
}

$mode = 'Check'
if ($DryRun) { $mode = 'DryRun' }
if ($Apply) { $mode = 'Apply' }
if ($Check -and ($DryRun -or $Apply)) { throw 'Use only one of -Check, -DryRun, -Apply.' }

$configPath = Join-Path $RepoRoot 'shared\config\agent.json'
$manifestPath = Join-Path $RepoRoot 'shared\config\tool-setup.json'

# 1. Repository
if (-not (Test-Path (Join-Path $RepoRoot 'package.json'))) {
    Add-Result 'repo' 'fail' "No package.json under $RepoRoot"
} else {
    $branch = ''
    try { $branch = (& git -C $RepoRoot rev-parse --abbrev-ref HEAD 2>$null) } catch { }
    Add-Result 'repo' 'ok' "root=$RepoRoot branch=$branch"
}

# 2. Node and npm
$node = $null
try { $node = (& node --version 2>$null) } catch { }
if ($node) { Add-Result 'node' 'ok' $node } else { Add-Result 'node' 'fail' 'node is not on PATH' }

$npm = $null
try { $npm = (& cmd.exe /c 'npm.cmd --version' 2>$null) } catch { }
if ($npm) { Add-Result 'npm' 'ok' $npm } else { Add-Result 'npm' 'fail' 'npm.cmd is not available' }

# 3. Workspace dependencies and web build
$nodeModules = Test-Path (Join-Path $RepoRoot 'node_modules')
Add-Result 'nodeModules' $(if ($nodeModules) { 'ok' } else { 'missing' }) $(if ($nodeModules) { 'workspace dependencies present' } else { 'npm.cmd install has not run' })
$dist = Test-Path (Join-Path $RepoRoot 'apps\web\dist\PetStage.html')
Add-Result 'webBuild' $(if ($dist) { 'ok' } else { 'missing' }) $(if ($dist) { 'Vite output present' } else { 'npm run build has not run' })

# 4. .NET SDK for the desktop and launcher
$dotnetInfo = Get-DotnetSdkInfo
if (-not $dotnetInfo) {
    Add-Result 'dotnetSdk' 'fail' 'dotnet was not found on PATH or in the usual user locations'
} else {
    Add-Result 'dotnetSdk' $(if ($dotnetInfo.sdk10) { 'ok' } else { 'missing' }) "dotnet=$($dotnetInfo.path) sdk10=$($dotnetInfo.sdk10)"
}

# 5. Ollama (external service: status only)
$ollamaUrl = 'http://127.0.0.1:11434/api/tags'
if (Test-Health $ollamaUrl) {
    $required = @('llama3.1:latest', 'qwen2.5vl:3b')
    $present = @()
    try {
        $tags = Invoke-RestMethod -Uri $ollamaUrl -TimeoutSec 3
        $present = @($tags.models | ForEach-Object { $_.name })
    } catch { }
    $missing = @($required | Where-Object { $present -notcontains $_ })
    if ($missing.Count -eq 0) { Add-Result 'ollama' 'ok' 'running; required models present' }
    else { Add-Result 'ollama' 'missing' ("running; missing models: " + ($missing -join ', ')) }
} else {
    Add-Result 'ollama' 'missing' 'not running on 127.0.0.1:11434 (install or start it yourself)'
}

# 6. arcanaTeX
$arcana = 'G:\tools\arcanatex'
if (-not (Test-Path $arcana)) {
    Add-Result 'arcanaTeX' 'missing' "root $arcana not found"
} else {
    $version = ''
    $packageJson = Join-Path $arcana 'package.json'
    if (Test-Path $packageJson) {
        try { $version = (Get-Content $packageJson -Raw | ConvertFrom-Json).version } catch { }
    }
    $hasModules = Test-Path (Join-Path $arcana 'node_modules')
    $status = 'ok'
    if (-not $hasModules) { $status = 'missing' }
    Add-Result 'arcanaTeX' $status "root=$arcana version=$version node_modules=$hasModules"
}

# 7. OmniVoice and Discord speech environments (presence only)
$venvPython = Join-Path $RepoRoot 'omnivoice\.venv\Scripts\python.exe'
$venvPresent = Test-Path $venvPython
Add-Result 'omniVoiceVenv' $(if ($venvPresent) { 'ok' } else { 'missing' }) $(if ($venvPresent) { 'python present' } else { 'omnivoice\.venv is absent' })
$omniScript = Test-Path (Join-Path $RepoRoot 'services\speech\omnivoice\omnivoice_server.py')
Add-Result 'omniVoiceScript' $(if ($omniScript) { 'ok' } else { 'missing' }) 'server script present'

# 8. Loopback-only upstream configuration
if (Test-Path $configPath) {
    try {
        $config = Get-Content $configPath -Raw | ConvertFrom-Json
        $urls = @($config.ollamaUrl, $config.storageUrl, $config.arcanatexUrl) | Where-Object { $_ }
        $bad = @($urls | Where-Object { -not (Test-Loopback $_) })
        if ($bad.Count -eq 0) { Add-Result 'loopbackConfig' 'ok' 'all configured upstreams are loopback' }
        else { Add-Result 'loopbackConfig' 'fail' ("$($bad.Count) configured upstream URL(s) are not loopback http(s); values are not echoed") }
    } catch {
        Add-Result 'loopbackConfig' 'fail' 'agent.json could not be parsed'
    }
} else {
    Add-Result 'loopbackConfig' 'fail' "missing $configPath"
}

# 9. Running services
$services = @(
    @{ id = 'storage'; url = 'http://127.0.0.1:4317/api/health' },
    @{ id = 'agentApi'; url = 'http://127.0.0.1:4319/health' },
    @{ id = 'omniVoice'; url = 'http://127.0.0.1:8765/health' },
    @{ id = 'arcanaTeXApi'; url = 'http://127.0.0.1:3001/api/health' }
)
foreach ($service in $services) {
    Add-Result $service.id $(if (Test-Health $service.url) { 'ok' } else { 'stopped' }) $service.url
}

# 10. Plan for -DryRun / -Apply
if (Test-Path $manifestPath) {
    try {
        $manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
        $plannedCommands = @{}
        foreach ($tool in $manifest.tools) {
            $install = @($tool.installCommand)
            if ($install.Count -eq 0) { continue }
            $commandText = ($install -join ' ')
            # Several tools share npm.cmd install; plan it once.
            if ($plannedCommands.ContainsKey($commandText)) { continue }
            $plannedCommands[$commandText] = $true
            [void]$script:plan.Add([ordered]@{
                id    = $tool.id
                action = 'install'
                command = $commandText
                cwd   = $tool.cwd
            })
        }
        if (-not $dist) {
            [void]$script:plan.Add([ordered]@{
                id    = 'webBuild'
                action = 'build'
                command = 'cmd.exe /c npm.cmd run build'
                cwd   = '.'
            })
        }
        # Apply always runs these as the plan's smoke check (step 7).
        [void]$script:plan.Add([ordered]@{
            id    = 'smoke'
            action = 'check'
            command = 'cmd.exe /c npm.cmd test'
            cwd   = '.'
        })
        [void]$script:plan.Add([ordered]@{
            id    = 'smoke'
            action = 'check'
            command = 'cmd.exe /c npm.cmd run lint'
            cwd   = '.'
        })
    } catch {
        Add-Result 'manifest' 'fail' 'tool-setup.json could not be parsed'
    }
} else {
    Add-Result 'manifest' 'fail' "missing $manifestPath"
}

$failed = @($script:results | Where-Object { $_.status -eq 'fail' })
$report = [ordered]@{
    mode    = $mode
    repo    = $RepoRoot
    ok      = ($failed.Count -eq 0)
    results = $script:results
    plan    = $script:plan
}

if ($mode -ne 'Apply') {
    if ($Json) {
        $report | ConvertTo-Json -Depth 6
    } else {
        Write-Host "Lumi setup ($mode) - $RepoRoot"
        foreach ($result in $script:results) {
            Write-Host ("  [{0,-7}] {1,-16} {2}" -f $result.status, $result.id, $result.detail)
        }
        if ($mode -ne 'Check') {
            Write-Host 'Planned commands:'
            foreach ($step in $script:plan) {
                Write-Host ("  {0}: {1} (cwd {2})" -f $step.id, $step.command, $step.cwd)
            }
        }
        Write-Host 'No changes were made.'
    }
    exit 0
}

# -Apply
if ($failed.Count -gt 0) {
    $report.ok = $false
    if ($Json) { $report | ConvertTo-Json -Depth 6 } else { Write-Host 'Hard failures present; nothing was applied.' }
    exit 1
}

$applied = New-Object System.Collections.ArrayList
$stepFailures = New-Object System.Collections.ArrayList

function Invoke-ApplyStep {
    param([string]$Label, [string[]]$Command, [string]$WorkingDirectory, [string]$Prompt)
    if (-not (Confirm-Step $Prompt)) {
        [void]$applied.Add("$Label skipped")
        return
    }
    $outcome = Invoke-Pinned $Command $WorkingDirectory
    [void]$applied.Add("$Label exit=$($outcome.exitCode)")
    if ($outcome.exitCode -ne 0) {
        [void]$stepFailures.Add("$Label exit=$($outcome.exitCode)")
    }
}

if (-not $nodeModules) {
    Invoke-ApplyStep 'npm install' @('cmd.exe', '/c', 'npm.cmd', 'install') $RepoRoot 'Run npm.cmd install in the repo? (network may be needed)'
}

if (-not $dist) {
    Invoke-ApplyStep 'npm run build' @('cmd.exe', '/c', 'npm.cmd', 'run', 'build') $RepoRoot 'Run npm run build (Vite) now?'
}

$arcanaModules = Test-Path (Join-Path $arcana 'node_modules')
if ((Test-Path $arcana) -and (-not $arcanaModules)) {
    Invoke-ApplyStep 'arcanaTeX install' @('cmd.exe', '/c', 'corepack', 'pnpm', 'install', '--frozen-lockfile') $arcana 'Run the pinned pnpm install for arcanaTeX? (network)'
}

# Plan step 7: a short smoke test after the pinned steps.
Invoke-ApplyStep 'npm test' @('cmd.exe', '/c', 'npm.cmd', 'test') $RepoRoot 'Run the test suite as a smoke check?'
Invoke-ApplyStep 'npm run lint' @('cmd.exe', '/c', 'npm.cmd', 'run', 'lint') $RepoRoot 'Run the linter as a smoke check?'

$report.ok = ($stepFailures.Count -eq 0)
$report.applied = $applied
$report.failures = $stepFailures

$receipt = @()
$receipt += '# Lumi setup receipt'
$receipt += ''
$receipt += "Date: $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
$receipt += "Repo: $RepoRoot"
$receipt += "Mode: $mode"
$receipt += "Outcome: $(if ($report.ok) { 'ok' } else { 'failed' })"
$receipt += ''
$receipt += '## Checks'
$receipt += ''
foreach ($result in $script:results) {
    $receipt += ("- {0}: {1} - {2}" -f $result.id, $result.status, $result.detail)
}
$receipt += ''
$receipt += '## Applied steps'
$receipt += ''
if ($applied.Count -eq 0) { $receipt += '- none' } else { foreach ($line in $applied) { $receipt += "- $line" } }
$receipt += ''
$receipt += '## Failures'
$receipt += ''
if ($stepFailures.Count -eq 0) { $receipt += '- none' } else { foreach ($line in $stepFailures) { $receipt += "- $line" } }
$receipt += ''
$receipt += 'No credentials or file contents are recorded here; only presence and versions.'

$receiptPath = 'G:\agents\Documents\lumi-setup-receipt-2026.md'
$receipt | Set-Content -Path $receiptPath -Encoding UTF8

if ($Json) {
    $report | ConvertTo-Json -Depth 6
} else {
    Write-Host "Receipt written: $receiptPath"
    if (-not $report.ok) { Write-Host ('Failed steps: ' + ($stepFailures -join '; ')) }
}

if ($report.ok) { exit 0 } else { exit 1 }
