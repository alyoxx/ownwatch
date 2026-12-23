#!/usr/bin/env sh
set -eu

REPO_URL="${OWNWATCH_REPO_URL:-https://github.com/ownwatch/ownwatch.git}"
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
  echo "==> Installing moviebox-api[cli]..."
  uv tool install 'moviebox-api[cli]' || uv tool upgrade 'moviebox-api[cli]' || true
elif command -v pip3 >/dev/null 2>&1; then
  echo "==> Installing moviebox-api[cli] via pip3..."
  pip3 install --user 'moviebox-api[cli]' || true
fi

# 5. Fetch & build OwnWatch
mkdir -p "$INSTALL_ROOT" "$DATA_DIR"
if [ -d "$APP_DIR/.git" ]; then
  echo "==> Updating OwnWatch..."
  git -C "$APP_DIR" pull --ff-only
else
  echo "==> Cloning OwnWatch..."
  git clone --depth 1 "$REPO_URL" "$APP_DIR"
fi

echo "==> Installing Node dependencies and building UI..."
(
  cd "$APP_DIR"
  npm install
  npm run build
)

# 6. Configure Background Service (systemd on Linux, launchd on macOS, nohup fallback)
NODE_BIN="$(command -v node)"
OS_NAME="$(uname -s)"

if [ "$OS_NAME" = "Linux" ] && command -v systemctl >/dev/null 2>&1; then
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
  systemctl --user daemon-reload
  systemctl --user enable --now ownwatch.service
  echo "==> Running in background via systemd user service (ownwatch.service)."
elif [ "$OS_NAME" = "Darwin" ]; then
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
else
  nohup env NODE_ENV=production OWNWATCH_DATA_DIR="$DATA_DIR" OWNWATCH_PORT="$PORT" "$NODE_BIN" "$APP_DIR/server.ts" > "$DATA_DIR/ownwatch.log" 2>&1 &
  echo "==> Started in background (log: ${DATA_DIR}/ownwatch.log)."
fi

echo ""
echo "OwnWatch is ready at: http://localhost:${PORT}"
