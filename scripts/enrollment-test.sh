#!/usr/bin/env bash
# Test the installer's credential setup with a fake enrollment endpoint and no sudo.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
source ./enrollment.sh

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
key="$work/nightloch/hmac.key"
server_url="https://nightloch.example"
mac_id="0739c70d-c0aa-47b6-883c-1902699c0832"
signing_key="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
rejection='Enrollment Code unavailable. Check the code and make sure your Account has an active Partner.'
export EXPECTED_MAC_NAME='Workshop "Demo" Mac'

chown() { :; }
scutil() { printf '%s\n' "$EXPECTED_MAC_NAME"; }
curl() {
  local response_file code
  printf 'enrollment\n' >> "$work/requests"
  while [[ "$1" != --output ]]; do shift; done
  response_file="$2"
  [[ "${!#}" == "$server_url/v1/enroll" ]] || return 1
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
[[ "$(LC_ALL=C ls -ld "$key")" == '-rw------- '* ]]
echo 'ok: enrollment stores both credentials with mode 0600'

requests="$(<"$work/requests")"
prepare_credentials "$key" "$server_url" < /dev/null > /dev/null
[[ "$(<"$key")" == "$expected" && "$(<"$work/requests")" == "$requests" ]]
echo 'ok: reinstall keeps the enrolled identity without a code'

printf '%s\n' 'existing-operator-key' > "$key"
prepare_credentials "$key" "$server_url" < /dev/null > /dev/null
[[ "$(<"$key")" == 'existing-operator-key' && "$(<"$work/requests")" == "$requests" ]]
echo 'ok: reinstall keeps the Operator key without a code'
