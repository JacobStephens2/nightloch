# Android: seeing app installs and uninstalls on a Phone

Research date: 2026-12-22. Method: desk research only, with no phone, emulator or APK involved. Sources are Android and Play documentation, vendor help pages, and AOSP source where the documentation is vague. AOSP links point at the `android-17.0.0_r1` tag; the behaviour that decides the design was also checked in the Android 14, 15 and 16 tags. "AOSP" on a claim means it was read in source and isn't promised by documentation, so phone makers can differ. **Snippet-only** means the page itself couldn't be read, **not documented** means the vendor is silent, and **unconfirmed** means nothing read here settles it. Terms follow [GLOSSARY.md](../../GLOSSARY.md).

## Summary

- **Installs can be seen promptly, but only while Nightloch is running.** Android doesn't start an app to tell it about an install. An app running a foreground service with a receiver registered in code gets the install broadcast in about half a second on AOSP. See [Seeing installs and uninstalls](#1-seeing-installs-and-uninstalls).
- **A sub-minute install and uninstall is hard to miss entirely.** Uninstalls do start an app that isn't running. `getChangedPackages()` also appears to keep the names of apps that have come and gone until the next reboot (AOSP, needs a real-phone check).
- **Whether the app was *used* is lost at uninstall.** Android filters a removed app's usage events out of every later query (AOSP). Name, label, install source and web filters also go with the app. The Phone has to collect all of these at install time.
- **A filter-only browser rule would probably miss current Tor Browser.** Users report that version 16 no longer offers itself as a default browser. The Watched App rule needs package names as well as "opens web links".
- **Recording every App Change needs `QUERY_ALL_PACKAGES`.** Outside Play it's an ordinary manifest permission. On Play it needs approval, and accountability isn't a listed use.
- **A 5-minute Heartbeat looks workable only with battery optimisation turned off for Nightloch.** Without that exemption, a healthy Phone lying still can be silent for an hour or more. The Mac's 10-minute threshold shouldn't be reused unmeasured.
- **A Phone can't report its own removal or force stop.** Both look like silence. Being a device admin app adds a callback before removal, and is the documented method at Ever Accountable and Accountable2You.
- **GitHub Releases plus a registered signing key is the workable route.** Google's developer verification reaches installs from every source worldwide during 2027, with 1 March 2027 as the published target. A free account covers 50 devices; $25 with ID covers any number.
- **Google Play is a poor fit.** Its policy accepts only parental and enterprise monitoring apps and rules out tracking other adults "even with their knowledge and permission". Google suspended two accountability apps in 2022 and later reinstated them.
- **Apps in Private Space can't be listed by an ordinary app.** Work profiles are partly visible. Samsung Secure Folder is unconfirmed.
- **No competitor read here documents telling a partner about each install or uninstall.** The nearest is Qustodio's parent email when a child first *uses* a new app.

## 1. Seeing installs and uninstalls

### What each route sees

| Route | Works when Nightloch isn't running | Sees install, use and uninstall inside a minute | What it gives |
|---|---|---|---|
| `PACKAGE_ADDED` / `PACKAGE_REMOVED`, receiver registered in code | No | Yes, while running | Name at once; everything else can be read while the app is installed |
| `PACKAGE_ADDED` in the manifest | Not delivered at all | No | Nothing |
| `PACKAGE_FULLY_REMOVED` in the manifest | Yes, unless force-stopped | The uninstall only | Package name and uid; the app is already gone |
| `LauncherApps.Callback` | No | Yes, while running | Package name and profile |
| `getChangedPackages()` | Read on the next run, until reboot | Yes, by name (AOSP) | Names only: no times, no kind of change |
| Comparing installed-app lists | Read on the next run | No | Full details of apps still installed |

### Broadcasts

- **Manifest receivers (Android 8+).** Only `ACTION_PACKAGE_FULLY_REMOVED` and `ACTION_PACKAGE_DATA_CLEARED` are exempt from the background limits. Google says other package broadcasts "are not exempted" ([broadcast exceptions](https://developer.android.com/develop/background-work/background-tasks/broadcasts/broadcast-exceptions)).
- **AOSP agrees.** `PACKAGE_ADDED` and `PACKAGE_REMOVED` go out without the flag that lets them reach background apps ([BroadcastHelper 829](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/pm/BroadcastHelper.java#829), [1118](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/pm/BroadcastHelper.java#1118)). `PACKAGE_FULLY_REMOVED` carries it ([1126](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/pm/BroadcastHelper.java#1126)). Manifest receivers without that flag are skipped ([BroadcastSkipPolicy 229](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/am/BroadcastSkipPolicy.java#229)). Same in the 14, 15 and 16 tags.
- **Updates aren't App Changes.** An update sends the same broadcasts with `EXTRA_REPLACING` set ([Intent](https://developer.android.com/reference/android/content/Intent#ACTION_PACKAGE_ADDED)).
- **Speed.** AOSP delays a normal background broadcast by 500 ms ([BroadcastConstants 217](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/am/BroadcastConstants.java#217)). Google doesn't guarantee delivery times ([broadcasts](https://developer.android.com/develop/background-work/background-tasks/broadcasts)).

### When Nightloch is cached, dozing or stopped

- **Cached (Android 14+).** Broadcasts for receivers registered in code are queued until the app leaves the cached state ([Android 14 changes](https://developer.android.com/about/versions/14/behavior-changes-all)). Cached apps are frozen after 10 seconds ([freezer](https://source.android.com/docs/core/perf/cached-apps-freezer)). In AOSP the queue waits indefinitely ([BroadcastProcessQueue 1301](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/am/BroadcastProcessQueue.java#1301)) and is lost if the process dies. A foreground service keeps the app out of this state.
- **Doze.** Doze defers jobs, alarms and network access, and ends when the user wakes the phone ([Doze](https://developer.android.com/training/monitoring-device-state/doze-standby)). Someone installing an app is using the phone, so Doze shouldn't delay an install Alert.
- **Force-stopped.** Nothing is delivered ([BroadcastController 994](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/am/BroadcastController.java#994)). From Android 15 the app stays stopped until the user interacts with it, and its pending intents are cancelled ([Android 15 changes](https://developer.android.com/about/versions/15/behavior-changes-all)).

### `getChangedPackages()`

- **Documented:** it returns packages added, removed or updated since a sequence number, and the numbering resets at every boot ([PackageManager](https://developer.android.com/reference/android/content/pm/PackageManager#getChangedPackages(int))).
- **AOSP:** the list is held in memory with one entry per package ([ChangedPackagesTracker](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/pm/ChangedPackagesTracker.java)). The visibility filter lets through names that no longer have a package record ([PackageManagerService 5430](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/pm/PackageManagerService.java#5430), [ComputerEngine 2571](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/pm/ComputerEngine.java#2571)). An app installed and then removed should therefore still be listed by name. Same in the 14, 15 and 16 tags. **Needs a real-phone check.**
- **It can't identify an unknown browser.** Only the package name survives, so the server can match it against known names but can't test its web filters.

### How Nightloch uses the cursor

The Phone reads the cursor before taking an installed-app snapshot. When a changed package was absent from both the saved and the current lists, it can infer the package was installed at least once and removed. It reads the cursor again after the snapshot to account for removals already reported from that comparison. At Enrollment it takes the cursor again after the first app list so a removal during setup can't look like an install. A live broadcast also bounds what the Phone can infer. If the cursor history could still describe that same broadcast, the Phone keeps any package-only recovery as an inexact removal.

After a reboot the Phone reads from cursor zero and still compares against the saved app list. A name retained since the reboot can support an inference. Names lost when Android cleared its cursor history can't be recovered this way.

The Phone sends just the name and marks the install inferred. The Worker sends one Alert and records an already finished Episode for a named Watched App. The Dashboard also records other packages, including browsers whose web filters are no longer available. The cursor supplies neither the exact time nor the number of install and removal cycles. The real-Phone check that Android retains these names is tracked in #105. See [ADR 0009](../adr/0009-a-phone-reports-every-app-change-and-the-server-judges.md).

### What can still be missed

*Analysis, from the facts above.* With a running foreground service, nothing in the main profile should be missed. If Nightloch isn't running, the uninstall broadcast or `getChangedPackages()` recovers the name later. The name is lost only if Nightloch stays stopped or not running until the phone reboots. That stretch is also a Heartbeat Gap.

### Archived apps (Android 15+)

Archiving removes the app but keeps its data, and restoring it can be watched through `PACKAGE_ADDED` ([Android 15 features](https://developer.android.com/about/versions/15/features)). In AOSP, archiving is a delete that keeps data ([PackageArchiver 245](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/pm/PackageArchiver.java#245)), so `PACKAGE_FULLY_REMOVED` isn't sent. Nightloch would need to decide whether archiving counts as an App Change.

## 2. Package visibility

- **Without a declaration, most apps are hidden (Android 11+, target 30+).** This covers installed-app lists and also package broadcasts and `getChangedPackages()` ([package visibility](https://developer.android.com/training/package-visibility); the last two from AOSP).
- **`QUERY_ALL_PACKAGES` shows everything in the profile.** Google's examples of apps that may need it include browsers, device management and security apps ([declaring needs](https://developer.android.com/training/package-visibility/declaring)). It's granted at install and has no user prompt.
- **A narrower `<queries>` can't do the job.** An intent query for web links would match only apps that declare a matching filter. It would miss non-browser App Changes, and probably current Tor Browser (section 3). Packages can also be listed by name, which covers known apps only.
- **Play policy.** Allowed only for core functionality, with a declaration form. Permitted uses "include device search, antivirus apps, file managers, and browsers" ([QUERY_ALL_PACKAGES policy](https://support.google.com/googleplay/android-developer/answer/10158779)). Workarounds that approximate broad visibility are restricted too ([permissions policy](https://support.google.com/googleplay/android-developer/answer/16558241)).

## 3. Recognising a browser

### How Android decides

- **Default-browser rule (AOSP).** An app qualifies if it has an exported activity for `ACTION_VIEW` + `BROWSABLE` on `http:` whose filter accepts any host ([BrowserRoleBehavior](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-17.0.0_r1/PermissionController/role-controller/java/com/android/role/controller/behavior/BrowserRoleBehavior.java)). `CATEGORY_APP_BROWSER` also satisfies the any-host test ([IntentFilter 684](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/core/java/android/content/IntentFilter.java#684)).
- **An ordinary app has to approximate it.** The any-host result is a hidden API. Nightloch can ask for the resolved filter and check that it names no host.
- **No browser category exists.** `ApplicationInfo.category` covers games, audio, video, social, news, maps and similar, but not browsers ([ApplicationInfo](https://developer.android.com/reference/android/content/pm/ApplicationInfo#category)).

### Where the rule is wrong

- **False positives:** any app that registers to open every web link, such as a link handler.
- **False negatives:** apps that show web pages without registering for web links.
- **Tor Browser 16 is probably a false negative.** Users report that it stopped appearing in Android's default-browser list after version 15 ([/e/OS forum](https://community.e.foundation/t/setting-tor-as-default-browser/85789), third-party). Tor Project's issue tracker was unreachable, so its manifest is **unconfirmed**. Search results list an issue titled "asks to be set to the default browser, but shouldn't due to linkability concerns" (tor-browser 43976, **snippet-only**).

### Named Tor apps

| App | Package | Browser? | Signing certificate SHA-256 |
|---|---|---|---|
| Tor Browser | [`org.torproject.torbrowser`](https://play.google.com/store/apps/details?id=org.torproject.torbrowser) | Yes | `20061f045e737c67375c17794cfedb436a03cec6bacb7cb9f96642205ca2cec8` |
| Tor Browser Alpha | [`org.torproject.torbrowser_alpha`](https://play.google.com/store/apps/details?id=org.torproject.torbrowser_alpha) | Yes | `15f760b41acbe4783e667102c9f67119be2af62fab07763f9d57f01e5e1074e1` |
| Orbot | [`org.torproject.android`](https://play.google.com/store/apps/details?id=org.torproject.android); nightly adds `.nightly` ([build file](https://github.com/guardianproject/orbot-android/blob/master/app/build.gradle.kts)) | No, routes other apps | `a454b87a1847a89ed7f5e70fba6bba96f3ef29c26e0981204fe347bf231dfd5b` |
| Tor VPN Beta | [`org.torproject.vpn`](https://play.google.com/store/apps/details?id=org.torproject.vpn) | No, routes other apps | **unconfirmed** |

- **Certificate source:** the Guardian Project's F-Droid [index](https://guardianproject.info/fdroid/repo/index-v2.json) (metadata only), a repository Tor Project's [install page](https://support.torproject.org/tor-browser/getting-started/installing/) recommends. Tor Project's own fingerprints weren't reachable. Whether Play builds use the same certificates is **unconfirmed**.
- **A package name isn't proof.** Match on name first, and treat a different certificate as a fact to show, not a reason to stay silent.

### Install source

`getInstallSourceInfo()` gives the installing app, the app that started the install, the update owner (Android 14+), and whether the package came from a store, a local file or a downloaded file (Android 13+) ([InstallSourceInfo](https://developer.android.com/reference/android/content/pm/InstallSourceInfo)). The originating app is hidden from ordinary apps. It works only while the app is installed.

## 4. Seeing use

- **What it gives.** `UsageStatsManager.queryEvents()` returns foreground and background events per app, kept "for a few days" ([UsageStatsManager](https://developer.android.com/reference/android/app/usage/UsageStatsManager), [event types](https://developer.android.com/reference/android/app/usage/UsageEvents.Event)). AOSP keeps daily files for 10 days ([UsageStatsDatabase 928](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/usage/java/com/android/server/usage/UsageStatsDatabase.java#928)). It returns nothing while the phone is locked after a restart.
- **Latency.** AOSP queries include events still in memory, so results should be near-immediate ([UserUsageStatsService 465](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/usage/java/com/android/server/usage/UserUsageStatsService.java#465)).
- **Events don't survive uninstall (AOSP).** Queries drop a removed app's events from before the removal, and a prune job then deletes the stored data ([UsageStatsDatabase 775](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/usage/java/com/android/server/usage/UsageStatsDatabase.java#775), [UsageStatsService 1446](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/usage/java/com/android/server/usage/UsageStatsService.java#1446)). Same filter in the 14, 15 and 16 tags. To record use, Nightloch must read it while the app is still installed, for example every few seconds after a Watched App appears.
- **Access.** The user grants usage access on a Settings screen. A sideloaded app on Android 15+ first needs "Allow restricted settings" (section 8).
- **Losing access is observable.** The app can check its own access and register for changes with `AppOpsManager.startWatchingMode()` ([AppOpsManager](https://developer.android.com/reference/android/app/AppOpsManager)). The Heartbeat can carry the state.

*Analysis:* the Alert fires on the install, so usage access is optional. It adds only "opened for 40 seconds" to the entry, at the cost of the most awkward setup step.

## 5. Staying alive and Heartbeats

### Foreground service

- **Type.** `specialUse` has no runtime prerequisite and covers cases the other types don't; Play reviews the reason given ([service types](https://developer.android.com/develop/background-work/services/fgs/service-types)). Time limits apply to `dataSync`, `mediaProcessing` and `shortService` ([timeouts](https://developer.android.com/develop/background-work/services/fgs/timeout)).
- **Starting from the background (Android 12+).** Allowed after boot, after an app update, on an exact alarm, on a high-priority push, or when battery optimisation is off for the app ([restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start)). Android 15 bars several types from starting at boot, but not `specialUse` ([Android 15 target changes](https://developer.android.com/about/versions/15/behavior-changes-15)).
- **The user can always stop it.** From Android 13, a Stop button in the notification drawer ends the whole app with no callback. Alarms and jobs still run, and the app can read the reason afterwards ([stopping](https://developer.android.com/develop/background-work/services/fgs/handle-user-stopping)). From Android 14 the notification can be swiped away without stopping the service ([Android 14 changes](https://developer.android.com/about/versions/14/behavior-changes-all)).

### Timers

| Mechanism | Limit |
|---|---|
| WorkManager | 15-minute minimum ([define work](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work)); doesn't run in Doze ([Doze](https://developer.android.com/training/monitoring-device-state/doze-standby)) |
| `setAndAllowWhileIdle()` and the exact version | Once per nine minutes per app in Doze ([Doze](https://developer.android.com/training/monitoring-device-state/doze-standby)) |
| Exact alarms | Permission off by default for new installs on Android 14+ ([alarms](https://developer.android.com/develop/background-work/services/alarms)) |
| Alarms with battery optimisation off | No timing limit in Doze ([AlarmManagerService 2848](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/apex/jobscheduler/service/java/com/android/server/alarm/AlarmManagerService.java#2848), AOSP) |
| Deep Doze without the exemption | Maintenance windows start an hour apart and stretch to six hours ([DeviceIdleController 1148](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/apex/jobscheduler/service/java/com/android/server/DeviceIdleController.java#1148), AOSP defaults) |
| High-priority push | Delivered in Doze, but may be demoted if messages don't show notifications, judged over 7 days ([FCM priority](https://firebase.google.com/docs/cloud-messaging/android-message-priority)) |

- **The exemption.** Exempt apps may use the network and hold partial wake locks in Doze. Google lists safety apps and task automation as acceptable reasons to ask for it directly ([Doze](https://developer.android.com/training/monitoring-device-state/doze-standby)).
- **Standby.** An app running a long foreground service stays in the "active" bucket, with minimal limits ([standby buckets](https://developer.android.com/topic/performance/appstandby)).

### Phone makers

- **Samsung:** unused apps are put to sleep after about 3 days and deep sleep after 16, and the user can list apps that never sleep. Since One UI 6, foreground services of apps targeting Android 14 are "guaranteed to work as intended" ([Samsung developers](https://developer.samsung.com/mobile/app-management.html)).
- **Pixel:** battery optimisation is on by default and can be changed per app; Adaptive Battery "may reduce performance and delay notifications" ([Pixel help](https://support.google.com/pixelphone/answer/7015477)).
- **Xiaomi:** no general page found. Its help for its own fitness app tells users to turn off Battery saver, choose "No restrictions", allow autostart and lock the app in the background ([Xiaomi support](https://www.mi.com/global/support/faq/details/KA-517222/)).

### A realistic interval

*Analysis, not sourced fact.*

- **Aim for a Heartbeat every 5 minutes**, with a foreground service and battery optimisation off as setup requirements. Send the exemption state in each Heartbeat, since losing it explains later silence.
- **Start the gap threshold well above 10 minutes**, around 30, and use Dashboard-Only Delivery until real phones have been measured. No source gives a false-silence rate, so how often a healthy Phone looks silent is **unconfirmed**.
- **Phones go quiet for ordinary reasons**: no signal, airplane mode, a flat battery. They need the same after-the-fact explanations as the Mac's Offline Gap. A local log written every few minutes, plus the boot time, would show whether Nightloch kept running.
- **Install Alerts don't depend on the interval.** They're sent when the install is seen.

## 6. Its own removal or disabling

| Event | What Nightloch can learn |
|---|---|
| Uninstalled | Nothing; the removed app doesn't get the broadcast ([Intent](https://developer.android.com/reference/android/content/Intent#ACTION_PACKAGE_REMOVED)) |
| Force-stopped | Nothing until reopened; then `wasForceStopped()` on Android 15+ ([ApplicationStartInfo](https://developer.android.com/reference/android/app/ApplicationStartInfo#wasForceStopped())) |
| Stopped from the notification drawer | The exit reason, when an alarm or job next runs it |
| "Pause app activity if unused" | No background work and no push after a few months without use; the app can check the setting ([hibernation](https://developer.android.com/topic/performance/app-hibernation)) |
| Usage access or battery exemption removed | Can be checked while running and sent in the next Heartbeat |

- **Push tokens as an uninstall hint.** FCM answers `UNREGISTERED` when a token is no longer valid, which "can happen if the user uninstalls the application" ([error codes](https://firebase.google.com/docs/cloud-messaging/error-codes)). Other causes exist, and tokens also expire after 270 inactive days ([tokens](https://firebase.google.com/docs/cloud-messaging/manage-tokens)). How soon it appears after an uninstall is **not documented**. It can support a Heartbeat Gap but not replace it.

### Device admin

- **What it adds.** The app is told when the user asks to turn admin off, can show a warning, and is called again before it takes effect ([DeviceAdminReceiver](https://developer.android.com/reference/android/app/admin/DeviceAdminReceiver)). Android won't uninstall an active admin app ([DeletePackageHelper 809](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/pm/DeletePackageHelper.java#809)), so turning it off comes first. That gives a moment to report.
- **Side effects (AOSP).** Settings greys out Force stop for active admins ([AppButtonsPreferenceController 567](https://android.googlesource.com/platform/packages/apps/Settings/+/refs/tags/android-17.0.0_r1/src/com/android/settings/applications/appinfo/AppButtonsPreferenceController.java#567)), and the app is exempt from standby buckets ([AppStandbyController 1471](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/apex/jobscheduler/service/java/com/android/server/usage/AppStandbyController.java#1471)).
- **Cost.** The user turns it on in Settings and can turn it off at any time. Sideloaded apps need "Allow restricted settings" first on Android 15+. Google has deprecated it for enterprise use ([deprecation](https://developers.google.com/android/work/device-admin-deprecation)). No removal for other uses was found.
- **It adds friction to uninstalling.** Whether that fits [ADR 0001](../adr/0001-report-only-silence-is-a-report.md) is a decision for the project.

### Device owner

A device owner can install, remove and restrict apps silently ([cookbook](https://developer.android.com/work/dpc/dedicated-devices/cookbook)). It can be set only before phone setup finishes, or over adb when the phone has no accounts or extra users ([DevicePolicyManagerService 16957](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/devicepolicy/java/com/android/server/devicepolicy/DevicePolicyManagerService.java#16957)). In practice an existing consumer phone would need a factory reset or all its accounts removed. That is far more control than reporting needs.

## 7. Other places an app can live

| Space | What a main-profile app can observe |
|---|---|
| **Work profile** | Launcher apps and install callbacks through `LauncherApps`, for enabled profiles in the same group (AOSP). Broadcasts and usage events are per user, so full detail needs a second copy of Nightloch inside. |
| **Private Space (Android 15+)** | Not its apps: only the default launcher, declaring a dedicated permission, can list them ([Android 15 changes](https://developer.android.com/about/versions/15/behavior-changes-all)). |
| **Secondary or guest user** | Nothing; it's a separate user outside the profile group ([multi-user](https://source.android.com/docs/devices/admin/multi-user)). |
| **Clone profile** | Exists in AOSP and is set up by phone makers ([multi-user](https://source.android.com/docs/devices/admin/multi-user)). Visibility from the main profile is **unconfirmed**. |
| **Samsung Secure Folder** | **Unconfirmed.** Samsung's [help page](https://www.samsung.com/us/support/answer/ANS10001401/) doesn't say what other apps can see. |

- **Whether Private Space exists may be observable.** Google says its existence can't always be hidden from "other apps which can detect the usage of private space" ([Private Space help](https://support.google.com/android/answer/15341885)). In AOSP, the call behind `UserManager.getUserProfiles()` doesn't leave out hidden profiles ([UserManagerService 1864](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/core/java/com/android/server/pm/UserManagerService.java#1864)), so an extra unnamed profile should appear. **Needs a real-phone check.**
- **For the Report:** installs outside the main profile are a Blind Spot. If the profile count proves readable, a change in it could be reported as a plain fact.

## 8. Distribution

### Developer verification

- **In force now** for installs from seven named stores, including Play and the Galaxy Store, in Brazil, Indonesia, Singapore and Thailand since 30 September 2026 ([overview](https://developer.android.com/developer-verification)). Installs from GitHub aren't affected yet.
- **Next.** The worldwide rollout starts in January 2027 with those seven stores and expands to "all installation sources". Google's store guide says protections "will be in effect for other stores by March 2027" and uses 1 March 2027 as its target ([distributor guide](https://developer.android.com/developer-verification/guides/distributor-resources)). The main page says only "2027". The date for direct downloads in each country is **unconfirmed**.

| Option | Cost and identity | Reach |
|---|---|---|
| Limited distribution | Free, no government ID; Google Account with 2-Step Verification and a payments profile with legal name and address | Up to 50 devices, each approved by its user through a QR code or link ([limited](https://developer.android.com/developer-verification/guides/limited-distribution)) |
| Full distribution | $25, photo ID and proof of address | Unlimited ([full](https://developer.android.com/developer-verification/guides/full-distribution), [fee](https://support.google.com/android-developer-console/answer/16561738)) |
| Unregistered | None | Each user goes through a one-time "advanced flow" with a 24-hour wait ([FAQ](https://developer.android.com/developer-verification/guides/faq)) |

A limited account can be upgraded to full, but not the reverse ([FAQ](https://developer.android.com/developer-verification/guides/faq)). Registration ties the package name to the signing key, so the key has to be chosen once and kept.

### What sideloading adds

- **Restricted settings.** The user opens App info and chooses "Allow restricted settings" ([Android help](https://support.google.com/android/answer/12623953)). AOSP's list includes usage access, device admin, accessibility and notification access on 15, 16 and 17 ([EnhancedConfirmationService 193](https://android.googlesource.com/platform/packages/modules/Permission/+/refs/tags/android-17.0.0_r1/service/java/com/android/ecm/EnhancedConfirmationService.java#193)). The list for Android 13 and 14 is **unconfirmed**. `QUERY_ALL_PACKAGES`, foreground services and the battery exemption aren't on it.
- **Play Protect.** In some countries it blocks internet downloads that declare SMS, notification-listener or accessibility permissions ([guidance](https://developers.google.com/android/play-protect/warning-dev-guidance)). Nightloch needs none of these. An unknown app may still prompt for a scan.
- **Advanced Protection (Android 16+)** blocks sideloaded installs and updates ([Android help](https://support.google.com/android/answer/16339980)). A Phone with it on couldn't install Nightloch from GitHub.

### Google Play

- **Monitoring policy.** Parental and enterprise apps "are the only acceptable monitoring apps". They can't track anyone else "(a spouse, for example) even with their knowledge and permission" ([stalkerware policy](https://support.google.com/googleplay/android-developer/answer/9888380)). A monitoring declaration has an "other" value that Google assesses for exemptions ([isMonitoringTool](https://support.google.com/googleplay/android-developer/answer/12955211)).
- **Precedent.** Google suspended Accountable2You on 21 September 2022, citing its malware policy, and the app returned on 11 March 2023 ([Accountable2You](https://accountable2you.com/android/play-store/)). Covenant Eyes reports the same removal date and a return on 1 March 2023 ([blog](https://www.covenanteyes.com/blog/hey-google-its-time-to-reinstate-covenant-eyes-in-the-play-store/), **snippet-only**). Ever Accountable is on Play today, so approval is possible.
- **Other hurdles.** `QUERY_ALL_PACKAGES` approval, a foreground-service declaration with a video ([policy](https://support.google.com/googleplay/android-developer/answer/13392821)), and for personal accounts created after 13 November 2023, 12 testers for 14 days before release ([testing](https://support.google.com/googleplay/android-developer/answer/14151465)).

*Analysis:* GitHub Releases matches [ADR 0007](../adr/0007-signed-installer-from-github-releases-no-auto-update.md). Start with a limited account, and move to a full one before 50 devices.

## 9. Checking another Monitor

- **Ever Accountable's package is `com.everaccountable.android`** ([Play listing](https://play.google.com/store/apps/details?id=com.everaccountable.android)).
- **Installed:** visible with `QUERY_ALL_PACKAGES`, or by naming the package in `<queries>`.
- **Accessibility service on:** `AccessibilityManager.getEnabledAccessibilityServiceList()` needs no permission, and Android 13+ can notify the app of changes ([AccessibilityManager](https://developer.android.com/reference/android/view/accessibility/AccessibilityManager)). In AOSP it lists services actually connected, so a crashed one drops out ([AccessibilityManagerService 1824](https://android.googlesource.com/platform/frameworks/base/+/refs/tags/android-17.0.0_r1/services/accessibility/java/com/android/server/accessibility/AccessibilityManagerService.java#1824)).
- **Device admin on:** `DevicePolicyManager.getActiveAdmins()` returns every active admin ([DevicePolicyManager](https://developer.android.com/reference/android/app/admin/DevicePolicyManager#getActiveAdmins())).
- **Not visible:** whether Ever Accountable is signed in, uploading or paused.
- **What Ever Accountable says about browsers.** Without accessibility it "cannot monitor many popular apps and web browsers" ([accessibility](https://everaccountable.com/accessibility/)). A 2013 post says unsupported browsers are flagged in the *weekly* report ([browser support](https://everaccountable.com/blog/browser-support/)). Tor on Android: **not documented**.
- **What it reports about itself.** The listing cites uninstall alerts through Device Administrator. A silent device is noted after 21 days ([inactivity](https://everaccountable.com/blog/device-inactivity-alerts/)).

## 10. Competitors on Android

| Product | Tells a partner about installs or uninstalls of other apps | Own removal |
|---|---|---|
| Ever Accountable | Not documented. It "reports information about your installed apps" to make reports clearer ([Play](https://play.google.com/store/apps/details?id=com.everaccountable.android)) | Email to partners ([accessibility](https://everaccountable.com/accessibility/)) |
| Accountable2You | Not documented. It collects "the apps installed on the Device" ([privacy](https://accountable2you.com/terms/privacy/)) | Partners notified ([Android](https://accountable2you.com/android/)) |
| Covenant Eyes | **Unconfirmed**; its pages couldn't be read | **Unconfirmed** |
| Canopy | Not documented on the [Ally page](https://canopy.us/ally/) | Not checked for Android |
| Truple | Not documented on the [features page](https://truple.io/features) | "Uninstall Alerts" |
| BlockerX | **Unconfirmed**; site unreachable | Uninstall protection, per [competitors.md](competitors.md) |
| Qustodio | Emails a parent when a child "uses a new app for the first time" ([blog](https://www.qustodio.com/en/blog/how-to-games-and-apps/)); uninstalls not documented | Not checked |

## Open items

### Check by hand on a real phone

Use an ordinary app as the test install. None of these needs a Tor app.

- [ ] `getChangedPackages()` still names an app after it's installed and removed.
- [ ] Time from install to `PACKAGE_ADDED` with the foreground service running, screen on and off.
- [ ] `PACKAGE_FULLY_REMOVED` starts Nightloch when it isn't running.
- [ ] Usage events vanish after an uninstall, and how quickly a session appears before one.
- [ ] Heartbeats over several nights on Pixel, Samsung and Xiaomi, with and without the battery exemption.
- [ ] The "Allow restricted settings" steps for a GitHub download on Android 13 to 17.
- [ ] Play Protect's response to the signed APK.
- [ ] How long FCM takes to return `UNREGISTERED` after Nightloch is removed.
- [ ] What `getUserProfiles()` returns on phones that have Private Space, Secure Folder or a clone profile.
- [ ] That the device admin callback leaves enough time to send a report.

### Couldn't be confirmed from here

- **Tor Project's GitLab, main site and blog were unreachable from this network**, and no workaround was tried. Still needed: Tor Browser 16's Android manifest, the default-browser issue, official certificate fingerprints, and the Tor VPN certificate.
- **Whether Play builds of the Tor apps use the certificates listed above.**
- **Covenant Eyes and BlockerX pages** refused or dropped the connection. Qustodio's help centre refused automated fetches.
- **When verification reaches direct downloads in each country.** Re-check Google's pages in January 2027.
- **Whether Play would accept an adult accountability app under "other".** Only a submission would answer this.
