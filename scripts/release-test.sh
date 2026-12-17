#!/usr/bin/env bash
# Test release.sh with stand-in build, signing, notary and GitHub commands: no keys, no network.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

version="$(sed -nE 's/.*static let releaseVersion = "([^"]+)".*/\1/p' ../agent/Sources/NightlochCore/AgentEngine.swift)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fakes="$work/bin"
mkdir -p "$fakes"

fake() { printf '#!/usr/bin/env bash\nprintf "%%s %%s\\n" "%s" "$*" >> "$FAKE_LOG"\n%s\n' "$1" "$2" > "$fakes/$1"; chmod +x "$fakes/$1"; }

fake git 'case "$1" in
  status) exit 0 ;;
  rev-parse) echo 1111111111111111111111111111111111111111 ;;
  *) exit 0 ;;
esac'
fake swift 'mkdir -p "$FAKE_WORK/products"
for a in "$@"; do [[ "$a" == --show-bin-path ]] && { echo "$FAKE_WORK/products"; exit 0; }; done
printf bin > "$FAKE_WORK/products/nightlochd"; printf bin > "$FAKE_WORK/products/nightloch-agent"'
fake security 'cat <<OUT
  1) AAAA "Developer ID Application: Example Org (TEAM123456)"
  2) BBBB "Developer ID Installer: Example Org (TEAM123456)"
     2 valid identities found
OUT'
fake codesign '[[ "${FAKE_FAIL:-}" == codesign && "$1" == --force ]] && { echo "errSecInternalComponent" >&2; exit 1; }; exit 0'
fake pkgbuild 'printf pkg > "${!#}"'
fake productbuild 'printf pkg > "${!#}"'
fake xcrun 'case "$1 $2" in
  "notarytool submit")
    if [[ "${FAKE_FAIL:-}" == notary ]]; then echo "{\"id\":\"abc\",\"status\":\"Invalid\"}"; exit 1; fi
    echo "{\"id\":\"abc\",\"status\":\"Accepted\"}" ;;
  "notarytool log") echo "{\"issues\":[{\"message\":\"The binary is not signed with a valid Developer ID certificate.\"}]}" ;;
  "stapler staple") exit 0 ;;
esac'
fake spctl 'echo "accepted" >&2; echo "source=Notarized Developer ID" >&2'
fake gh '[[ "$1 $2" == "release view" ]] && exit 1; exit 0'
fake shasum 'echo "deadbeef  ${!#}"'

fail() { echo "FAIL: $1" >&2; printf '%s\n' "$output" >&2; exit 1; }

run_release() {
  : > "$work/log"
  FAKE_LOG="$work/log" FAKE_WORK="$work" PATH="$fakes:$PATH" NIGHTLOCH_TEAM_ID=TEAM123456 \
    NIGHTLOCH_DIST_DIR="$work/dist" ./release.sh "$@" 2>&1
}

if output="$(run_release 9.9.9)"; then
  echo 'FAIL: a version that differs from the agent source was released' >&2; exit 1
fi
[[ "$output" == *"releaseVersion"* ]] || fail 'no message about the version mismatch'
! grep -q '^gh release create' "$work/log" || fail 'published after a version mismatch'
echo 'ok: a version that differs from the agent source stops the release'

if output="$(FAKE_FAIL=codesign run_release "$version")"; then
  echo 'FAIL: a signing failure let the release continue' >&2; exit 1
fi
[[ "$output" == *"Signing failed"* && "$output" == *"Nothing was published"* ]] || fail 'no clear signing message'
! grep -qE '^(gh release create|xcrun notarytool submit)' "$work/log" || fail 'went on after signing failed'
echo 'ok: a signing failure stops with a clear message and publishes nothing'

if output="$(FAKE_FAIL=notary run_release "$version")"; then
  echo 'FAIL: a rejected notarization let the release continue' >&2; exit 1
fi
[[ "$output" == *"Notarization failed"* && "$output" == *"not signed with a valid Developer ID"* && "$output" == *"Nothing was published"* ]] || fail 'no clear notarization message'
! grep -q '^gh release create' "$work/log" || fail 'published after notarization failed'
echo 'ok: a rejected notarization shows Apple'"'"'s reason and publishes nothing'

output="$(run_release "$version")" || fail 'a good release failed'
grep -q "^gh release create v${version} .*/Nightloch.pkg .*--latest" "$work/log" || fail 'not published as the latest Release'
grep -qF 'After the next Heartbeat reports a version change, you and your Partners can see it on the Dashboard.' "$work/log" || fail 'the Release notes do not explain the Dashboard notice'
grep -q '^xcrun stapler staple' "$work/log" || fail 'the ticket was not stapled'
[[ "$output" == *"Published Nightloch ${version}"* ]] || fail 'no confirmation'

echo 'ok: a signed, notarized installer is published as the latest Release'
