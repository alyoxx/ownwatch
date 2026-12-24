# OwnWatch One-Command Windows Installer (Node.js + FFmpeg + MovieBox-API + Background Task)
# Usage: irm https://raw.githubusercontent.com/alyoxx/ownwatch/main/install.ps1 | iex
param(
  [string]$RepoUrl = "https://github.com/alyoxx/ownwatch.git",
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

# Install moviebox-api automatically (Python 3.14 for [cli], graceful fallback for Python 3.12/3.13)
if (Get-Command uv -ErrorAction SilentlyContinue) {
  Write-Host "==> Installing moviebox-api via uv..."
  uv tool install --python 3.14 "moviebox-api[cli]" 2>$null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "    Falling back to moviebox-api (no [cli] extra)..."
    uv tool install "moviebox-api" 2>$null
    if ($LASTEXITCODE -ne 0) { uv tool upgrade "moviebox-api" 2>$null }
  }
} elseif (Get-Command pip -ErrorAction SilentlyContinue) {
  Write-Host "==> Installing moviebox-api via pip..."
  pip install --user "moviebox-api"
}

$appDir = Join-Path $InstallRoot "app"
$dataDir = Join-Path $InstallRoot "data"
New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null

$currentDir = (Get-Location).Path
if ((Test-Path (Join-Path $currentDir "server.ts")) -and (Test-Path (Join-Path $currentDir "package.json"))) {
  Write-Host "==> Using local OwnWatch directory ($currentDir)..."
  $appDir = $currentDir
} elseif (Test-Path (Join-Path $appDir ".git")) {
  Write-Host "==> Updating OwnWatch..."
  $env:GIT_TERMINAL_PROMPT = "0"
  git -C $appDir pull --ff-only
} else {
  Write-Host "==> Cloning OwnWatch from $RepoUrl..."
  $env:GIT_TERMINAL_PROMPT = "0"
  git clone --depth 1 $RepoUrl $appDir
  if ($LASTEXITCODE -ne 0) {
    throw "Could not clone $RepoUrl. Pass your public GitHub repo URL via -RepoUrl 'https://github.com/<USER>/<REPO>.git' or run .\install.ps1 from inside the project folder."
  }
}

Write-Host "==> Installing Node dependencies and building UI..."
Push-Location $appDir
try {
  npm install
  if ($LASTEXITCODE -ne 0) { npm install --legacy-peer-deps }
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
