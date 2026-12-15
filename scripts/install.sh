#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "${REPO_ROOT}/scripts/launchd.sh"
BIN_DIR="/usr/local/libexec"
SECRET_DIR="/etc/nightloch"
SECRET_FILE="${SECRET_DIR}/hmac.key"
DAEMON_PLIST="/Library/LaunchDaemons/com.nightloch.daemon.plist"

TARGET_USER="${SUDO_USER:-$USER}"
TARGET_UID="$(id -u "$TARGET_USER")"
TARGET_HOME="$(dscl . -read "/Users/${TARGET_USER}" NFSHomeDirectory | awk '{print $2}')"
AGENT_PLIST="${TARGET_HOME}/Library/LaunchAgents/com.nightloch.agent.plist"

SERVER_URL="${NIGHTLOCH_SERVER_URL:-https://app.nightloch.com}"
WATCHDOG_URL="${NIGHTLOCH_WATCHDOG_URL:-}"

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0" >&2
  exit 1
fi

echo "==> Building release binaries (nightlochd, nightloch-agent)..."
sudo -u "$TARGET_USER" swift build --package-path "${REPO_ROOT}/agent" -c release

BUILD_DIR="${REPO_ROOT}/agent/.build/release"
mkdir -p "$BIN_DIR" "$SECRET_DIR"

install -m 0755 -o root -g wheel "${BUILD_DIR}/nightlochd" "${BIN_DIR}/nightlochd"
install -m 0755 -o root -g wheel "${BUILD_DIR}/nightloch-agent" "${BIN_DIR}/nightloch-agent"

echo "==> Ad-hoc signing with stable designated requirements..."
# An ad-hoc signature's default designated requirement is the binary's cdhash,
# so every rebuild looks like a new app to TCC and silently drops the Screen
# Recording grant. An explicit identifier-only requirement survives rebuilds.
# Only root can replace these root-owned binaries, and root can forge an agent
# anyway (ADR 0002), so this costs nothing in tamper evidence.
codesign --force --sign - --identifier com.nightloch.daemon \
  -r='designated => identifier "com.nightloch.daemon"' "${BIN_DIR}/nightlochd"
codesign --force --sign - --identifier com.nightloch.agent \
  -r='designated => identifier "com.nightloch.agent"' "${BIN_DIR}/nightloch-agent"

if [[ ! -f "$SECRET_FILE" ]]; then
  echo "==> Generating per-Mac HMAC key at ${SECRET_FILE}..."
  umask 077
  openssl rand -hex 32 > "$SECRET_FILE"
  chown root:wheel "$SECRET_FILE"
  chmod 0600 "$SECRET_FILE"
  echo "    IMPORTANT: Sync this key to the Worker secret HMAC_SECRET via:"
  echo "    sudo cat ${SECRET_FILE} | tr -d '\\r\\n' | ./scripts/wrangler secret put HMAC_SECRET --config server/wrangler.toml"
else
  chown root:wheel "$SECRET_FILE"
  chmod 0600 "$SECRET_FILE"
  echo "==> Reusing existing HMAC key at ${SECRET_FILE}"
fi

echo "==> Installing LaunchDaemon (${DAEMON_PLIST})..."
cat > "$DAEMON_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.nightloch.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_DIR}/nightlochd</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NIGHTLOCH_SERVER_URL</key>
    <string>${SERVER_URL}</string>
    <key>NIGHTLOCH_SECRET_PATH</key>
    <string>${SECRET_FILE}</string>
    <key>NIGHTLOCH_WATCHDOG_URL</key>
    <string>${WATCHDOG_URL}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/var/log/nightlochd.log</string>
  <key>StandardErrorPath</key>
  <string>/var/log/nightlochd.err.log</string>
</dict>
</plist>
PLIST
chown root:wheel "$DAEMON_PLIST"
chmod 0644 "$DAEMON_PLIST"

echo "==> Installing LaunchAgent (${AGENT_PLIST})..."
mkdir -p "${TARGET_HOME}/Library/LaunchAgents"
cat > "$AGENT_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.nightloch.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_DIR}/nightloch-agent</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${TARGET_HOME}/Library/Logs/nightloch-agent.log</string>
  <key>StandardErrorPath</key>
  <string>${TARGET_HOME}/Library/Logs/nightloch-agent.err.log</string>
</dict>
</plist>
PLIST
chown "${TARGET_USER}:staff" "$AGENT_PLIST"
chmod 0644 "$AGENT_PLIST"

echo "==> Loading launchd jobs..."
# Try both jobs even if the first fails: each reports on its own.
failed=0
reload_job system com.nightloch.daemon "$DAEMON_PLIST" || failed=1
reload_job "gui/${TARGET_UID}" com.nightloch.agent "$AGENT_PLIST" || failed=1
if ((failed)); then
  echo "" >&2
  echo "Nightloch is installed but NOT fully running. See the errors above." >&2
  exit 1
fi

echo ""
echo "Nightloch installed and running."
echo "Next step for Screen Recording permission:"
echo "  1. Open System Settings -> Privacy & Security -> Screen & System Audio Recording."
echo "  2. Click '+' and add ${BIN_DIR}/nightloch-agent (use Cmd+Shift+G to enter the path)."
echo "  3. Enable the toggle for nightloch-agent."
echo ""
echo "Next step for checking EverAccountable's Screen Recording permission:"
echo "  1. Open System Settings -> Privacy & Security -> Full Disk Access."
echo "  2. Click '+' and add ${BIN_DIR}/nightlochd (use Cmd+Shift+G to enter the path)."
echo "  3. Enable the toggle for nightlochd. Without it the Dashboard shows the check as 'not checked'."
echo "     nightlochd only reads macOS's permission database, and never changes it."
