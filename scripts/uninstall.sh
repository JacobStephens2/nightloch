#!/usr/bin/env bash
set -euo pipefail

BIN_DIR="/usr/local/libexec"
SECRET_DIR="/etc/nightloch"
SECRET_FILE="${SECRET_DIR}/hmac.key"
LEDGER_DIR="/var/db/nightloch"
DAEMON_PLIST="/Library/LaunchDaemons/com.nightloch.daemon.plist"

TARGET_USER="${SUDO_USER:-$USER}"
TARGET_UID="$(id -u "$TARGET_USER")"
TARGET_HOME="$(dscl . -read "/Users/${TARGET_USER}" NFSHomeDirectory | awk '{print $2}')"
AGENT_PLIST="${TARGET_HOME}/Library/LaunchAgents/com.nightloch.agent.plist"

SERVER_URL="${NIGHTLOCH_SERVER_URL:-https://app.nightloch.com}"

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0" >&2
  exit 1
fi

echo "==> Notifying server before uninstalling..."
if [[ -x "${BIN_DIR}/nightlochd" ]] && NIGHTLOCH_SERVER_URL="$SERVER_URL" NIGHTLOCH_SECRET_PATH="$SECRET_FILE" "${BIN_DIR}/nightlochd" --send-uninstalling; then
  echo "    Server acknowledged uninstall."
else
  echo "WARNING: Could not notify ${SERVER_URL} about uninstall." >&2
  read -r -p "Continue removing Nightloch locally anyway? [y/N] " reply
  if [[ ! "$reply" =~ ^[Yy]$ ]]; then
    echo "Aborted; nothing removed."
    exit 1
  fi
fi

echo "==> Unloading launchd jobs..."
launchctl bootout "gui/${TARGET_UID}/com.nightloch.agent" 2>/dev/null || true
launchctl bootout system/com.nightloch.daemon 2>/dev/null || true

echo "==> Removing plists, binaries, key, and Clock Ledger..."
rm -f "$AGENT_PLIST" "$DAEMON_PLIST"
rm -f "${BIN_DIR}/nightloch-agent" "${BIN_DIR}/nightlochd"
rm -rf "$SECRET_DIR" "$LEDGER_DIR"

echo "Nightloch uninstalled."
