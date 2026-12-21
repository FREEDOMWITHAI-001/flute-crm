# Send email from the CRM (through Kit) — design

Date: 21 Dec 2026 · Asked by: Sai · Status: waiting for Sai's OK · Laptop only until Sai says push

## What Sai asked
"How to send emails from our CRM … anywhere opened in Hackathon, GoSurila and Masterclass, and a tab in Kit."
Answers given: the CRM sends and Kit delivers · admins **and** callers can send · **everyone** in the list gets it
(people not in Kit are added to Kit) · write a new email **or** start from an existing Kit email · pick **a bunch or a
single person**.

## Where
- A **Send email** button on every people list: Hackathon Call list, Customers, GoSurila "People to help",
  Masterclass Lists, Kit People. It takes the list as filtered on screen, or only the ticked rows (one or many).
- Every row gets a tick box; a person's page (journey / learner page) gets its own **Send email** button (one person).
- Kit gets a **Send** tab: write to a Kit tag, and the history of every email sent from the CRM.

## The send panel (one component, same everywhere)
1. **To:** "N people" · "M are not in Kit yet — they'll be added to Kit" · "K have unsubscribed / bounced — Kit won't
   send to them".
2. **Email:** *Write new* (subject + text; `{name}` → their first name) or *Start from a Kit email* (pick a past
   one-off email; its subject and content load and can be edited).
3. **Preview** → **Send a test to me** → **Send to N people** (confirm box shows the number).

## What the CRM does in Kit (in this order)
1. Adds people who are not in Kit (email + first name) — `POST /v4/subscribers`.
2. Creates a tag for this send, e.g. `CRM · Missed 20 Dec · 21 Dec 18:40 · Sai`, and adds exactly these people to it.
3. Creates the email in Kit for that tag and asks Kit to send it now (`POST /v4/broadcasts`, subscriber filter = that tag).
4. Logs the send in the CRM (`crm_email_sends`: who, when, which list, how many, tag id, Kit email id, status).
The email then shows in each person's journey after the next Kit read (already built: `kit_sent`).

## Safety
- **Test mode by default**: until `KIT_SEND_LIVE=1` is set on the server, only *Send a test to me* works; the main
  button says live sending is off. Same rule as WhatsApp.
- Admins see it everywhere; callers only on lists they can open.
- Warning if the same list got an email with the same subject in the last 24 hours.
- Unsubscribed / bounced people are never re-added or re-subscribed.

## Not in scope
Automatic series emails, replies, editing Kit's own automations.

## Checks
- Tests with a fake Kit (no real sends): order of calls, tag = exactly the chosen people, test mode blocks the real send,
  callers limited to their lists, duplicate warning.
- One harmless write check on the real Kit key (create and delete a test tag) before anything else, with Sai's OK.
