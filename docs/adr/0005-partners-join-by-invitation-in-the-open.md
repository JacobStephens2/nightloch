# Partners join by invitation, in the open

Partners used to be added only by a row written straight into the database. The Monitored User wants to add Partners from the Dashboard.

A Partner can mark Episodes as Talked About, which moves them out of "Needs a conversation". So a Partner the Monitored User controls, such as a second address of their own, could clear entries without any conversation. Adding a Partner has to be visible to the Partners already there.

We decided:

- Only the Monitored User can send an **Invitation**, from the Dashboard, with a name and an email address. Refused: their own address (including "+tag" and Gmail dot variants), any Partner's address, a removed Partner's address, and any Invitation while the Account has removed Partners and no active Partner to tell.
- The invitee becomes an active Partner only by accepting the emailed link (single use, 7 days). Opening the link shows a button; only pressing it accepts, so mail scanners can't.
- Every active Partner is emailed when an Invitation is sent and again when it's accepted, with the Monitored User copied. The notice goes first: if it can't be sent, the invitee isn't emailed and nobody is added. A failed acceptance leaves the link usable.
- When an Account has no Partners at all, the Monitored User can send an Invitation. The invitee still has to accept and receives the acceptance notice as the first Partner, with the Monitored User copied. An Enrollment Code requires an active Partner.
- The Dashboard lists every Partner and every pending Invitation, for Partners and the Monitored User alike.
- There is no way to remove a Partner from the Dashboard. Removing one still takes a change to the database.

## Considered Options

- **An existing Partner approves each Invitation.** Stronger, but it blocks a new Partner whenever the current one is slow to answer. Telling every Partner at both steps keeps a quiet addition visible, which is what ADR 0001 asks for.
- **Add the Partner at once, without acceptance.** Rejected: it would email Alerts to someone who never agreed to get them.

## Consequences

- Removing a Partner, or bringing a removed one back, still takes a change to the database.
- Every notice also appears in the Email History on the Dashboard, so a Partner can check what went out.
