# Is `kCGWindowSharingState` still a usable "window hidden from capture" sensor on macOS 26?

Research date: 2026-10-26. Host: macOS 26.5.2 (25F84), Apple Silicon.
Scope: **detection only.** Nothing here describes how to hide a window, and no hidden
test window was created.

## Bottom line

**Yes, the sensor is still viable, but it is a partial sensor — treat a `0` as a true
positive and a `1` as weak evidence of nothing.**

- The field is **not deprecated and not neutered**. `kCGWindowSharingState` and
  `NSWindow.sharingType` both still carry a plain `API_AVAILABLE(macos(10.5))` with no
  deprecation attribute in the macOS SDK installed on the test Mac, and
  `CGWindowListCopyWindowInfo` is likewise not deprecated.
- The field **still reports `0`** on current macOS. The strongest datapoint is a
  third-party bug report on macOS 26.x where Microsoft Teams overlay windows were
  enumerated with `kCGWindowSharingState=0` while ordinary Teams windows reported `1`.
  So an all-`1` scan on the test Mac most likely means *no window is currently hidden*, not
  that the API went blind.
- The all-`1` result over 1570 windows is **the expected baseline, not a red flag**:
  `kCGWindowSharingReadOnly` (1) is the default for every window, and `2` is rare. A
  healthy sensor looks exactly like this until something sets `.none`.
- The real weakness is **false negatives**, for two reasons: (a) Apple DTS says the
  sharing state only governs the *CGWindow* layer, and most capture paths read below it,
  so an app that wants to dodge a modern capturer no longer needs to set `.none` at all;
  (b) Chromium reportedly moved macOS content protection off `sharingType` onto an
  undocumented API (unconfirmed), which would exclude a window without the flag showing.
- **Best verification on the test Mac without making a hidden window:** use a *third-party*
  app that already marks its own overlay windows non-shareable as the positive control.
  Microsoft Teams (not installed here) and Zoom (installed) both put in-meeting
  control/toolbar overlays on screen during a share; scan while one is up and look for a
  non-`1` value. Pair that with the cross-API diff in §4 (CGWindowList vs
  `SCShareableContent`), which catches exclusions the flag misses and needs no special
  window at all. Do **not** use Signal Desktop — its Screen Security is Windows-only in
  source (§3).

---

## 1. Does `kCGWindowSharingState` still report `kCGWindowSharingNone` on macOS 15.x / 26.x?

- **Not deprecated in the current SDK.** `CGWindow.h` on the test Mac declares
  `kCGWindowSharingState` with `API_AVAILABLE(macos(10.5))` and no deprecation
  attribute, and documents the three values in place.
  Source (local primary): `/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk/System/Library/Frameworks/CoreGraphics.framework/Headers/CGWindow.h:17-22, 74-79`
- **`NSWindow.sharingType` is also not deprecated.** `@property NSWindowSharingType sharingType API_AVAILABLE(macos(10.5));`
  Source (local primary): `.../AppKit.framework/Headers/NSWindow.h:522`
- **`CGWindowListCopyWindowInfo` is also not deprecated**, contradicting a secondhand
  claim that it was removed/deprecated in macOS 15.
  Source (local primary): `.../CoreGraphics.framework/Headers/CGWindow.h:170-172`
- **Values:** `kCGWindowSharingNone = 0`, `kCGWindowSharingReadOnly = 1`,
  `kCGWindowSharingReadWrite = 2`; the dict value is a 32-bit signed `CFNumber`.
  Source (local primary): same header, lines 17-22 and 288-289.
- **Confirmed reporting `0` on macOS 26.x (strongest external datapoint).** A bug report
  on an Apple Silicon M4 Mac running build `26A428` enumerated two Microsoft Teams
  overlay windows (26213.1006.5011.1671) as `onscreen=1, alpha=1, layer=24,
  kCGWindowSharingState=0`, while ordinary Teams windows reported
  `kCGWindowSharingState=1`. CGWindowList still listed both windows.
  Source: https://github.com/peetzweg/opendisplay/issues/289
- **Second, independent sighting of `0` on macOS 26.4/26.4.1.** A report describes a
  Dock-owned, full-display window at layer 20 enumerated with
  `kCGWindowSharingState = 0 (kCGWindowSharingNone)`.
  Source: https://github.com/anthropics/claude-code/issues/50719
  *Caveat:* single reporter's diagnosis of an unrelated click-blocking bug, and the test Mac
  (26.5.2) showed no such window. Treat as corroboration that `0` is still emitted, not
  as a claim about the Dock on this build.
- **Third sighting of `0` on macOS 26.x**, for ordinary TextEdit windows inside an Apple
  Virtualization Framework VM, where the expected value would be `1`.
  Source: https://github.com/trycua/cua/issues/912
  *Caveat:* probably a VM rendering symptom, not a deliberate exclusion. Shows the sensor
  can also produce **false positives** in virtualized/unusual compositing situations.
- **Counter-sighting that the value is not stuck at `0` either**: the system
  window-sharing indicator reported sharing state `1` on macOS 26.1.
  Source: https://github.com/trycua/cua/issues/3909
- **No report found anywhere that `kCGWindowSharingState` *always* returns `1`** on
  macOS 15 or 26. The one adjacent report is narrower: once a window has been moved from
  `.none` back to `.readOnly`, later requests to return it to `.none` are said to be
  ignored for that window's lifetime, with the field staying at `1`.
  Source: https://github.com/li-nd/NativePass/pull/23
  **Unconfirmed** — one developer's observation, no Apple confirmation, and it concerns
  the setter, not the reporter.

**Read for the sensor:** the field reports `0` on macOS 26. Keep it.

## 2. Did macOS 15+ change how ScreenCaptureKit / the screenshot tool honors `.none`?

- **Apple DTS, on what the flag has always meant.** Kevin Elliott, DTS Engineer,
  CoreOS/Hardware, in the accepted answer on "App content protection failure":
  > "More specifically, what kCGWindowSharingState (and it's NSWindow equivalent,
  > NSWindowSharingNone) actually change is how the window content is handled at the
  > CGWindow level, not the broader system level. So, for example,
  > "CGWindowListCreateImage" should either composite a black rectangle in place of the
  > unshared content or fail entirely (when there isn't any content "left" to capture ).
  > However, the key words there were *"at the CGWindow level"*."

  and:
  > "Virtually all screen recording/remote control app opperate below the window level,
  > which means kCGWindowSharingState has no effect. The behavior here is basically
  > deliberate- interpreting the underlying content from the "final" screen mix* is far
  > more difficult than the window layer and a remote desktop app which couldn't
  > interact with lots of applications wouldn't be very useful."

  Source: https://developer.apple.com/forums/thread/760234
  (Quotes verbatim, including the original typos.)
- **Apple DTS, July 2025, asked directly about macOS 15.4+ and ScreenCaptureKit.** The
  question was "On macOS 15.4+, NSWindow with kCGWindowSharingStateSharingNone still
  captured by ScreenCaptureKit"; the accepted DTS reply:
  > "At this time there are no public APIs for preventing screen capture.
  > If you'd like us to consider adding APIs for that, please file an enhancement request
  > using the Feedback Assistant."

  Source: https://developer.apple.com/forums/thread/792152
  Note what this does and does not say: Apple declines to call `.none` a capture-blocking
  API, but **does not** say the field stopped being reported, and **does not** announce a
  deprecation. No Apple engineer statement was found claiming `.none` was removed or
  neutered in macOS 15 specifically.
- **Electron's own docs state the macOS regression as fact.** From the
  `win.setContentProtection(enable)` section:
  > "On macOS, it sets the NSWindow's sharingType to NSWindowSharingNone."
  > "Unfortunately, due to an intentional change in macOS, newer Mac applications that
  > use ScreenCaptureKit will capture your window despite win.setContentProtection(true)."

  Source: https://www.electronjs.org/docs/latest/api/browser-window
- **Electron maintainers call it intended Apple behavior and closed the bug.**
  MarshallOfSound described it as an "intentional and known change to macOS," with
  legacy CoreGraphics capturers honoring the flag and ScreenCaptureKit clients bypassing
  it; codebytere closed the issue as *not planned*, "unfortunate expected behavior"
  from "intentional choices made by Apple."
  Source: https://github.com/electron/electron/issues/48258
- **Same conclusion in Tauri's tracker**, reported against "macOS 15.x and later":
  `setContentProtection(true)` / `NSWindow.sharingType = .none` "no longer work against
  the new ScreenCaptureKit framework," and "only block legacy CoreGraphics APIs, not
  ScreenCaptureKit." Labeled `status: upstream`.
  Source: https://github.com/tauri-apps/tauri/issues/14200
  **Partly unconfirmed** — the issue asserts "Apple confirms via developer forums" but
  quotes no Apple engineer and documents no test; no macOS version was actually tested.
- **The legacy screenshot path still honors it, per Apple's own header.**
  `CGWindowListCreateImage` is documented in the SDK: "Any on-screen window with sharing
  type `kCGWindowSharingNone' will not be included in the image."
  Source (local primary): `.../CGWindow.h:265-266`
- **Chromium reportedly moved off `sharingType` to an undocumented macOS API.** Electron
  maintainer nikwen reported this and pointed at
  https://chromium-review.googlesource.com/c/chromium/src/+/5982882 ;
  Electron mirror commits show the macOS logic being refactored to "use upstream content
  protection logic" (#46780, #46813) and then **reverted**, restoring the explicit
  `sharingType` code (#46889, #46890).
  Sources: https://github.com/electron/electron/issues/48258 ,
  https://ayakael.net/mirrors/electron/commit/1687b95849ad8dda917f1c8aa034f131f4ff29a4
  **Unconfirmed** — the Chromium CL page could not be fetched (JS-only / 403), so the
  mechanism is not verified. This is the single biggest false-negative risk for the
  sensor: a Chromium-based window could be capture-excluded by a path that leaves
  `kCGWindowSharingState` at `1`.
- **Older precedent for capture paths ignoring the flag**: WebRTC in Chromium moved to a
  `CGDisplayStream`-based capturer that did not respect `NSWindowSharingNone`, which is
  why Chrome/Meet screen sharing began showing "protected" windows years before
  ScreenCaptureKit.
  Source: https://github.com/electron/electron/issues/19880
- **Low-trust contrary claim, recorded for completeness and not relied on:** a
  self-published write-up asserts `.none` still produces full exclusion from
  ScreenCaptureKit as of macOS 26.3.1. Not independently verified, self-interested
  (promotes a proctoring-evasion product), and contradicted by Electron's own docs.
  **Unconfirmed / disregard.**

## 3. Shipping apps that document a content-protection setting (candidate manual checks)

Identification only — listed because they give a *known third-party window* to point the
sensor at. No enablement instructions.

- **Microsoft Teams (macOS) — best known positive control.** Not documented as a user
  setting, but observed in the wild: its "Meeting compact view" and "Sharing control bar"
  overlays enumerate with `kCGWindowSharingState=0` on macOS 26.x while its ordinary
  windows report `1`. **Not installed on the test Mac.**
  Source: https://github.com/peetzweg/opendisplay/issues/289
- **Electron itself** documents `win.setContentProtection(enable)` as setting
  `NSWindow.sharingType = NSWindowSharingNone` on macOS, so any Electron app exposing a
  "content protection" / "screen security" toggle is a candidate.
  Source: https://www.electronjs.org/docs/latest/api/browser-window
- **Signal Desktop — do NOT use as a macOS control.** Signal's Screen Security is
  Windows-only in source: `isContentProtectionSupported = (OS) => OS.isWindows()`,
  `isContentProtectionNeeded = (OS) => OS.isWindows()`, and
  `isContentProtectionEnabledByDefault = (OS, release) => OS.isWindows() && semver.gte(release, '10.0.22000')`.
  Source: https://github.com/signalapp/Signal-Desktop/blob/main/ts/types/Settings.std.ts
  Signal's own blog frames the feature as a Windows / Microsoft Recall measure.
  Source: https://signal.org/blog/signal-doesnt-recall/
- **Password managers: no shipped macOS setting found.** 1Password and Bitwarden have
  open *feature requests* for screenshot protection, not shipped documented settings.
  Sources: https://community.bitwarden.com/t/prevent-screenshot-functionality/48208 ,
  https://www.1password.community/1password-at-home-31/enhance-security-against-windows-11-recall-feature-22038
  **Unconfirmed** that nothing shipped — vendor help centers were not exhaustively read.
- **Zoom (installed here)** puts in-meeting control/toolbar overlays on screen during a
  share, structurally the same situation as the Teams overlays above. **Unconfirmed**
  that Zoom marks them non-shareable on this build; this is the cheapest local experiment
  and must be verified by observation, not assumed.

## 4. Other detection-side signals that a window is excluded from capture

- **Cross-API diff: CGWindowList vs `SCShareableContent` (recommended second sensor).**
  In the Teams case, both overlay windows were present and on-screen in CGWindowList but
  **omitted from ScreenCaptureKit's output**, while `CGDisplayStream` on the same display
  still showed them. A window present in `CGWindowListCopyWindowInfo` but absent from
  `SCShareableContent.windows` (enumerated with `onScreenWindowsOnly: false` and
  `excludingDesktopWindows: false`) is therefore an exclusion signal that does **not**
  depend on the sharing-state field.
  Source: https://github.com/peetzweg/opendisplay/issues/289
  **Partly unconfirmed:** `SCWindow` exposes no sharing-state property of its own
  (`windowID`, `frame`, `title`, `windowLayer`, `owningApplication`, `onScreen`,
  `active`), so the inference rests on absence from the list, and legitimate reasons for
  absence (Spaces, desktop-level windows, enumeration flags) must be excluded first.
  Source (local primary): `.../ScreenCaptureKit.framework/Headers/SCShareableContent.h:36-202`
- **Black-rectangle / failure signature from the legacy path.** Per Apple's header and
  the DTS quote, `CGWindowListCreateImage` composites a black rectangle in place of
  unshared content or fails outright. A region that is non-black in a `CGDisplayStream`
  or SCK frame but black in a CGWindow-level image of the same rect is a positive signal.
  Sources: `.../CGWindow.h:265-266` ; https://developer.apple.com/forums/thread/760234
- **No system notification exists.** Asked whether macOS posts a screenshot/capture
  notification (the macOS analogue of iOS's
  `UIApplicationUserDidTakeScreenshotNotification`), Kevin Elliott (DTS) replied:
  > "No, I don't think the system posts any notification for this."

  So there is no event-driven signal; the sensor has to poll.
  Source: https://developer.apple.com/forums/thread/760234
- **No public API on the other side either.** Apple DTS states "At this time there are no
  public APIs for preventing screen capture," which means there is correspondingly no
  public API that reports a window's capture-exclusion status beyond
  `kCGWindowSharingState`.
  Source: https://developer.apple.com/forums/thread/792152
- **Permission gating affects the metadata, not the sharing-state field.**
  `CGPreflightScreenCaptureAccess()` is `true` on the test Mac, which it must be: without
  Screen Recording permission `kCGWindowName` is withheld, and on macOS 26+ owner names
  for other processes can come back nil, which would cripple attribution even if the
  sharing state still read correctly.
  Sources (local primary): `.../CGWindow.h:294-295` ;
  https://github.com/hosseinsamooni/Rayglott/issues/2 (**unconfirmed**, third-party
  report of the macOS 26 owner-name behavior)

## Recommended next step on the test Mac (no hidden window of our own)

1. **Prove the field can still read non-`1` here**, using a third-party app's own
   overlay: run the read-only scan while Zoom is sharing a screen and its control
   toolbar is visible, and group windows by `kCGWindowSharingState` and owner PID.
   Observation, not assumption — if nothing but `1` appears, Zoom is simply not a control
   on this build, and the result says nothing about the sensor.
2. **Add the cross-API diff as the primary sensor**, since it is independent of the flag
   and would also catch the Chromium-style undocumented path: diff CGWindowList window
   IDs against `SCShareableContent.windows` IDs, after filtering the benign causes of
   absence.
3. **Alert on both signals, with different confidence**: `kCGWindowSharingState == 0` is
   a high-confidence positive (with a known false-positive mode inside VMs); "in
   CGWindowList, missing from SCShareableContent" is the broader net and needs tuning
   before it is alert-worthy.
4. **Record the all-`1` baseline count per build** so a future change in the field's
   behavior shows up as a shift from a known starting point rather than an ambiguity.
