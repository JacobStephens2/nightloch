# shellcheck shell=bash
# Sourced by install.sh and the installer package's postinstall (scripts/pkg/postinstall).
# Needs reload_job from launchd.sh.

DAEMON_PLIST="/Library/LaunchDaemons/com.nightloch.daemon.plist"

# watchdog_url_in_place: the Watchdog URL the installed LaunchDaemon already uses, if any,
# so reinstalling never silently switches a Partner's Watchdog off.
watchdog_url_in_place() {
  [[ -f "$DAEMON_PLIST" ]] || return 0
  /usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:NIGHTLOCH_WATCHDOG_URL" "$DAEMON_PLIST" 2>/dev/null || true
}

# install_services <bin_dir> <secret_file> <server_url> <watchdog_url> <target_user>
# Writes the LaunchDaemon and the target user's LaunchAgent, then (re)starts both.
install_services() {
  local bin_dir="$1" secret_file="$2" server_url="$3" watchdog_url="$4" target_user="$5"
  local target_uid target_home daemon_plist="$DAEMON_PLIST" agent_plist failed
  target_uid="$(id -u "$target_user")" || return 1
  target_home="$(dscl . -read "/Users/${target_user}" NFSHomeDirectory | awk '{print $2}')" || return 1
  agent_plist="${target_home}/Library/LaunchAgents/com.nightloch.agent.plist"

  echo "==> Installing LaunchDaemon (${daemon_plist})..."
  cat > "$daemon_plist" <<PLIST || return 1
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.nightloch.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${bin_dir}/nightlochd</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NIGHTLOCH_SERVER_URL</key>
    <string>${server_url}</string>
    <key>NIGHTLOCH_SECRET_PATH</key>
    <string>${secret_file}</string>
    <key>NIGHTLOCH_WATCHDOG_URL</key>
    <string>${watchdog_url}</string>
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
  chown root:wheel "$daemon_plist" && chmod 0644 "$daemon_plist" || return 1

  echo "==> Installing LaunchAgent (${agent_plist})..."
  mkdir -p "${target_home}/Library/LaunchAgents" || return 1
  cat > "$agent_plist" <<PLIST || return 1
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.nightloch.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${bin_dir}/nightloch-agent</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${target_home}/Library/Logs/nightloch-agent.log</string>
  <key>StandardErrorPath</key>
  <string>${target_home}/Library/Logs/nightloch-agent.err.log</string>
</dict>
</plist>
PLIST
  chown "${target_user}:staff" "$agent_plist" && chmod 0644 "$agent_plist" || return 1

  echo "==> Loading launchd jobs..."
  # Try both jobs even if the first fails: each reports on its own.
  failed=0
  reload_job system com.nightloch.daemon "$daemon_plist" || failed=1
  reload_job "gui/${target_uid}" com.nightloch.agent "$agent_plist" || failed=1
  if ((failed)); then
    echo "" >&2
    echo "Nightloch is installed but NOT fully running. See the errors above." >&2
    return 1
  fi
}
