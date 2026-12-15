# Partners join by invitation, in the open

Partners used to be added only by a row written straight into the database. The Monitored User wants to add Partners from the Dashboard.

A Partner can mark Episodes as Talked About, which moves them out of "Needs a conversation". So a Partner the Monitored User controls, such as a second address of their own, could clear entries without any conversation. Adding a Partner has to be visible to the Partners already there.

We decided:

- Only the Monitored User can send an **Invitation**, from the Dashboard, with a name and an email address. Their own address and an existing Partner's are refused.
- The invitee becomes an active Partner only by accepting the emailed link (single use, 7 days). Opening the link shows a button; only pressing it accepts, so mail scanners can't.
- Every active Partner is emailed when an Invitation is sent and again when it's accepted, with the Monitored User copied.
- The Dashboard lists every Partner and every pending Invitation, for Partners and the Monitored User alike.
- There is no way to remove a Partner from the Dashboard. Removing one still takes a change to the database.

## Considered Options

- **An existing Partner approves each Invitation.** Stronger, but it blocks a new Partner whenever the current one is slow to answer. Telling every Partner at both steps keeps a quiet addition visible, which is what ADR 0001 asks for.
- **Add the Partner at once, without acceptance.** Rejected: it would email Alerts to someone who never agreed to get them.
