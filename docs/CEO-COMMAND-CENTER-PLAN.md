# CEO Command Center — plan (28 Dec 2026)

Sources: Google Meet 28 Dec (Harsh, Kundan, Sai, Kiran), Harsh's reference site
fg-ceo-command-center-hd.stripylamb7.chatgpt.site (15 pages read in full), team WhatsApp
report + "FluteFingers <> Suyash" Daily Stats sheet shown at 37–39 min.

## What Harsh asked for (meeting)
- One place for the whole business; the team opens it every morning. Desk, dispatch, CRM
  all inside eventually ("one stop shop"), access per person.
- **Priority now:** the first screen (morning overview) + correct numbers + webinar data
  flowing in by itself within ~1 hour of the webinar (no manual team report).
- Avg value per Silver sale = **₹5,169** India (6,999 less tax and the free flute);
  International has its own number (ask).
- WhatsApp group joins per webinar = manual input by the team (counted from the group).
- Keep it flexible: next hackathon may run as webinar instead of meeting.
- Customer page is for callers: keep it, but phone numbers hidden later (MyOperator click-to-call — Kiran researching).
- Engagement distribution card on Hackathon: "we can get rid of this".
- Sai (Telugu): first screen must be what Harsh needs; sub-pages are for the team; per-person access.

## Reference site → our CRM (status after this work)
| # | Page (reference) | What it needs | Our status before | This round |
|---|---|---|---|---|
| 1 | Morning overview | Dec spend vs Nov, leads, blended CPL, 30-day ROAS; India + Intl box (MTD spend, leads, CPL, 30d ROAS, latest webinar attended/paid, show-up/paid %, pitch %, main ROAS); Hackathon box; GoSurila box; Diamond box; ROAS simulator button | missing | **BUILD** |
| 2 | Marketing & spends | 4 tiles; month table Spend/Leads/CPL/India CPL/Intl CPL; CPL trend graph; FB vs YT/Google per market per month | missing (data exists per day) | **BUILD** |
| 3 | Masterclass | Main webinar (4 tiles, source table with revenue/ad spend/ROAS/CPL, funnel, unit economics), Historical table (Reg, CPL, WA, Att, cost/att, pitch, offer, paid), 30-day ROAS, Attention (45+ left before pitch, 60+ not bought, concurrency), Repeat webinar | mostly exists | **ADD** latest-webinar view, history table, WhatsApp input, 60+ not bought list |
| 4 | Diamond growth | showcase reg/show/pitch/paid; seeding by sessions 1–5/6–10/11–15/16+ | no showcase data | placeholder + seeding table from Hackathon data (no Diamond list yet) |
| 5 | Hackathon | current week per call, % of W1, avg min, cohort table, recover consistent learners | mostly exists | link from overview; recovery list later |
| 6 | GoSurila | users by plan, MAU, DAU, evaluations, month vs month, channel split, core users | partial | overview box from cache; rest later |
| 7 | Opportunity pipeline | ≥60 min / <60 / ≥60 not paid / missed all | lists exist | ≥60 not paid list |
| 8 | ROAS simulator | what-if from latest webinar baseline | missing | **BUILD** (no data writes) |
| 9 | Advertising manager | account → campaign → ad set → ad drill-down | Meta data stored per ad | later (next round) |
| 10 | Creative engine | link to Ad Studio | — | menu link when Harsh gives URL |
| 11–13 | Dispatch / Finance / Support | no data sources yet | Coming soon | stay Coming soon; need tools' access |
| 14 | Admin & permissions | role × page matrix | 3 roles | later (next round) |

## Rules for the numbers (from the brief + our past decisions)
- CPL = ad spend ÷ leads (weighted, never average of CPLs). Blended = India + Intl together.
- Leads = sign-ups in our lead sheets by sign-up day (India 11 am + Intl); FB = Facebook/Instagram platform, YT = Google/YouTube.
- Spend = Meta API (per account: International account = Intl) + Google Ads sheet (GA Sheet = India, GA-int = Intl).
- MTD compares with the **same days of last month** and also shows full last month.
- ROAS 30 days = existing Ads money rule (each sale → latest masterclass in the 7 days before it; India 11 am + 8 pm share spend, counted once).
- Latest webinar = last finished India Sunday 11 am (+ its 8 pm shown apart) and last Intl Saturday.
- Missing data shows "—", never 0. Every number opens the people behind it where people exist.
- IST dates.

## To do (in order)
1. Server `/api/ceo` — month spend/leads/CPL by market & platform, MTD vs same days last month, 30-day ROAS, latest webinar per market, hackathon + GoSurila summary. Tests.
2. CEO "Morning overview" page (default for Admin), clickable boxes → drill-down pages.
3. Marketing & spends page (month table, CPL graph, FB vs YT table).
4. Masterclass: latest webinar view (source table with revenue / spend / ROAS / CPL, funnel, unit economics) + history table + WhatsApp joins input (Admin) + "60+ min, not bought" list.
5. ROAS simulator page (₹5,169 default India, editable Intl).
6. Diamond growth page: seeding table from Hackathon attendance (≥60 min, last 3 months); showcase numbers "—" until data.
7. Coming-soon pages for Ads manager / Creative / Dispatch / Finance / Support / Access.
8. Audit: recompute every overview number from raw tables with separate code; compare against
   Harsh's sheet values on his site (Sep–Dec spend/leads per FB/YT, 20 Dec webinar).
9. Tests (business rules) + full suite; RAM watched throughout.

## Needs Sai / Harsh
- OK to pull fresh Meta / Google sheet / Razorpay / Cashfree / Zoom data into the laptop copy (read-only API reads) — laptop copy stops ~23 Dec.
- International average Silver value (Harsh: "separate number").
- Diamond member list + showcase registrations (where?), WhatsApp count entry — who types it.
- Creative engine (Ad Studio) URL; desk / dispatch tool access for later.

## Status 28 Dec (laptop only, nothing pushed)
Done:
1. Suyash's "Daily Stats" tabs are read with the Google spend tabs (same read, no extra call) into `mc_daily_stats`:
   leads per day per platform. Each read checks the days add up to the sheet's own month rows (31 + 10 months agree).
2. `server/ceo.js` + `/api/ceo/*`: overview, marketing, masterclass (latest + history + 8 pm repeat + attention),
   Diamond (showcases + seeding bands), opportunities, ads manager (account → campaign → ad set → ad), settings,
   WhatsApp joins, people behind every number (Admin).
3. Pages: CEO menu (11 pages + Admin & access); the morning overview is the first screen for Admin and Viewer.
4. Per-person page access (`server/access.js`): the role is the most a person sees, an Admin narrows it per person; the
   server enforces it on the CEO pages, Masterclass, Kit, GoSurila and Customers.
5. "After the webinar" pull: `/api/cron/masterclass-after` (hourly) runs the masterclass job once a masterclass is over
   and not pulled yet. **To work on agent37 it needs an hourly cron calling it** (deploy step, not done).
6. Hackathon engagement distribution card off (Harsh). W2 return + last W7 counted like the W3 card.
7. Fix: 26 Dec International started an hour early (class start = Zoom open + 15 min for a moved slot).
8. Tests: `test/ceo.test.js` (22) + Daily Stats parser (3) + class start (1); 918/918. Audit `scripts/ceo-audit.mjs`:
   67/67 (own SQL, every box = its list, Harsh's Sep–Nov months and Hackathon numbers to the unit).

Open (needs Harsh / Sai):
- Paid per masterclass: ours 264 for 20 Dec (registered + bought in 7 days, customers left out) vs team report 309.
- Facebook spend per webinar: ours = Meta's own numbers for the 7 days to the class; team report differs (window?).
- International value per sale: ₹18,445 taken from Harsh's site; confirm.
- Diamond bought: no dated Diamond payments in any source we read (TagMango gives one date per person) → "—".
- Diamond showcase = Zoom names "diamond showcase | flute command journey" (setting) — confirm Flute Command Journey.
- GoSurila evaluations: ours ~900 a day vs Harsh's 2,897 (he may count every attempt row).
- Dispatch / Finance / Support: no data source yet (pages say so, no numbers).
- Google Ads campaigns need Google Ads API access (only daily totals from the sheet now).
