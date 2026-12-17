# A signed installer from GitHub Releases, with no automatic updates

Installing used to mean cloning the repo and building from source with Apple's developer tools. That's fine for the developer, not for friends.

We decided to ship a signed and notarized installer under an Apple Developer ID. A script on the Operator's Mac builds, signs and notarizes it and publishes it as a GitHub Release, and nightloch.com links to the latest one. Without a Developer ID signature, macOS warns people off an app that asks for Full Disk Access and Screen Recording, and those permissions only survive updates when the signature is stable. Building on the Operator's Mac keeps the signing certificate off GitHub's servers, and a public, versioned Release lets anyone compare it with the source.

There are no automatic updates. The Dashboard says when an update is available, and the Monitored User runs the new installer. A root process that downloads and runs new code by itself would be a large security surface and would ask more trust of everyone. When a Heartbeat reports a change to a Mac's recorded Nightloch version, the Dashboard shows the Partners and Monitored User both versions and the time of the change. Version changes are shown only on the Dashboard.
