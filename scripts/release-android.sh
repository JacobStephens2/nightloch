#!/usr/bin/env bash
# Build, sign and publish Nightloch for Android as a GitHub Release (ADR 0011).
# Run on the Operator's Mac, from the merged main branch:  scripts/release-android.sh 0.1.0
# Needs the Android SDK, Java 21, the permanent signing key outside the repo, and the key's
# password in the login keychain as "nightloch-android-signing". Tested by release-android-test.sh.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="JacobStephens2/nightloch"
PACKAGE="com.nightloch.android"
KEYSTORE="${NIGHTLOCH_ANDROID_KEYSTORE:-${HOME}/.config/nightloch/android/nightloch-android-signing.p12}"
KEYCHAIN_ITEM="nightloch-android-signing"
# SHA-256 of the permanent key's certificate. Phones refuse an update signed by any other key.
SIGNING_CERTIFICATE="7d34993dd7bb174cee0a7489e2ef8561dbac6a6473275b01c69e336bd335c76e"
DIST_DIR="${NIGHTLOCH_DIST_DIR:-${REPO_ROOT}/dist}"
export ANDROID_HOME="${ANDROID_HOME:-${HOME}/Library/Android/sdk}"
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home}"
BUILD_TOOLS="${ANDROID_HOME}/build-tools/36.0.0"

stop() {
  echo "ERROR: $*" >&2
  echo "Nothing was published." >&2
  exit 1
}

version="${1:-}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || stop "Usage: $0 <version>, for example $0 0.1.0"
source_version="$(sed -nE "s/^ *versionName '([^']+)'.*/\1/p" "${REPO_ROOT}/android/app/build.gradle")"
[[ -n "$source_version" ]] || stop "Could not read versionName from android/app/build.gradle."
[[ "$version" == "$source_version" ]] ||
  stop "versionName is ${source_version}. Set it to ${version} and merge that first, so the Phone reports the version it was released as."
tag="android-v${version}"

echo "==> Checking this is the merged main branch..."
git -C "$REPO_ROOT" fetch --quiet origin main || stop "Could not fetch origin/main."
[[ -z "$(git -C "$REPO_ROOT" status --porcelain)" ]] || stop "The working tree has uncommitted changes."
commit="$(git -C "$REPO_ROOT" rev-parse HEAD)"
[[ "$commit" == "$(git -C "$REPO_ROOT" rev-parse origin/main)" ]] ||
  stop "Release from the merged main branch: check out origin/main first."
if gh release view "$tag" --repo "$REPO" >/dev/null 2>&1; then
  stop "Release ${tag} already exists."
fi

[[ -x "${BUILD_TOOLS}/apksigner" ]] || stop "No Android build tools at ${BUILD_TOOLS}."
[[ -x "${JAVA_HOME}/bin/java" ]] || stop "No Java at ${JAVA_HOME}. Set JAVA_HOME to a Java 21 install."
[[ -f "$KEYSTORE" ]] || stop "Signing failed: no key at ${KEYSTORE}. Restore it from its backup. Phones can't update to a build signed by a new one."
password="$(security find-generic-password -s "$KEYCHAIN_ITEM" -w 2>/dev/null)" && [[ -n "$password" ]] ||
  stop "Signing failed: no password for ${KEYCHAIN_ITEM} in the keychain (is it unlocked?)."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
apk="${work}/Nightloch.apk"

echo "==> Testing and building..."
"${REPO_ROOT}/android/build-app" --console=plain :core:test :app:clean :app:assembleRelease >&2 || stop "The build failed."

echo "==> Signing..."
NIGHTLOCH_KEY_PASSWORD="$password" "${BUILD_TOOLS}/apksigner" sign --ks "$KEYSTORE" --ks-pass env:NIGHTLOCH_KEY_PASSWORD \
  --out "$apk" "${REPO_ROOT}/android/app/build/outputs/apk/release/app-release-unsigned.apk" || stop "Signing failed."
certificates="$("${BUILD_TOOLS}/apksigner" verify --print-certs "$apk")" || stop "Signing failed: the APK did not verify."
signers="$(sed -nE 's/^.*certificate SHA-256 digest: ([0-9a-f]{64})$/\1/p' <<< "$certificates" | sort -u)"
[[ "$signers" == "$SIGNING_CERTIFICATE" ]] || stop "Signing failed: this isn't the permanent key's signature (${signers:-none found})."

details="$("${BUILD_TOOLS}/aapt2" dump badging "$apk")" || stop "Could not read the signed APK."
[[ "$details" == "package: name='${PACKAGE}' "*" versionName='${version}' "* ]] || stop "The APK isn't ${PACKAGE} ${version}."
[[ "$details" != *application-debuggable* ]] || stop "The APK is a debug build."

mkdir -p "${DIST_DIR}/${tag}"
installer="${DIST_DIR}/${tag}/Nightloch.apk"
cp "$apk" "$installer"
checksum="$(shasum -a 256 "$installer" | awk '{print $1}')"

echo "==> Publishing ${tag}..."
# The repo's latest Release stays the Mac's. The Worker finds this one by its tag and its APK.
gh release create "$tag" "$installer" --repo "$REPO" --target "$commit" --title "Nightloch for Android ${version}" --latest=false --notes "Signed APK for Android 11 or later, built from ${commit}.

SHA-256 of Nightloch.apk: \`${checksum}\`
SHA-256 of the signing certificate: \`${SIGNING_CERTIFICATE}\`

[How to install and update](https://github.com/${REPO}#on-an-android-phone). On a first install, enter an Enrollment Code from your Nightloch Dashboard. Your Partners are told when a Phone is enrolled, and see every app you install or remove from then on.

To update, install this over the version you have. That keeps the Phone's enrollment and permissions. Uninstalling Nightloch first would lose them and tell your Partners." ||
  stop "GitHub did not accept the Release. Check the Releases page: if a draft or tag ${tag} was left behind, delete it before trying again."

echo "Published Nightloch for Android ${version}: https://github.com/${REPO}/releases/tag/${tag}"
