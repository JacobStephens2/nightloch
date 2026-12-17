#!/usr/bin/env bash
# Build, sign, notarize and publish the Nightloch installer as the latest GitHub Release (ADR 0007).
# Run on the Operator's Mac, from the merged main branch:  scripts/release.sh 0.2.0
# Needs the Developer ID certificates in the login keychain and the notarytool profile
# "nightloch-notary". Tested by release-test.sh.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="JacobStephens2/nightloch"
TEAM_ID="${NIGHTLOCH_TEAM_ID:-LHY8W725A8}"
NOTARY_PROFILE="${NIGHTLOCH_NOTARY_PROFILE:-nightloch-notary}"
DIST_DIR="${NIGHTLOCH_DIST_DIR:-${REPO_ROOT}/dist}"

stop() {
  echo "ERROR: $*" >&2
  echo "Nothing was published." >&2
  exit 1
}

json_field() { FIELD="$1" perl -MJSON::PP -0777 -ne 'my $j = eval { decode_json($_) }; print $j->{$ENV{FIELD}} // "" if ref $j eq "HASH"'; }

version="${1:-}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || stop "Usage: $0 <version>, for example $0 0.2.0"
source_version="$(sed -nE 's/.*static let releaseVersion = "([^"]+)".*/\1/p' "${REPO_ROOT}/agent/Sources/NightlochCore/AgentEngine.swift")"
[[ -n "$source_version" ]] || stop "Could not read AgentEngine.releaseVersion from agent/Sources/NightlochCore/AgentEngine.swift."
[[ "$version" == "$source_version" ]] ||
  stop "AgentEngine.releaseVersion is ${source_version}. Set it to ${version} and merge that first, so the Mac reports the version it was released as."
tag="v${version}"

echo "==> Checking this is the merged main branch..."
git -C "$REPO_ROOT" fetch --quiet origin main || stop "Could not fetch origin/main."
[[ -z "$(git -C "$REPO_ROOT" status --porcelain)" ]] || stop "The working tree has uncommitted changes."
commit="$(git -C "$REPO_ROOT" rev-parse HEAD)"
[[ "$commit" == "$(git -C "$REPO_ROOT" rev-parse origin/main)" ]] ||
  stop "Release from the merged main branch: check out origin/main first."
if gh release view "$tag" --repo "$REPO" >/dev/null 2>&1; then
  stop "Release ${tag} already exists."
fi

identity() {
  { security find-identity -v -p basic 2>/dev/null || true; } | sed -nE "s/.*\"(Developer ID $1: .*\(${TEAM_ID}\))\".*/\1/p" | head -n 1
}
app_identity="$(identity Application)"
installer_identity="$(identity Installer)"
[[ -n "$app_identity" ]] || stop "Signing failed: no Developer ID Application certificate for team ${TEAM_ID} in the keychain (is it unlocked?)."
[[ -n "$installer_identity" ]] || stop "Signing failed: no Developer ID Installer certificate for team ${TEAM_ID} in the keychain."

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo "==> Building universal binaries (Apple silicon and Intel)..."
build=(swift build --package-path "${REPO_ROOT}/agent" -c release --arch arm64 --arch x86_64 --scratch-path "${work}/build")
"${build[@]}" >&2 || stop "The build failed."
bin_path="$("${build[@]}" --show-bin-path)" || stop "The build failed."

echo "==> Signing with ${app_identity}..."
libexec="${work}/root/usr/local/libexec"
mkdir -p "$libexec"
for binary in nightlochd:com.nightloch.daemon nightloch-agent:com.nightloch.agent; do
  name="${binary%%:*}"
  cp "${bin_path}/${name}" "${libexec}/${name}"
  chmod 0755 "${libexec}/${name}"
  # Hardened runtime and a secure timestamp are what notarization requires.
  codesign --force --options runtime --timestamp --sign "$app_identity" --identifier "${binary#*:}" "${libexec}/${name}" ||
    stop "Signing failed for ${name}."
  codesign --verify --strict "${libexec}/${name}" || stop "Signing failed: ${name} did not verify."
done

echo "==> Building the installer package..."
mkdir -p "${work}/scripts"
cp "${REPO_ROOT}/scripts/pkg/postinstall" "${REPO_ROOT}/scripts/enrollment.sh" "${REPO_ROOT}/scripts/launchd.sh" \
  "${REPO_ROOT}/scripts/services.sh" "${work}/scripts/"
chmod 0755 "${work}/scripts/postinstall"
pkgbuild --root "${work}/root" --scripts "${work}/scripts" --identifier com.nightloch.installer --version "$version" \
  --install-location / --ownership recommended "${work}/Nightloch-component.pkg" >&2 || stop "Packaging failed."
sed "s/@VERSION@/${version}/g" "${REPO_ROOT}/scripts/pkg/distribution.xml" > "${work}/distribution.xml"
productbuild --distribution "${work}/distribution.xml" --package-path "$work" --sign "$installer_identity" --timestamp \
  "${work}/Nightloch.pkg" >&2 || stop "Signing failed: the installer package could not be signed."

echo "==> Notarizing with Apple (this usually takes a few minutes)..."
reply="$(xcrun notarytool submit "${work}/Nightloch.pkg" --keychain-profile "$NOTARY_PROFILE" --wait --output-format json)" || true
status="$(printf '%s' "$reply" | json_field status)"
if [[ "$status" != Accepted ]]; then
  submission="$(printf '%s' "$reply" | json_field id)"
  if [[ -n "$submission" ]]; then
    xcrun notarytool log "$submission" --keychain-profile "$NOTARY_PROFILE" 2>/dev/null |
      perl -MJSON::PP -0777 -ne 'my $j = eval { decode_json($_) } or exit; print STDERR "  Apple: $_->{message}\n" for @{ $j->{issues} // [] }'
  fi
  stop "Notarization failed (status: ${status:-no reply})."
fi
xcrun stapler staple "${work}/Nightloch.pkg" >&2 || stop "Notarized, but stapling the ticket to the installer failed."
assessment="$(spctl --assess --type install -vv "${work}/Nightloch.pkg" 2>&1)" ||
  stop "Gatekeeper rejected the notarized installer: ${assessment}"
[[ "$assessment" == *"Notarized Developer ID"* ]] || stop "Gatekeeper did not see a notarized installer: ${assessment}"

mkdir -p "${DIST_DIR}/${version}"
installer="${DIST_DIR}/${version}/Nightloch.pkg"
cp "${work}/Nightloch.pkg" "$installer"
checksum="$(shasum -a 256 "$installer" | awk '{print $1}')"

echo "==> Publishing ${tag}..."
# The asset is always Nightloch.pkg, so nightloch.com's .../releases/latest/download/Nightloch.pkg link follows it.
gh release create "$tag" "$installer" --repo "$REPO" --target "$commit" --title "Nightloch ${version}" --latest --notes "Signed and notarized installer for macOS 14.2 or later, built from ${commit}.

SHA-256 of Nightloch.pkg: \`${checksum}\`

Reinstalling keeps this Mac's permissions and reuses a signing key Nightloch still accepts. On a first install or if Nightloch refuses the existing signing key, enter an Enrollment Code from your Nightloch Dashboard. Your Partners are told when a Mac is enrolled. After the next Heartbeat reports a version change, you and your Partners can see it on the Dashboard." ||
  stop "GitHub did not accept the Release. Check the Releases page: if a draft or tag ${tag} was left behind, delete it before trying again."

echo "Published Nightloch ${version}: https://github.com/${REPO}/releases/tag/${tag}"
