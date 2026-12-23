# OwnWatch One-Command Windows Installer (Node.js + FFmpeg + MovieBox-API + Background Task)
# Usage: irm https://raw.githubusercontent.com/ownwatch/ownwatch/main/install.ps1 | iex
param(
  [string]$RepoUrl = "https://github.com/ownwatch/ownwatch.git",
  [string]$InstallRoot = "$env:LOCALAPPDATA\OwnWatch",
  [int]$Port = 3000
)

$ErrorActionPreference = "Stop"

function Ensure-WingetPackage {
  param([string]$CommandName, [string]$PackageId, [string]$DisplayName)
  if (Get-Command $CommandName -ErrorAction SilentlyContinue) {
    Write-Host "  [ok] $DisplayName already installed."
    return
  }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Warning "winget not found. Please install $DisplayName ($PackageId) manually."
    return
  }
  Write-Host "==> Installing $DisplayName via winget..."
  winget install --id $PackageId --exact --silent --accept-package-agreements --accept-source-agreements
}

function Refresh-SessionPath {
  $machine = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [System.Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$machine;$user;$env:USERPROFILE\.local\bin"
}

Write-Host "==> Setting up OwnWatch with automatic dependencies..."

Ensure-WingetPackage -CommandName "git"    -PackageId "Git.Git"           -DisplayName "Git"
Ensure-WingetPackage -CommandName "node"   -PackageId "OpenJS.NodeJS.LTS" -DisplayName "Node.js LTS"
Ensure-WingetPackage -CommandName "ffmpeg" -PackageId "Gyan.FFmpeg"       -DisplayName "FFmpeg"
Ensure-WingetPackage -CommandName "python" -PackageId "Python.Python.3.12" -DisplayName "Python 3.12"
Ensure-WingetPackage -CommandName "uv"     -PackageId "astral-sh.uv"      -DisplayName "uv"

Refresh-SessionPath

# Install moviebox-api automatically (zero manual configuration required)
if (Get-Command uv -ErrorAction SilentlyContinue) {
  Write-Host "==> Installing moviebox-api[cli] via uv..."
  uv tool install "moviebox-api[cli]" 2>$null
  if ($LASTEXITCODE -ne 0) { uv tool upgrade "moviebox-api[cli]" 2>$null }
} elseif (Get-Command pip -ErrorAction SilentlyContinue) {
  Write-Host "==> Installing moviebox-api[cli] via pip..."
  pip install --user "moviebox-api[cli]"
}

$appDir = Join-Path $InstallRoot "app"
$dataDir = Join-Path $InstallRoot "data"
New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null

if (Test-Path (Join-Path $appDir ".git")) {
  Write-Host "==> Updating OwnWatch..."
  git -C $appDir pull --ff-only
} else {
  Write-Host "==> Cloning OwnWatch..."
  git clone --depth 1 $RepoUrl $appDir
}

Write-Host "==> Installing Node dependencies and building UI..."
Push-Location $appDir
try {
  npm install
  npm run build
} finally {
  Pop-Location
}

# Create hidden background launcher & register Windows Scheduled Task on logon
$nodePath = (Get-Command node).Source
$launcherPath = Join-Path $InstallRoot "start-ownwatch.ps1"
@"
`$env:NODE_ENV = "production"
`$env:OWNWATCH_DATA_DIR = "$dataDir"
`$env:OWNWATCH_PORT = "$Port"
Set-Location "$appDir"
& "$nodePath" "$appDir\server.ts"
"@ | Set-Content -Path $launcherPath -Encoding UTF8

$taskName = "OwnWatch"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcherPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description "OwnWatch Self-Hosted Media Server" | Out-Null
Start-ScheduledTask -TaskName $taskName

Write-Host ""
Write-Host "OwnWatch is installed and running in the background!"
Write-Host "Open:  http://localhost:$Port"
Write-Host "Data:  $dataDir"
Write-Host "Stop:  Stop-ScheduledTask -TaskName OwnWatch"
Write-Host "Start: Start-ScheduledTask -TaskName OwnWatch"
