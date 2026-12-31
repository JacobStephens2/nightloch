#!/usr/bin/env bash
# Starts and stops a debug build of nightlochd against a throwaway server on this Mac,
# and checks what it sends, then does it again to check that the Clock Ledger carries on.
# Uses its own key, socket and ledger, so an installed copy isn't touched.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
server_pid="" daemon_pid=""
cleanup() {
  [[ -n "$daemon_pid" ]] && kill -9 "$daemon_pid" 2>/dev/null
  [[ -n "$server_pid" ]] && kill "$server_pid" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

swift build --package-path "$ROOT/agent" --product nightlochd >/dev/null

cat > "$WORK/server.py" <<'PY'
import http.server, json, sys
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with open(sys.argv[2], "a") as f:
            f.write(body["kind"] + (":" + body["noticeType"] if "noticeType" in body else "") + "\n")
        if "clocks" in body:
            with open(sys.argv[3], "a") as f:
                f.write(json.dumps(body["clocks"]) + "\n")
        reply = b'{"ok":true,"relayList":{"status":"unchanged"}}'
        self.send_response(200)
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)
    def log_message(self, *args):
        pass
server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w") as f:
    f.write(str(server.server_port))
server.serve_forever()
PY
touch "$WORK/seen" "$WORK/clocks"
python3 -I "$WORK/server.py" "$WORK/port" "$WORK/seen" "$WORK/clocks" &
server_pid=$!
for _ in {1..50}; do [[ -s "$WORK/port" ]] && break; sleep 0.1; done

ledger="$WORK/db/clock-ledger.json"

# run_daemon: starts nightlochd, stops it once it has sent a Heartbeat, and checks what it sent.
run_daemon() {
  local status=0 seen
  : > "$WORK/seen"
  NIGHTLOCH_SERVER_URL="http://127.0.0.1:$(<"$WORK/port")" NIGHTLOCH_HMAC_SECRET=test \
    NIGHTLOCH_LEDGER_PATH="$ledger" NIGHTLOCH_SOCKET_PATH="$WORK/s" \
    "$ROOT/agent/.build/debug/nightlochd" 2>"$WORK/err" &
  daemon_pid=$!
  for _ in {1..60}; do grep -q heartbeat "$WORK/seen" && break; sleep 0.5; done
  kill -TERM "$daemon_pid"
  wait "$daemon_pid" || status=$?
  daemon_pid=""

  # Detections depend on what's running on this Mac, so they're ignored.
  seen="$(grep -v detection "$WORK/seen" | paste -sd' ' -)"
  if [[ "$status" != 0 || "$seen" != "wake heartbeat notice:shutdown" ]]; then
    echo "FAIL: exit $status, sent: $seen" >&2
    cat "$WORK/err" >&2
    exit 1
  fi
}

run_daemon
echo "ok: reports its power log, then a Heartbeat, then a shutdown notice"

SECONDS=0
sleep 3
run_daemon
python3 -I - "$WORK/clocks" "$ledger" "$SECONDS" "$(sysctl -n kern.bootsessionuuid)" "$(sysctl -n kern.boottime)" <<'PY'
import json, os, re, sys, time
clocks_file, ledger, waited, boot_id, boot_time = sys.argv[1:]
clocks = [json.loads(line) for line in open(clocks_file)]
problems = []
if len(clocks) != 4:
    problems.append("expected clocks on 2 wake reports and 2 Heartbeats")
else:
    first, last = clocks[0], clocks[3]
    counted = sum(last["totals"].values()) - sum(first["totals"].values())
    if len({c["ledgerId"] for c in clocks}) != 1:
        problems.append("the ledger didn't carry on")
    if any(c["bootId"] != boot_id for c in clocks):
        problems.append(f"expected bootId {boot_id}")
    if not 3 <= clocks[2]["totals"]["stopped"] - clocks[1]["totals"]["stopped"] <= int(waited) + 1:
        problems.append(f"expected 3 to {waited} seconds stopped")
    if abs(counted - (last["elapsedSeconds"] - first["elapsedSeconds"])) > 7:  # each total is rounded down
        problems.append("the totals don't add up to the time that passed")
if os.stat(ledger).st_mode & 0o777 != 0o600:
    problems.append("the ledger file isn't private")
if problems:
    sys.exit("FAIL: " + "; ".join(problems) + "\n" + open(clocks_file).read())
print("ok: a restarted daemon carries on its Clock Ledger and counts the time it was stopped")
# For the record only: a virtual Mac's clock may be set after it starts.
started = int(re.search(r"sec = (\d+)", boot_time).group(1))
print(f"note: the never-pausing clock and kern.boottime differ by {time.time() - last['elapsedSeconds'] - started:.0f} s")
PY
