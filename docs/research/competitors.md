# Competitors: accountability software on macOS

Research date: 2026-12-15. What it says about Nightloch was updated 2026-12-23, after the hosted service and the Android app. Method: vendor product, pricing, help-center and app-store pages only, plus `gh` for open-source repos. Help-center pages that refuse automated fetches (Covenant Eyes, Ever Accountable) are cited from the search snippet and marked **snippet-only**. Where a vendor page is silent, this file says **not documented**. Capability detail from October is in [existing-solutions.md](existing-solutions.md); this file adds pricing and re-checks the claims that matter.

## Summary

- **No vendor documents Tor detection on macOS.** None of the six products says anything about Tor on its own pages. VPN handling is documented only for iPhone/iPad (Covenant Eyes) or as a compatibility note (Canopy).
- **No vendor documents detecting windows hidden from screen capture or copy-protected video.** The nearest is Covenant Eyes telling Allies when private browsing is used.
- **Tamper alerts are common; silence alerts are weak.** Uninstall alerts are standard. Covenant Eyes alone documents a Mac event for losing Screen Recording permission. Ever Accountable flags a quiet device only after 21 days.
- **Prices for adult self-accountability cluster around $11–20/month or $110–210/year**, with lifetime options from $199 (BlockerX) to $950 (Covenant Eyes).
- **Everything is closed source and vendor-hosted.** No maintained open-source macOS accountability tool turned up.

## Products

### Ever Accountable

- **macOS monitoring:** browser activity on a weekly report, "only on the most popular browsers on Mac including Safari, Firefox, and Chrome", plus periodic screenshots on macOS 10.15+ once Screen Recording is granted ([Mac guide](https://everaccountable.com/blog/users-guide-to-accountability-on-macos-with-ever-accountable), [screenshots](https://everaccountable.com/blog/screenshots-for-mac/)).
- **Tor / VPN / proxy:** Tor not documented. A help article says sharing "works just fine with VPNs" ([VPN article](https://support.everaccountable.com/hc/en-us/articles/360013438052-Does-Ever-Accountable-Work-with-VPN-Virtual-Private-Network), snippet-only).
- **Hidden windows / incognito:** not documented. The plans page says tricks "like clearing the browser history simply won't work" ([plans](https://everaccountable.com/plans/)).
- **Tamper:** "instant alerts for any uninstall attempts" ([plans](https://everaccountable.com/plans/)). Inactivity notice appears inside the report after a device "has not contacted the server for more than 21 days (or 8 days if using iOS)" ([inactivity](https://everaccountable.com/blog/device-inactivity-alerts/)). Loss of Screen Recording permission: not documented.
- **Price:** $14.99/month, $129/year, or $799 lifetime; one reporting user, unlimited devices and partners ([plans](https://everaccountable.com/plans/)).
- **Model:** closed, hosted. No public API ([partnerships](https://everaccountable.com/partnerships/)).

### Covenant Eyes (Victory / Victory Shield)

- **macOS monitoring:** Victory Shield "runs in the background and takes screenshots of the device activity"; Mac 12+, with explicit-domain blocking ([how it works](https://www.covenanteyes.com/victory/how-it-works/), [pricing](https://www.covenanteyes.com/pricing/)).
- **Tor / VPN / proxy:** Tor not documented. "VPN Turned Off/On" events exist for the Victory Shield VPN **on iPhone and iPad** ([VPN event](https://support.covenanteyes.com/hc/en-us/articles/29098742991899), snippet-only). Mac: not documented.
- **Hidden windows / incognito:** "Victory cannot take screenshots when incognito mode or private browsing is enabled" but "will notify allies if incognito or private browsing is used" ([how it works](https://www.covenanteyes.com/victory/how-it-works/)). Capture-excluded windows and protected video: not documented.
- **Tamper:** Mac uninstall needs an Uninstall Code generated in Victory, and uninstalls are recorded so Allies know the device is unmonitored ([Mac uninstall](https://support.covenanteyes.com/hc/en-us/articles/12620639645851), [uninstall event](https://support.covenanteyes.com/hc/en-us/articles/13060864751259), snippet-only). A Mac-only "Service Interruption" event appears when macOS updates or the member disables Screen Recording for Victory Shield ([service interruption](https://support.covenanteyes.com/hc/en-us/articles/11988134718235), snippet-only). Device-offline alert: not documented.
- **Price:** $19/month, $209/year, or $950 lifetime; unlimited devices for up to 10 family members ([pricing](https://www.covenanteyes.com/pricing/)).
- **Model:** closed, hosted.

### Accountable2You

- **macOS monitoring:** "records program usage and internet activity", rated green/yellow/red ([Mac](https://www.accountable2you.com/mac/)); "reports digital activity without capturing screenshots" and reports browsing "even in Incognito mode" ([pricing](https://www.accountable2you.com/pricing/)).
- **Tor / VPN / proxy:** not documented for Mac. The VPN articles found cover iOS hotspot traffic only ([hotspot](https://support.accountable2you.com/article/791-faq-does-the-vpn-monitor-my-hotspot-traffic)).
- **Hidden windows:** not applicable (no screenshots); not documented.
- **Tamper:** "Any attempt to uninstall or disable the accountability software is recorded, and accountability partners are notified" ([Mac](https://www.accountable2you.com/mac/)); partners get an email with the reason typed at uninstall ([uninstall KB](https://support.accountable2you.com/article/775-uninstall-accountable2you-for-apple-mac)). It "does not prevent the app from being removed or disabled" ([pricing](https://www.accountable2you.com/pricing/)). Device-offline alert: not documented.
- **Price:** Personal $11/month or $121/year (6 installs); Family $16/month or $176/year (20 installs) ([pricing](https://www.accountable2you.com/pricing/)).
- **Model:** closed, hosted.

### Canopy

- **macOS monitoring:** filtering (macOS 10.13+), no screenshot accountability by design ([FAQ](https://canopy.us/internet-safety-faq/), [press release](https://canopy.us/news/press-release-accountability/)).
- **Tor / VPN / proxy:** "Canopy blocks certain ones by default" for incompatible secure browsers; "may not be compatible with other apps that use VPNs" ([FAQ](https://canopy.us/internet-safety-faq/)). Detection or partner alerts: not documented.
- **Hidden windows:** not applicable; not documented.
- **Tamper:** on Mac, Removal Prevention rather than alerts; Removal Alerts are documented for iPhone/iPad ([comparison](https://support.canopy.us/portal/en/kb/articles/comparison-of-ios-removal-alerts-and-removal-prevention)). The adult Ally page lists "Works on iOS + Android" and does not mention Mac ([Ally](https://canopy.us/ally/)).
- **Price:** annual only: $8.33/month (1 device), $9.99 (3), $12.50 (up to 10) ([pricing](https://canopy.us/pricing/)).
- **Model:** closed, hosted.

### Truple / Best Accountability

- **macOS monitoring:** random screenshots, average interval 30 seconds to 5 minutes ([Best Accountability](https://bestaccountability.com)). Truple "is evolving into two dedicated apps": ScreenKin for parents, Best Accountability for adults ([features](https://truple.io/features)).
- **Tor / VPN / proxy:** not documented. The site says filters can be bypassed with VPNs and proxies, while screenshots capture whatever is open ([Best Accountability](https://bestaccountability.com)).
- **Hidden windows / incognito:** not documented.
- **Tamper:** macOS feature list includes "Immediate Tamper Alerts", "Uninstall Alerts" and "Missing Event Notifications" ([features](https://truple.io/features)). Disabling or uninstalling alerts chosen partners ([Best Accountability](https://bestaccountability.com)). Who receives missing-event notices, and how fast: not documented.
- **Price:** Best Accountability $20/month or $200/year, 20 devices, up to 5 report recipients ([site](https://bestaccountability.com)); Truple $16/month or $160/year, 15 devices ([Truple](https://truple.io/)).
- **Model:** closed, hosted.

### BlockerX

- **macOS monitoring:** blocking of adult content and other categories, a "strict mode" to "prevent bypassing the blocker", and "daily reports" ([macOS](https://blockerx.net/macos)).
- **Tor / VPN / proxy, hidden windows, incognito:** not documented.
- **Tamper:** uninstall notifications documented for iOS, uninstall protection for Android; macOS not documented ([home](https://blockerx.net/)).
- **Price:** $109.92/year or $199.97 lifetime; accountability partner included in both ([home](https://blockerx.net/)).
- **Model:** closed, hosted.

### Excluded or minor

- **Qustodio, Bark:** parental-control products whose peer is a parent, and Qustodio tells families to make the child a non-admin account ([existing-solutions.md](existing-solutions.md)). Not adult self-accountability; not covered further.
- **X3watch:** resells Ever Accountable ([existing-solutions.md](existing-solutions.md)).
- **Open source:** no maintained macOS accountability-partner tool found. [Willpower](https://github.com/raviriley/Willpower) (GPL-3.0) is a self-blocker with no partner reporting.

## Comparison table

| Product | Mac monitoring | Tor | VPN / proxy | Hidden windows, protected video | Incognito | Tamper alerts (Mac) | Silence alert | Price (adult, 1 person) | Source / hosting |
|---|---|---|---|---|---|---|---|---|---|
| Ever Accountable | Browser log + screenshots | Not documented | "Works fine with VPNs" | Not documented | Not documented | Uninstall | In report after 21 days | $14.99/mo, $129/yr, $799 life | Closed, hosted |
| Covenant Eyes | Screenshots + domain block | Not documented | iOS VPN-off event only | Not documented | Ally notified | Uninstall code + event; Screen Recording loss | Not documented | $19/mo, $209/yr, $950 life | Closed, hosted |
| Accountable2You | Browsing + app log, no screenshots | Not documented | Not documented (Mac) | N/A | Logged | Uninstall/disable email | Not documented | $11/mo, $121/yr | Closed, hosted |
| Canopy | Filtering, no screenshots | Not documented | Blocks some browsers | N/A | Not documented | Removal prevention, not alerts | Not documented | From $8.33/mo (annual) | Closed, hosted |
| Best Accountability / Truple | Random screenshots | Not documented | Not documented | Not documented | Not documented | Tamper + uninstall | "Missing Event Notifications" (details not documented) | $20/mo, $200/yr | Closed, hosted |
| BlockerX | Blocking + daily reports | Not documented | Not documented | Not documented | Not documented | Not documented | Not documented | $109.92/yr, $199.97 life | Closed, hosted |
| **Nightloch** | No capture; detects evasion | Process + relay connections | Not covered | Detected | Not covered | Monitor stopped, Screen Recording lost, SIP off, uninstall | Heartbeat Gap + Partner Watchdog | Free | Public code, hosted (invitation only) |

## Gap Nightloch fills (or doesn't)

*Analysis, not sourced fact.*

- **Fills:** Tor detection, Capture-Hidden Content detection, and a fast, explained silence alert are each documented by **none** of the six vendors. A Partner-owned Watchdog has no counterpart; every vendor's silence handling, where it exists, runs on the vendor's own server.
- **Partly overlaps:** Covenant Eyes' Service Interruption event already reports losing Screen Recording on Mac, and every vendor reports its own uninstall. Nightloch's distinct value is watching *another* vendor's monitor (Ever Accountable) from outside it.
- **Doesn't fill:** Nightloch captures nothing and filters nothing. It covers Macs and Android Phones, but not iPhones, iPads or Windows. On a Phone it reports apps installed and removed, not what is done in them ([android-app-installs.md](android-app-installs.md)). It doesn't cover VPNs or private browsing, which Covenant Eyes (incognito) and filters partly do. It is a companion to a screenshot or filter tool, not a replacement.

## Implications for pricing and distribution

*Analysis, not sourced fact.*

- **Position as an add-on, not a rival.** Buyers already pay $110–210/year for a primary tool. Asking them to drop it would mean matching screenshots and every platform; asking them to add a free companion that closes the Mac's known blind spots does not.
- **Free, with public code, is a real differentiator.** Every competitor is closed and vendor-hosted. Inspectable code and a Watchdog the Partner owns are trust arguments no vendor can make.
- **Access by request is the main barrier.** Competitors sell "install and invite a partner" in minutes. Nightloch is now hosted, but the Operator approves each Account ([ADR 0006](../adr/0006-a-hosted-service-for-people-the-operator-knows.md)). If charged, roughly $3–5/month would sit well below the primary tools it complements.
- **Distribution through partners of the primary tools is plausible but unproven.** Ever Accountable offers custom integrations only as a business arrangement ([partnerships](https://everaccountable.com/partnerships/)). Recovery groups, counselors and accountability-partner communities are the more direct channel.
- **On the Mac, a Developer ID-signed installer outside the App Store** fits the root daemon and Full Disk Access it needs; App Store distribution is unlikely to be workable.
