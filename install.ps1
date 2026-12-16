# PiBop installer for Windows (PowerShell 5.1 & PowerShell 7+).
# Works both locally (`.\install.ps1`) and via one-liner:
#   irm https://raw.githubusercontent.com/danalec/pibop/main/install.ps1 | iex

[CmdletBinding()]
param(
    [switch]$Uninstall,
    [switch]$Default,
    [switch]$NoService,
    [switch]$NoStart,
    [int]$Port = 0,
    [string]$HostAddress = "",
    [string]$VibeAcp = "",
    [string]$PiDir = "",
    [string]$Prefix = ""
)

$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:PIBOP_REPO_URL) { $env:PIBOP_REPO_URL } else { "https://github.com/danalec/pibop.git" }
$ArchiveUrl = if ($env:PIBOP_ARCHIVE_URL) { $env:PIBOP_ARCHIVE_URL } else { "https://github.com/danalec/pibop/archive/refs/heads/main.zip" }
$DefaultPrefix = if ($env:PIBOP_HOME) { $env:PIBOP_HOME } else { Join-Path $env:LOCALAPPDATA "pibop" }
$BinDir = Join-Path $DefaultPrefix "bin"

function Say([string]$Message) {
    Write-Host "[pibop] $Message"
}

function Fail([string]$Message) {
    Write-Host "[pibop] Error: $Message" -ForegroundColor Red
    exit 1
}

function Find-Node {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $fallback = Join-Path $env:ProgramFiles "nodejs\node.exe"
    if (Test-Path $fallback) { return $fallback }
    return $null
}

$NodeExe = Find-Node
if (-not $NodeExe) {
    Fail "Node.js 18+ is required. Install it with: winget install OpenJS.NodeJS.LTS"
}

$NodeMajor = [int](& $NodeExe -p "process.versions.node.split('.')[0]")
if ($NodeMajor -lt 18) {
    $NodeVer = & $NodeExe -v
    Fail "Node.js 18+ is required (found $NodeVer)."
}

# Detect local repo vs remote `irm | iex`
$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { "" }
$IsLocalRepo = $ScriptDir -and (Test-Path (Join-Path $ScriptDir "bin\pibop.mjs")) -and (Test-Path (Join-Path $ScriptDir "src\pibop-installer.mjs"))

$InstallDir = if ($Prefix) {
    $Prefix
} elseif ($IsLocalRepo) {
    $ScriptDir
} else {
    $DefaultPrefix
}

# Build CLI args to forward to `bin/pibop.mjs`
$CliArgs = @()
if ($Default) { $CliArgs += "--default" }
if ($NoService) { $CliArgs += "--no-service" }
if ($NoStart) { $CliArgs += "--no-start" }
if ($Port -gt 0) { $CliArgs += "--port"; $CliArgs += "$Port" }
if ($HostAddress) { $CliArgs += "--host"; $CliArgs += $HostAddress }
if ($VibeAcp) { $CliArgs += "--vibe-acp"; $CliArgs += $VibeAcp }
if ($PiDir) { $CliArgs += "--pi-dir"; $CliArgs += $PiDir }

if ($Uninstall) {
    $CliEntry = Join-Path $InstallDir "bin\pibop.mjs"
    if (Test-Path $CliEntry) {
        & $NodeExe $CliEntry uninstall @CliArgs
    }
    $Shim = Join-Path $BinDir "pibop.cmd"
    if (Test-Path $Shim) {
        Remove-Item -Force $Shim
        Say "Removed $Shim"
    }
    if (($InstallDir -eq $DefaultPrefix) -and (Test-Path $InstallDir)) {
        Remove-Item -Recurse -Force $InstallDir
        Say "Removed $InstallDir"
    }
    Say "PiBop uninstalled."
    exit 0
}

# Fetch/copy into $InstallDir if not already present
if (-not (Test-Path (Join-Path $InstallDir "bin\pibop.mjs"))) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $InstallDir) | Out-Null
    if ($IsLocalRepo) {
        Say "Copying PiBop into $InstallDir..."
        New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
        foreach ($item in @("bin", "src", "package.json")) {
            $src = Join-Path $ScriptDir $item
            if (Test-Path $src) {
                Copy-Item -Recurse -Force $src (Join-Path $InstallDir $item)
            }
        }
    } elseif (Get-Command git -ErrorAction SilentlyContinue) {
        Say "Cloning PiBop into $InstallDir..."
        & git clone --depth 1 $RepoUrl $InstallDir
    } else {
        Say "Downloading PiBop archive into $InstallDir..."
        $TmpZip = Join-Path ([System.IO.Path]::GetTempPath()) ("pibop-" + [guid]::NewGuid().ToString("N") + ".zip")
        $TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("pibop-" + [guid]::NewGuid().ToString("N"))
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $ArchiveUrl -OutFile $TmpZip
            Expand-Archive -Path $TmpZip -DestinationPath $TmpDir -Force
            $Inner = Get-ChildItem -Directory $TmpDir | Select-Object -First 1
            if (-not $Inner) { Fail "Failed to extract PiBop archive." }
            if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir }
            Move-Item -Path $Inner.FullName -Destination $InstallDir
        } finally {
            Remove-Item -Force -ErrorAction SilentlyContinue $TmpZip
            Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $TmpDir
        }
    }
}

# Create `pibop.cmd` shim in %LOCALAPPDATA%\pibop\bin and add to User PATH
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$ShimPath = Join-Path $BinDir "pibop.cmd"
$ShimContent = "@echo off`r`n`"$NodeExe`" `"$InstallDir\bin\pibop.mjs`" %*`r`n"
Set-Content -Path $ShimPath -Value $ShimContent -Encoding ASCII

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$PathParts = if ($UserPath) { $UserPath -split ";" | Where-Object { $_ -ne "" } } else { @() }
$AlreadyInPath = $PathParts | Where-Object { $_.TrimEnd("\").ToLowerInvariant() -eq $BinDir.TrimEnd("\").ToLowerInvariant() }
if (-not $AlreadyInPath) {
    $NewPath = ($PathParts + $BinDir) -join ";"
    [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
    if ($env:Path -notlike "*$BinDir*") {
        $env:Path = "$env:Path;$BinDir"
    }
    Say "Added $BinDir to your User PATH (open a new terminal to use 'pibop')."
}

# Run the PiBop installer for pi
& $NodeExe (Join-Path $InstallDir "bin\pibop.mjs") install @CliArgs
exit $LASTEXITCODE
