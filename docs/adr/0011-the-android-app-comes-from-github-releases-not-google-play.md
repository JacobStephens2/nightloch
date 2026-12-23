# The Android app comes from GitHub Releases, not Google Play

Google Play accepts only parental and enterprise monitoring apps, and rules out tracking other adults "even with their knowledge and permission" ([policy](https://support.google.com/googleplay/android-developer/answer/9888380)). Nightloch is for adults who choose accountability for themselves. We decided to publish a signed APK as a GitHub Release, as the Mac installer is (ADR 0007): public, comparable with the source, and updated by the Monitored User, not automatically.

During 2027 Android starts requiring apps from every source to come from a registered developer. The Operator registers `com.nightloch.android` and its signing key in the Play Console developer account they already have, which registers package names for apps outside Play too.

## Considered Options

- **Google Play.** Rejected for now: approval is uncertain, seeing every App Change needs a permission Play grants for a short list of uses, and Google has suspended other accountability apps before reinstating them. A listing could also be withdrawn while people rely on it.
- **Publish without registering.** Rejected: in 2027 each person installing would have to go through a one-time process with a 24-hour wait.

## Consequences

- The package name and signing key can't change without everyone reinstalling, so the key has to be backed up somewhere other than the Operator's Mac.
- Android has a "restricted settings" step for apps from outside a store, and setup has to walk people through it before device admin can be turned on.
- `scripts/release-android.sh` publishes the signed APK as `android-vX.Y.Z` and never marks it as the repo's latest Release. Mac Releases use `vX.Y.Z` and continue to be marked as the latest. The script holds the permanent key's certificate fingerprint and refuses to publish an APK signed by any other key.
- The Worker checks published Releases hourly and ignores drafts and prereleases. It uses the newest Android Release with an uploaded APK for Phones. For Macs, it uses the repo's latest Release if it has the Mac installer and otherwise uses the newest Mac Release with an installer. nightloch.com links directly to `Nightloch.pkg` on the selected Mac tag.
