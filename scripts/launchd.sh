# Sourced by install.sh and the installer package's postinstall. Tested by launchd-test.sh.

LAUNCHD_WAIT_SECONDS="${LAUNCHD_WAIT_SECONDS:-15}"

# reload_job <domain> <label> <plist>
# Replaces a launchd job and waits until the new copy is running. `launchctl bootout`
# returns before the old job is gone, and `bootstrap` fails with error 5 until it is.
reload_job() {
  local domain="$1" label="$2" plist="$3" error="" i

  launchctl bootout "${domain}/${label}" 2>/dev/null || true
  for ((i = 0; i < LAUNCHD_WAIT_SECONDS; i++)); do
    launchctl print "${domain}/${label}" >/dev/null 2>&1 || break
    sleep 1
  done

  for ((i = 0; i < LAUNCHD_WAIT_SECONDS; i++)); do
    if error="$(launchctl bootstrap "$domain" "$plist" 2>&1)"; then
      error=""
      break
    fi
    sleep 1
  done

  if [[ -z "$error" ]]; then
    for ((i = 0; i < LAUNCHD_WAIT_SECONDS; i++)); do
      if [[ "$(launchctl print "${domain}/${label}" 2>/dev/null)" == *"state = running"* ]]; then
        echo "    ${label} is running."
        return 0
      fi
      sleep 1
    done
    error="it loaded but didn't start"
  fi

  echo "ERROR: ${label} is not running: ${error}" >&2
  echo "       To load it: launchctl bootstrap ${domain} ${plist}" >&2
  return 1
}
