# Macs join and Accounts leave in the open

Once there are Accounts, a Monitored User could quietly add a Mac or delete everything. Following ADR 0002 (protect against impulse, not determined forgery) and ADR 0005 (changes happen where Partners can see them):

- A Mac joins an Account only with a one-time **Enrollment Code** from that Account's Dashboard, gets its own signing key, and every Partner is emailed when it's added.
- Deleting an Account or removing a Mac starts a 7-day **Departure**. Partners are told at once, the Mac keeps reporting, and the Monitored User can cancel. Only after 7 days is the Mac removed or the Account's data deleted.

An instant delete would be exactly the impulsive way out. The delay doesn't stop anyone leaving; it stops them leaving quietly.
