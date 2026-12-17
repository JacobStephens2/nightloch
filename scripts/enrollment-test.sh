#!/usr/bin/env bash
# Test the installer's credential setup with a fake server and no sudo.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
source ./enrollment.sh

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
key="$work/nightloch/hmac.key"
server_url="https://nightloch.example"
expected_enrollment_url="$server_url/v1/enroll"
expected_key_check_url="$server_url/v1/check-key"
mac_id="0739c70d-c0aa-47b6-883c-1902699c0832"
signing_key="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
rejection='Enrollment Code unavailable. Check the code and make sure your Account has an active Partner.'
export EXPECTED_MAC_NAME='Workshop "Demo" Mac'

chown() { :; }
scutil() { printf '%s\n' "$EXPECTED_MAC_NAME"; }
date() { printf '1797516000\n'; }

fake_key_check() {
  local headers=() mac_header='' signature
  printf 'key check\n' >> "$work/requests"
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == --header ]]; then
      headers+=("$2")
      shift
    fi
    shift
  done
  if [[ "$(<"$key")" == *existing-operator-key* ]]; then
    signature=65b0e72670df0b5fe5c32b1553a5935d23604f7bae3a6e3b06d2ff124d9f8443
  else
    signature=4d27784e00660b3c6212a1613fe4056cebf3b54ef97bf76fd4d7a1952a022c4d
    mac_header="X-Nightloch-Mac-Id: $mac_id"
  fi
  [[ "$(cat)" == '{"kind":"key-check"}' ]] || return 1
  [[ "${headers[*]}" == *'X-Nightloch-Timestamp: 1797516000'* && "${headers[*]}" == *"X-Nightloch-Signature: $signature"* ]] || return 1
  if [[ -n "$mac_header" ]]; then
    [[ "${headers[*]}" == *"$mac_header"* ]] || return 1
  else
    [[ "${headers[*]}" != *'X-Nightloch-Mac-Id:'* ]] || return 1
  fi

  case "${fake_key_status:-accepted}" in
    accepted) printf '{"accepted":true}\n200' ;;
    refused) printf '{ "accepted": false }\n401' ;;
    other-401) printf '{"error":"Unknown Mac key"}\n401' ;;
    unavailable) return 28 ;;
  esac
}

curl() {
  if [[ "${!#}" == "$expected_key_check_url" ]]; then
    fake_key_check "$@"
    return
  fi
  local response_file code
  printf 'enrollment\n' >> "$work/requests"
  while [[ "$1" != --output ]]; do shift; done
  response_file="$2"
  [[ "${!#}" == "$expected_enrollment_url" ]] || return 1
  code="$(perl -MJSON::PP -0777 -ne '
    my $request = decode_json($_);
    die "Unexpected Mac name" unless $request->{macName} eq $ENV{EXPECTED_MAC_NAME};
    print $request->{code};
  ')" || return 1
  case "$code" in
    rejected)
      printf '{"error":"%s"}\n' "$rejection" > "$response_file"
      printf 400 ;;
    accepted)
      printf '{"macId":"%s","signingKey":"%s"}\n' "$mac_id" "$signing_key" > "$response_file"
      printf 201 ;;
    incomplete)
      printf '{"signingKey":"%s"}\n' "$signing_key" > "$response_file"
      printf 201 ;;
    interrupted)
      if [[ ! -e "$work/code-consumed" ]]; then
        touch "$work/code-consumed"
        return 28
      fi
      printf '{"error":"%s"}\n' "$rejection" > "$response_file"
      printf 400 ;;
    *) return 1 ;;
  esac
}

if output="$(printf 'rejected\n' | prepare_credentials "$key" "$server_url" 2>&1)"; then
  echo 'FAIL: a rejected Enrollment Code let setup continue' >&2
  exit 1
fi
[[ "$output" == *"$rejection"* && ! -e "$key" ]]
echo 'ok: a rejected Enrollment Code explains why setup stopped'

if output="$(printf 'incomplete\n' | prepare_credentials "$key" "$server_url" 2>&1)"; then
  echo 'FAIL: an incomplete reply let setup continue' >&2
  exit 1
fi
[[ "$output" == *'invalid credentials'* && ! -e "$key" ]]
echo 'ok: an incomplete reply leaves no installed key'

if output="$(printf 'interrupted\n' | prepare_credentials "$key" "$server_url" 2>&1)"; then
  echo 'FAIL: an interrupted exchange let setup continue' >&2
  exit 1
fi
[[ -e "$work/code-consumed" && ! -e "$key" && "$output" == *'Check the Dashboard'* ]]
if output="$(printf 'interrupted\n' | prepare_credentials "$key" "$server_url" 2>&1)"; then
  echo 'FAIL: a consumed Enrollment Code let setup continue' >&2
  exit 1
fi
[[ "$output" == *"$rejection"* && ! -e "$key" ]]
echo 'ok: an interrupted exchange points to the Dashboard before a retry'

printf 'accepted\n' | prepare_credentials "$key" "$server_url" > /dev/null
expected="$(printf '{"macId":"%s","signingKey":"%s"}' "$mac_id" "$signing_key")"
[[ "$(<"$key")" == "$expected" ]]
perl -e 'exit (((stat($ARGV[0]))[2] & 0777) != 0600)' "$key"
echo 'ok: enrollment stores both credentials with mode 0600'

requests="$(<"$work/requests")"
prepare_credentials "$key" "$server_url/prefix/?source=setup#mac" < /dev/null > /dev/null
[[ "$(<"$key")" == "$expected" && "$(<"$work/requests")" == "$requests"$'\nkey check' ]] || {
  echo 'FAIL: reinstall did not check the enrolled signing key before reusing it' >&2
  exit 1
}
echo 'ok: reinstall checks the enrolled signing key at the server origin and reuses it without a code'

requests="$(<"$work/requests")"
printf ' \texisting-operator-key\n' > "$key"
cp "$key" "$work/operator-key"
prepare_credentials "$key" "$server_url" < /dev/null > /dev/null
cmp "$key" "$work/operator-key"
[[ "$(<"$work/requests")" == "$requests"$'\nkey check' ]]
echo 'ok: reinstall checks and reuses the legacy signing key without a code'

for fake_key_status in unavailable other-401; do
  requests="$(<"$work/requests")"
  if output="$(printf 'accepted\n' | prepare_credentials "$key" "$server_url" 2>&1)"; then
    echo "FAIL: reinstall continued after an inconclusive key check ($fake_key_status)" >&2
    exit 1
  fi
  cmp "$key" "$work/operator-key"
  [[ "$output" == *'Could not check'* && "$(<"$work/requests")" == "$requests"$'\nkey check' ]]
  if compgen -G "$key.revoked.*" > /dev/null; then
    echo 'FAIL: an inconclusive check archived the key' >&2
    exit 1
  fi
done
echo 'ok: a network failure or an unrelated 401 preserves the signing key and explains why setup stopped'

fake_key_status=refused
requests="$(<"$work/requests")"
output="$(printf 'accepted\n' | prepare_credentials "$key" "$server_url" 2>&1)"
[[ "$(<"$key")" == "$expected" && "$output" == *'Enrollment Code'* ]]
[[ "$(<"$work/requests")" == "$requests"$'\nkey check\nenrollment' ]]
archives=("$key".revoked.*)
[[ "${#archives[@]}" == 1 ]]
cmp "${archives[0]}" "$work/operator-key"
perl -e 'exit (((stat($ARGV[0]))[2] & 0777) != 0600)' "${archives[0]}"
unset fake_key_status
echo 'ok: a refused key is set aside before enrollment with a new code'

requests="$(<"$work/requests")"
malformed_credentials='{"macId":"legacy","signingKey":1234}'
printf '%s' "$malformed_credentials" > "$key"
if output="$(printf 'accepted\n' | prepare_credentials "$key" "$server_url" 2>&1)"; then
  echo 'FAIL: setup accepted a JSON number as a signing key' >&2
  exit 1
fi
[[ "$(<"$key")" == "$malformed_credentials" && "$(<"$work/requests")" == "$requests" ]]
[[ "$output" == *'existing key was kept'* && "$output" == *'local signing key file is unreadable or invalid'* ]]
echo 'ok: setup keeps malformed credentials and explains the local error without making a request'

for partial_key in '' $' \t\n' $'\302\240'; do
  printf '%s' "$partial_key" > "$key"
  printf 'accepted\n' | LC_ALL=C prepare_credentials "$key" "$server_url" > /dev/null
  if [[ "$(<"$key")" != "$expected" ]]; then
    echo 'FAIL: installer reported success but did not replace the empty signing key' >&2
    exit 1
  fi
done
echo 'ok: an empty or whitespace-only key file needs enrollment'

rm -f "$key"
mkdir "$key"
requests="$(<"$work/requests")"
if output="$(printf 'accepted\n' | prepare_credentials "$key" "$server_url" 2>&1)"; then
  echo 'FAIL: a directory at the key path let setup continue' >&2
  exit 1
fi
[[ "$output" == *'must be a regular file'* && "$(<"$work/requests")" == "$requests" ]]
echo 'ok: an occupied key path stops setup before the exchange'

key="$work/prefixed/hmac.key"
if ! printf 'accepted\n' | prepare_credentials "$key" "$server_url/prefix/?source=setup#mac" > /dev/null; then
  echo 'FAIL: enrollment did not reach /v1/enroll at the server origin' >&2
  exit 1
fi
[[ "$(<"$key")" == "$expected" ]]
echo 'ok: enrollment resolves /v1/enroll from the server origin'

# These URLs still name app.nightloch.com in the text, but curl would deliver
# the Enrollment Code to attacker.example (userinfo, a backslash before "@",
# percent-encoding) or to every host in a brace glob.
requests="$(<"$work/requests")"
for hostile_url in \
  'https://app.nightloch.com@attacker.example/v1/enroll' \
  'https://{app.nightloch.com,attacker.example}' \
  'https://app.nightloch.com\@attacker.example/v1/enroll' \
  'https://app.nightloch.com%2f@attacker.example/v1/enroll'
do
  rm -rf "$work/hostile"
  if output="$(printf 'accepted\n' | prepare_credentials "$work/hostile/hmac.key" "$hostile_url" 2>&1)"; then
    echo "FAIL: a retargeted server URL enrolled this Mac: $hostile_url" >&2
    exit 1
  fi
  [[ "$output" == *'HTTPS URL'* && ! -e "$work/hostile/hmac.key" ]] || {
    echo "FAIL: retargeted server URL was not refused: $hostile_url" >&2
    printf '%s\n' "$output" >&2
    exit 1
  }
done
[[ "$(<"$work/requests")" == "$requests" ]]
echo 'ok: a server URL curl would retarget does not receive the Enrollment Code'
