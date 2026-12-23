# OwnWatch

Modern, local-first, self-hosted media server running on **Node.js 22**, **SQLite (WAL + FTS5)**, **FFmpeg**, and automatic zero-config **MovieBox-API** discovery—with a one-command installer that sets up every dependency and runs in the background automatically.

## One-Command Install

### Linux / macOS
```sh
curl -fsSL https://raw.githubusercontent.com/ownwatch/ownwatch/main/install.sh | sh
```
Automatically installs **Git**, **Node.js 22**, **FFmpeg**, **Python 3**, **uv**, and **`moviebox-api[cli]`**, builds the UI, and starts OwnWatch in the background using **systemd** (Linux) or **launchd** (macOS).

### Windows (PowerShell)
```powershell
irm https://raw.githubusercontent.com/ownwatch/ownwatch/main/install.ps1 | iex
```
Automatically installs **Git**, **Node.js LTS**, **FFmpeg**, **Python 3.12**, **uv**, and **`moviebox-api[cli]`** via **winget**, builds the UI, and registers a hidden background **Scheduled Task (`OwnWatch`)**.

### Docker Compose
```sh
docker compose up -d --build
```
Starts OwnWatch with **Node.js 22 + FFmpeg** on `http://localhost:3000`.

## Key Features
- **Direct Play + FFmpeg Transcode:** Native HTTP `Range` streaming by default, with an in-player toggle to live **FFmpeg fragmented MP4 transcoding** (`480p` / `720p` / `1080p`) plus automatic `ffprobe` codec & resolution detection on upload.
- **Zero-Config MovieBox-API:** Enabled automatically with no manual Admin setup. Auto-discovers local sidecar endpoints (`127.0.0.1:8000` / `8088` / `5000`) and falls back gracefully to TVmaze and SQLite caching when offline.
- **In-Memory Subtitles:** Streams sibling `.srt` files converted on the fly to WebVTT with zero temp files written.
- **SQLite WAL + FTS5:** Instant `Ctrl/Cmd + K` search, watch-progress sync, RBAC (`Admin` / `Member` / `Guest`), per-library permissions, session revocation, and audit logs.
- **Atomic Download Manager:** Persistent queue with `.part` staging, cross-drive atomic moves (Windows-safe), and live WebSocket updates.
- **GitHub Pages Site:** Enable GitHub Pages via **GitHub Actions** to publish the modern landing site from `docs/index.html` automatically.

## Keyboard Shortcuts
- `Ctrl/Cmd + K` — Instant FTS5 search
- `Space` / `K` — Play / Pause
- `←` / `J` — Rewind 10s
- `→` / `L` — Forward 10s
- `M` — Mute / Unmute
- `C` — Toggle subtitles
- `F` — Fullscreen
- `Esc` — Exit player or close overlay

## Background Service Management
- **Linux:** `systemctl --user status ownwatch` / `systemctl --user restart ownwatch`
- **macOS:** `launchctl list | grep ownwatch`
- **Windows:** `Start-ScheduledTask -TaskName OwnWatch` / `Stop-ScheduledTask -TaskName OwnWatch`
