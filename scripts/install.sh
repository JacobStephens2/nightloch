#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "${REPO_ROOT}/scripts/launchd.sh"
source "${REPO_ROOT}/scripts/enrollment.sh"
source "${REPO_ROOT}/scripts/services.sh"
BIN_DIR="/usr/local/libexec"
SECRET_DIR="/etc/nightloch"
SECRET_FILE="${SECRET_DIR}/hmac.key"

TARGET_USER="${SUDO_USER:-$USER}"

SERVER_URL="${NIGHTLOCH_SERVER_URL:-https://app.nightloch.com}"
WATCHDOG_URL="${NIGHTLOCH_WATCHDOG_URL:-$(watchdog_url_in_place)}"

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0" >&2
  exit 1
fi

echo "==> Building release binaries (nightlochd, nightloch-agent)..."
sudo -u "$TARGET_USER" swift build --package-path "${REPO_ROOT}/agent" -c release

prepare_credentials "$SECRET_FILE" "$SERVER_URL"

BUILD_DIR="${REPO_ROOT}/agent/.build/release"
mkdir -p "$BIN_DIR"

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

install_services "$BIN_DIR" "$SECRET_FILE" "$SERVER_URL" "$WATCHDOG_URL" "$TARGET_USER"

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
