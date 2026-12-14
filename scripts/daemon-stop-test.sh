#!/usr/bin/env bash
# Starts and stops a debug build of nightlochd against a throwaway server on this Mac,
# and checks what it sends. Uses its own key and socket, so an installed copy isn't touched.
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
touch "$WORK/seen"
python3 -I "$WORK/server.py" "$WORK/port" "$WORK/seen" &
server_pid=$!
for _ in {1..50}; do [[ -s "$WORK/port" ]] && break; sleep 0.1; done

NIGHTLOCH_SERVER_URL="http://127.0.0.1:$(<"$WORK/port")" NIGHTLOCH_HMAC_SECRET=test \
  NIGHTLOCH_SOCKET_PATH="$WORK/s" "$ROOT/agent/.build/debug/nightlochd" 2>"$WORK/err" &
daemon_pid=$!
for _ in {1..60}; do grep -q heartbeat "$WORK/seen" && break; sleep 0.5; done
kill -TERM "$daemon_pid"
status=0
wait "$daemon_pid" || status=$?
daemon_pid=""

# Detections depend on what's running on this Mac, so they're ignored.
seen="$(grep -v detection "$WORK/seen" | paste -sd' ' -)"
if [[ "$status" == 0 && "$seen" == "wake heartbeat notice:shutdown" ]]; then
  echo "ok: reports its power log, then a Heartbeat, then a shutdown notice"
else
  echo "FAIL: exit $status, sent: $seen" >&2
  cat "$WORK/err" >&2
  exit 1
fi
