# Zoom scopes for the Flute Gandharvas CRM

Add these to the **Server-to-Server OAuth app** in the Zoom Marketplace
(App → Scopes → Add scopes), on **both** Zoom accounts the CRM syncs from.

## Classic scopes

1. `user:read:admin`
2. `meeting:read:admin`
3. `report:read:admin`
4. `webinar:read:admin` ← new (webinar registrants are skipped today without it)

## Granular scopes (if the app uses those instead)

Check each spelling in the Marketplace's scope search before saving.

1. `user:read:list_users:admin`
2. `meeting:read:list_meetings:admin`
3. `meeting:read:meeting:admin`
4. `meeting:read:list_past_instances:admin`
5. `meeting:read:list_registrants:admin`
6. `report:read:meeting:admin`
7. `report:read:list_meeting_participants:admin`
8. `report:read:list_webinar_participants:admin`
9. `report:read:user:admin` (for "Get meeting reports", `GET /report/users/{id}/meetings`)
10. `webinar:read:list_registrants:admin` ← new

## What each one is for

| Zoom API the CRM calls | Classic scope |
|---|---|
| `GET /users` (the account's hosts) | `user:read:admin` |
| `GET /users/{id}/meetings`, `GET /meetings/{id}` | `meeting:read:admin` |
| `GET /past_meetings/{id}/instances` (every past class) | `meeting:read:admin` |
| `GET /meetings/{id}/registrants` | `meeting:read:admin` |
| `GET /report/meetings/{uuid}` and `/participants` (who joined and left) | `report:read:admin` |
| `GET /report/users/{id}/meetings` | `report:read:admin` |
| `GET /report/webinars/{uuid}/participants` | `report:read:admin` |
| `GET /webinars/{id}/registrants` (new) | `webinar:read:admin` |

## Not a scope: ask for the phone number at registration

None of the 2,658 registrations in the CRM has a phone number, because the
registration form doesn't ask for one. For each class meeting in Zoom:

1. Registration → Edit → Questions
2. Tick **Phone** and make it **Required**
3. Save

From the next sync the CRM matches people by phone automatically, which should
clear most of the people still in Setup › Check names.
