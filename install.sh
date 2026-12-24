#!/usr/bin/env sh
set -eu

REPO_URL="${OWNWATCH_REPO_URL:-https://github.com/alyoxx/ownwatch.git}"
INSTALL_ROOT="${OWNWATCH_HOME:-$HOME/.ownwatch}"
APP_DIR="${INSTALL_ROOT}/app"
DATA_DIR="${OWNWATCH_DATA_DIR:-$INSTALL_ROOT/data}"
PORT="${OWNWATCH_PORT:-3000}"

echo "==> Installing OwnWatch (Node.js + FFmpeg + MovieBox-API + Background Service)"

install_pkg() {
  pkg="$1"
  if command -v brew >/dev/null 2>&1; then
    brew install "$pkg" || true
  elif command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -y && sudo apt-get install -y "$pkg" || true
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y "$pkg" || true
  elif command -v pacman >/dev/null 2>&1; then
    sudo pacman -S --noconfirm "$pkg" || true
  else
    echo "    Please install $pkg manually if not present."
  fi
}

# 1. Core system tools
command -v git >/dev/null 2>&1 || install_pkg git
command -v curl >/dev/null 2>&1 || install_pkg curl

# 2. Node.js 22+
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 22 ]; then
  echo "==> Installing Node.js 22..."
  if command -v brew >/dev/null 2>&1; then
    brew install node@22 && brew link --overwrite --force node@22 || true
  elif command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs
  else
    install_pkg nodejs
  fi
fi

# 3. FFmpeg & FFprobe (transcoding, probing, thumbnails)
if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "==> Installing FFmpeg..."
  install_pkg ffmpeg
fi

# 4. Python 3 + uv + moviebox-api (zero-config sidecar tool)
if ! command -v python3 >/dev/null 2>&1; then
  echo "==> Installing Python 3..."
  install_pkg python3
fi
if ! command -v uv >/dev/null 2>&1; then
  echo "==> Installing uv..."
  curl -LsSf https://astral.sh/uv/install.sh | sh || true
  export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
fi
if command -v uv >/dev/null 2>&1; then
  echo "==> Installing moviebox-api..."
  if ! uv tool install --python 3.14 'moviebox-api[cli]' 2>/dev/null; then
    echo "    Python 3.14 unavailable; installing moviebox-api (compatible with Python 3.13)..."
    uv tool install moviebox-api || uv tool upgrade moviebox-api || true
  fi
elif command -v pip3 >/dev/null 2>&1; then
  echo "==> Installing moviebox-api via pip3..."
  pip3 install --user moviebox-api || true
fi

# 5. Fetch & build OwnWatch (supports running inside local folder OR cloning a public GitHub repo)
if [ "${1:-}" != "" ]; then
  REPO_URL="$1"
fi

mkdir -p "$INSTALL_ROOT" "$DATA_DIR"
SCRIPT_DIR="$(pwd)"
if [ -f "${SCRIPT_DIR}/server.ts" ] && [ -f "${SCRIPT_DIR}/package.json" ]; then
  echo "==> Using local OwnWatch directory (${SCRIPT_DIR})..."
  APP_DIR="$SCRIPT_DIR"
elif [ -d "$APP_DIR/.git" ]; then
  echo "==> Updating OwnWatch..."
  GIT_TERMINAL_PROMPT=0 git -C "$APP_DIR" pull --ff-only
else
  echo "==> Cloning OwnWatch from ${REPO_URL}..."
  if ! GIT_TERMINAL_PROMPT=0 git clone --depth 1 "$REPO_URL" "$APP_DIR"; then
    echo ""
    echo "Error: Could not clone ${REPO_URL} (repository is private, missing, or placeholder)." >&2
    echo "Fix one of these:" >&2
    echo "  1) Push this project to a PUBLIC GitHub repo, then run:" >&2
    echo "     curl -fsSL https://raw.githubusercontent.com/<USER>/<REPO>/main/install.sh | OWNWATCH_REPO_URL=https://github.com/<USER>/<REPO>.git sh" >&2
    echo "  2) Or run locally inside the downloaded project folder:" >&2
    echo "     sh install.sh" >&2
    exit 1
  fi
fi

echo "==> Installing Node dependencies and building UI..."
(
  cd "$APP_DIR"
  npm install || npm install --legacy-peer-deps
  npm run build
)

# 6. Configure Background Service (systemd when D-Bus active, launchd on macOS, nohup daemon for Colab/Docker/headless)
NODE_BIN="$(command -v node)"
OS_NAME="$(uname -s)"
STARTED_WITH_SYSTEMD=0

if [ "$OS_NAME" = "Linux" ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/ownwatch.service" <<EOF
[Unit]
Description=OwnWatch Media Server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
Environment=OWNWATCH_DATA_DIR=${DATA_DIR}
Environment=OWNWATCH_PORT=${PORT}
Environment=PATH=${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=${NODE_BIN} ${APP_DIR}/server.ts
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
  if systemctl --user daemon-reload && systemctl --user enable --now ownwatch.service; then
    STARTED_WITH_SYSTEMD=1
    echo "==> Running in background via systemd user service (ownwatch.service)."
  fi
fi

if [ "$STARTED_WITH_SYSTEMD" -eq 0 ] && [ "$OS_NAME" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/io.ownwatch.server.plist"
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>io.ownwatch.server</string>
  <key>WorkingDirectory</key><string>${APP_DIR}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${APP_DIR}/server.ts</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NODE_ENV</key><string>production</string>
    <key>OWNWATCH_DATA_DIR</key><string>${DATA_DIR}</string>
    <key>OWNWATCH_PORT</key><string>${PORT}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${DATA_DIR}/ownwatch.log</string>
  <key>StandardErrorPath</key><string>${DATA_DIR}/ownwatch.err.log</string>
</dict>
</plist>
EOF
  launchctl unload "$PLIST" >/dev/null 2>&1 || true
  launchctl load -w "$PLIST"
  echo "==> Running in background via launchd (io.ownwatch.server)."
elif [ "$STARTED_WITH_SYSTEMD" -eq 0 ]; then
  # Stop previous background instance if present
  if [ -f "${DATA_DIR}/ownwatch.pid" ]; then
    OLD_PID="$(cat "${DATA_DIR}/ownwatch.pid" 2>/dev/null || true)"
    if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
      kill "$OLD_PID" 2>/dev/null || true
      sleep 1
    fi
  fi
  (
    cd "$APP_DIR"
    nohup env NODE_ENV=production OWNWATCH_DATA_DIR="$DATA_DIR" OWNWATCH_PORT="$PORT" "$NODE_BIN" "$APP_DIR/server.ts" > "$DATA_DIR/ownwatch.log" 2>&1 < /dev/null &
    echo $! > "${DATA_DIR}/ownwatch.pid"
  )
  echo "==> No systemd bus detected (container/Colab); started in background (PID: $(cat "${DATA_DIR}/ownwatch.pid"), log: ${DATA_DIR}/ownwatch.log)."
fi

# Verify HTTP health briefly
sleep 2
if curl -fsS "http://127.0.0.1:${PORT}/api/status" >/dev/null 2>&1; then
  echo ""
  echo "OwnWatch is LIVE at: http://localhost:${PORT}"
else
  echo ""
  echo "OwnWatch started on port ${PORT} (still initializing or check log: ${DATA_DIR}/ownwatch.log)."
fi

if [ -n "${COLAB_RELEASE_TAG:-}" ] || [ -d /content ]; then
  echo ""
  echo "Google Colab tip — open OwnWatch in your browser by running in a Python cell:"
  echo "  from google.colab.output import eval_js"
  echo "  print(eval_js('google.colab.kernel.proxyPort(${PORT})'))"
fi
