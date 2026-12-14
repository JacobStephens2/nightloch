#!/usr/bin/env bash
# Tests reload_job against a fake launchctl. Needs no sudo and touches no real job.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
LAUNCHD_WAIT_SECONDS=4
source ./launchd.sh
sleep() { :; }
log="$(mktemp)"

# The fake: the old job lingers for $lingers prints, bootstrap fails $failures times,
# and the new job reports $state.
launchctl() {
  local calls
  echo "$1" >> "$log"
  calls="$(grep -c "^$1\$" "$log")"
  case "$1" in
    print)
      if grep -q '^loaded$' "$log"; then echo "state = $state"; else ((calls <= lingers)); fi ;;
    bootstrap)
      if ((calls <= failures)); then echo "Bootstrap failed: 5: Input/output error" >&2; return 5; fi
      echo loaded >> "$log" ;;
  esac
}

check() { # <name> <expected status> <expected output> <lingers> <failures> <state>
  local name="$1" want="$2" text="$3" got=0 output prints
  lingers="$4" failures="$5" state="$6"
  : > "$log"
  output="$(reload_job gui/501 com.example.job /tmp/example.plist 2>&1)" || got=$?
  # bootstrap must not run while the old job is still there.
  prints="$(sed '/^bootstrap$/,$d' "$log" | grep -c '^print$' || true)"
  if ((prints <= lingers)); then got="bootstrapped too early"; fi
  if [[ "$got" != "$want" || "$output" != *"$text"* ]]; then
    echo "FAIL: $name (status $got): $output" >&2
    exit 1
  fi
  echo "ok: $name"
}

check "fresh install" 0 "is running" 0 0 running
check "waits for the old job to go" 0 "is running" 2 0 running
check "retries a failed bootstrap" 0 "is running" 0 2 running
check "reports a bootstrap that never works" 1 "Input/output error" 0 99 running
check "reports a job that never starts" 1 "didn't start" 0 0 waiting
