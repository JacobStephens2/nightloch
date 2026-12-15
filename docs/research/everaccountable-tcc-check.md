# Checking EverAccountable's Screen Recording TCC Grant on macOS (Issue #8)

Research date: 2026-12-10. Scope: read-only verification of another app's Screen Recording grant; never revoke EverAccountable's grant to test.

## Finding

- `CGPreflightScreenCaptureAccess()` only checks **the calling process's own** Screen Recording grant; it cannot inspect another application's grant.
- Another app's Screen Recording grant on macOS lives in the system TCC database:
  - Path: `/Library/Application Support/com.apple.TCC/TCC.db`
  - Table: `access`
  - Service column: `service = 'kTCCServiceScreenCapture'`
  - Client identifier column: `client` (bundle ID or executable path for EverAccountable)
  - Grant status column: `auth_value` (`2` = allowed, `0` = denied/revoked)
- **Full Disk Access (FDA) requirement:** `/Library/Application Support/com.apple.TCC/TCC.db` is protected by macOS SIP/TCC and cannot be read even by `root` without **Full Disk Access** granted to the calling binary (`nightlochd`) in **System Settings -> Privacy & Security -> Full Disk Access**.
- Because `nightlochd` is run headless via `LaunchDaemon` and `MonitorSnapshot.everAccountableScreenRecordingGranted` is optional (`Bool?`), `MacOSProbe` leaves it `nil` until FDA is granted and verified in an interactive session — and never prompts or forces TCC changes automatically.

## Human verification steps (interactive session)

1. Grant Full Disk Access to `/usr/local/libexec/nightlochd` (if desired for TCC monitoring) in **System Settings -> Privacy & Security -> Full Disk Access**.
2. Run a read-only `sqlite3` query as root to confirm the exact `client` identifier for `EverAccountable.app` under `kTCCServiceScreenCapture`:
   ```bash
   sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" \
     "SELECT client, auth_value FROM access WHERE service='kTCCServiceScreenCapture' AND lower(client) LIKE '%ever%';"
   ```
3. Do **not** reset or revoke EverAccountable's permission to test this.

## Implemented (2026-12-15)

- `nightlochd` opens the system TCC database read-only (`SQLITE_OPEN_READONLY`) on each poll and reads the `kTCCServiceScreenCapture` rows (`ScreenCaptureGrants.read` in `agent/Sources/NightlochCore/ScreenCaptureGrant.swift`), waiting up to 1 s if `tccd` is writing.
- EverAccountable counts as granted when `com.everaccountable.macos` or its bundled helper `com.everaccountable.macos.helper` (identifiers read from the installed app's `Info.plist`) has `auth_value = 2`. No row, or any other value, is reported as not granted (`ScreenCaptureGrants.everAccountableGranted`).
- If the database can't be opened (no Full Disk Access), the check is `nil` and the Dashboard shows "not checked". Once a Mac has reported the check, a later `nil` counts as failing: the Partners get an Alert and the Dashboard shows "can no longer be checked", so taking away Nightloch's Full Disk Access can't quietly hide a lost grant.
- Still to verify on the real Mac after granting Full Disk Access: the Dashboard shows ✓, and the `client` value matches one of the identifiers above.

