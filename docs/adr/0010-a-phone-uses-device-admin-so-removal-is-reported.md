# A Phone uses device admin so that removal is reported

An Android app gets no chance to report its own uninstall or force stop, so both look like silence. Heartbeat Gaps are on Dashboard-Only Delivery (ADR 0004), so removing Nightloch from a Phone would send no email at all. We decided that Nightloch asks to be a **device admin** app during setup. Android tells a device admin app when the Monitored User turns that off, and Nightloch emails Partners right then.

Device admin also gets in the way of removal: Android won't uninstall the app until device admin is turned off, and Settings greys out Force stop. That's a narrow exception to ADR 0001's rule against preventing anything. The Monitored User can still turn it off at any time without anyone's permission. Nightloch asks for no device admin powers, such as locking or wiping the Phone.

Whether the report always gets out before removal, and how Samsung handles the screens, still has to be checked on a real Phone. The platform facts are in [the research](../research/android-app-installs.md#6-its-own-removal-or-disabling).

## Considered Options

- **Rely on silence alone.** Rejected: a Phone goes quiet for ordinary reasons, so its Heartbeat Gaps aren't emailed yet, and one that is noticed later doesn't say why.
- **Use a push message to find out that the app is gone.** Rejected as the main signal: Google documents no timing for it, and other causes give the same answer.
- **Device owner.** Rejected: it needs a factory reset or every account removed from the Phone, and it's built for control, not reporting.

## Consequences

- Device admin being off is a state each Heartbeat carries, so turning it off while the Phone is offline is still reported later if Nightloch stays installed.
- Turning it off always emails. It isn't eligible for Dashboard-Only Delivery.
