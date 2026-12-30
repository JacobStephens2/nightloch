# A Phone reports every App Change, and the server judges which ones email

An Android phone can get a new browser in seconds, before any other Monitor reacts to it. We decided to add a **Phone** as a second kind of **Device**. It reports every **App Change**, Partners see each one by name on the Dashboard, and installing a **Watched App** sends an Alert. ADR 0001 applies unchanged: Nightloch reports the install and never blocks it.

ADR 0010 covers how a Phone reports its own removal, and ADR 0011 how the app is distributed.

- **No App Change can be hidden from Partners.** The list also shows health, banking and dating apps, so setup says so plainly before the Monitored User agrees to it.
- **The Phone sends facts and the server judges them.** The Phone reports an app's name, package, install source and whether it opens web links. The server decides whether it's a Watched App. Android has no browser category to rely on, so the rule will need correcting, and this way it can be corrected without updating the Phone. The list is part of the server settings, so changing it emails Partners.
- **Every observed install of a Watched App emails**, with no Dashboard-Only period (ADR 0004). Installing the same app again within 30 minutes opens a new Episode because each install is a separate decision.
- **An inferred install emails only for a named Watched App.** If Android lists a changed package that was absent from both installed-app lists, the Phone can report that it was installed and removed while Nightloch wasn't running. A change already accounted for by an app-list comparison, a live broadcast, or the Enrollment baseline isn't evidence of an install. Android's cursor starts over at reboot. For a recovered package, the Phone sends only the package name and marks the install inferred. The Worker uses the named list because the Phone has no web filters for that app. Other names still appear on the Dashboard. The Alert and Dashboard mark the install as inferred and its exact time as unknown. Several install and removal cycles can produce one recovery and one Alert.
- **The Episode ends when the app is removed or after 30 minutes**, whichever comes first, so a Partner can mark it Talked About even if the app was kept. A later removal is added to the same entry without another email. An inferred install opens an already finished Episode because the app was gone when the Phone recovered its name.
- **Apps already on the Phone are not listed when it's added**, except Watched Apps, which are named in the email that tells Partners about the new Phone.
- **Enrollment, Departures and retention follow the Mac's rules** (ADR 0008). The weekly Report names Watched App installs and only counts other App Changes, so the full list stays out of inboxes.

## Considered Options

- **Let the Monitored User hide chosen apps from Partners.** Rejected: it would be the first place to put something they didn't want seen.
- **Report only browsers.** Rejected: whatever the rule misses would leave no trace. With every App Change recorded, a missed browser still shows on the Dashboard.
- **Email about VPNs, app stores and app cloners too.** Rejected: they have ordinary uses, and Partners who get Alerts about them would learn to ignore Alerts. They appear as App Changes.
- **Let the Phone decide what's a Watched App.** Rejected: every correction would need a new version installed on each Phone, and the list could change without Partners knowing.
