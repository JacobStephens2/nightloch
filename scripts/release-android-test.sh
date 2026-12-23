#!/usr/bin/env bash
# Test release-android.sh with stand-in build, signing, keychain and GitHub commands: no keys, no network.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

version="$(sed -nE "s/^ *versionName '([^']+)'.*/\1/p" ../android/app/build.gradle)"
certificate="$(sed -nE 's/^SIGNING_CERTIFICATE="([^"]+)"$/\1/p' release-android.sh)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fakes="$work/bin" repo="$work/repo" tools="$work/sdk/build-tools/36.0.0"
mkdir -p "$fakes" "$repo/scripts" "$repo/android/app" "$tools" "$work/jdk/bin" "$work/home/.config/nightloch/android"
cp release-android.sh "$repo/scripts/"
cp ../android/app/build.gradle "$repo/android/app/"
printf key > "$work/home/.config/nightloch/android/nightloch-android-signing.p12"

fake() { printf '#!/usr/bin/env bash\nprintf "%%s %%s\\n" "%s" "$*" >> "$FAKE_LOG"\n%s\n' "$(basename "$1")" "$2" > "$1"; chmod +x "$1"; }

fake "$fakes/git" 'case "$3 ${4:-}" in
  "status --porcelain") [[ "${FAKE_FAIL:-}" != unclean ]] || echo " M android/app/build.gradle" ;;
  "rev-parse HEAD") echo 1111111111111111111111111111111111111111 ;;
  "rev-parse origin/main") [[ "${FAKE_FAIL:-}" == unmerged ]] && echo 2222222222222222222222222222222222222222 || echo 1111111111111111111111111111111111111111 ;;
esac'
fake "$fakes/security" '[[ "${FAKE_FAIL:-}" != keychain ]] && echo secret-password'
fake "$fakes/gh" 'case "$1 $2" in
  "release view") [[ "${FAKE_FAIL:-}" == exists ]] ;;
  "release create") [[ "${FAKE_FAIL:-}" != github ]] ;;
esac'
fake "$work/jdk/bin/java" ''
fake "$repo/android/build-app" '[[ "${FAKE_FAIL:-}" != build ]] || exit 1
[[ -z "${NIGHTLOCH_KEY_PASSWORD:-}" ]] || { echo "the build was given the key password" >&2; exit 1; }
out="$(dirname "$0")/app/build/outputs/apk/release"; mkdir -p "$out"; printf apk > "$out/app-release-unsigned.apk"'
fake "$tools/apksigner" 'if [[ "$1" == sign ]]; then
  [[ "${FAKE_FAIL:-}" != sign && "$NIGHTLOCH_KEY_PASSWORD" == secret-password ]] || exit 1
  while [[ "$1" != --out ]]; do shift; done
  printf signed > "$2"
else
  digest="$FAKE_CERTIFICATE"; [[ "${FAKE_FAIL:-}" != otherkey ]] || digest="$(printf "%064d" 0)"
  echo "Signer #1 certificate DN: CN=Nightloch"
  echo "Signer #1 certificate SHA-256 digest: $digest"
fi'
fake "$tools/aapt2" 'name="$FAKE_VERSION"; [[ "${FAKE_FAIL:-}" != stale ]] || name=0.0.1
echo "package: name='"'com.nightloch.android'"' versionCode='"'1'"' versionName='"'\$name'"' platformBuildVersionName='"'16'"'"
[[ "${FAKE_FAIL:-}" != debug ]] || echo application-debuggable'

fail() { echo "FAIL: $1" >&2; printf '%s\n' "$output" >&2; exit 1; }

run_release() {
  : > "$work/log"
  FAKE_LOG="$work/log" FAKE_VERSION="$version" FAKE_CERTIFICATE="$certificate" PATH="$fakes:$PATH" HOME="$work/home" \
    ANDROID_HOME="$work/sdk" JAVA_HOME="$work/jdk" NIGHTLOCH_ANDROID_KEYSTORE='' NIGHTLOCH_DIST_DIR='' \
    "$repo/scripts/release-android.sh" "$@" 2>&1
}

# refuses <what goes wrong> <text the message must contain> <description> [version]
refuses() {
  if output="$(FAKE_FAIL="$1" run_release "${4:-$version}")"; then fail "$3: the release went on"; fi
  [[ "$output" == *"$2"* && "$output" == *"Nothing was published"* ]] || fail "$3: no clear message"
  [[ "$1" == github ]] || ! grep -q '^gh release create' "$work/log" || fail "$3: published anyway"
  echo "ok: $3 stops the release"
}

refuses '' versionName 'a version that differs from the app' 9.9.9
refuses unclean 'uncommitted changes' 'an unclean tree'
refuses unmerged 'merged main branch' 'an unmerged commit'
refuses exists 'already exists' 'an existing Release'
refuses keychain 'no password' 'a missing key password'
refuses build 'build failed' 'a failed test or build'
refuses sign 'Signing failed' 'a signing failure'
refuses otherkey "isn't the permanent key" 'a signature from another key'
refuses stale "isn't com.nightloch.android ${version}" 'an APK with another version'
refuses debug 'debug build' 'a debug build'
refuses github 'GitHub did not accept' 'a refusal from GitHub'

mv "$work/home/.config" "$work/home/moved"
refuses '' 'no key at' 'a missing key'
mv "$work/home/moved" "$work/home/.config"

output="$(run_release "$version")" || fail 'a good release failed'
grep -q "^gh release create android-v${version} .*/Nightloch.apk .*--target 1\{40\} .*--latest=false" "$work/log" || fail 'not published under the Android tag, or marked as the latest Release'
grep -q "^build-app .*:core:test .*:app:assembleRelease" "$work/log" || fail 'the core tests did not run'
[[ "$output" == *"Published Nightloch for Android ${version}"* ]] || fail 'no confirmation'
! grep -q secret-password "$work/log" - <<< "$output" || fail 'the key password was printed or passed as an argument'
echo 'ok: a signed APK is published under the Android tag, without becoming the latest Release'
