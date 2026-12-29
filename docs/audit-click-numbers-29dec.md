# Click every number: audit, 29 Dec 2026

Laptop copy (:3077, data/pg-copy), local test admin. Every page in the menu opened in Chrome.
Rule (Sai): every number or bar opens the people behind it, in the same panel (`ceoOpen` -> `/api/ceo/people`).
A number that is not about people (money, ad spend, sync counts) opens its own breakdown instead.

Counted by script: visible numbers per page, and what a click on each one does.

| Page | Numbers | Open people / breakdown | Only jump to another page | Do nothing |
|---|---|---|---|---|
| Morning overview `#/ceo` | 25 | 1 | 16 | 8 |
| Marketing & spends `#/ceo/marketing` | 83 | 5 | 0 | 78 |
| Advertising manager `#/ceo/ads` | 36 | 36 (ads drill down) | 0 | 0 |
| ROAS simulator `#/ceo/simulator` | 8 | inputs | 0 | 2 |
| Masterclass Latest `#/ceo/masterclass` | 53 | 4 | 0 | 49 |
| Masterclass team view `#/masterclass` | 87 | 62 | 0 | 25 |
| Hackathon overview `#/overview` | 104 | 80 | 1 | 23 |
| Hackathon retention `#/journey` | 16 | 13 | 0 | 3 |
| Hackathon sessions / lists | 115 | 115 | 0 | 0 |
| Diamond growth `#/ceo/diamond` | 37 | 12 | 0 | 23 |
| Opportunity pipeline `#/ceo/opportunities` | 27 | 19 | 0 | 8 |
| Customers `#/learners` | 101 | 100 | 0 | 1 (page count, fine) |
| Email (Kit) `#/kit` | 17 | 12 | 3 | 2 |
| Settings `#/sync` | 22 | 5 | 0 | 17 (sync counts, fine) |

## To fix, in order

1. **Morning overview**: 16 cards only jump to a page. Each should open its people (or its money breakdown) right there.
   Not clickable: 30-day ROAS (India 0.88x, Intl 1.89x), Latest masterclass ROAS (0.08x, 1.24x),
   Straight W3 learning 55% (956 of 1,749), Side W10 learning 71% (343 of 481).
2. **Masterclass Latest**: By source table, every cell is dead (Registered, Missed, Came, Paid, Came %,
   Paid % of came, Sales value, Ad spend, ROAS, Cost per sign-up). Registered / Missed / Came / Paid should open
   `kind=mc` people for that source. Top cards Ad spend, Sales value, Cost per buyer / sign-up / person who came are dead.
3. **Marketing & spends**: Spend and leads table, Facebook vs YouTube table: all 78 cells dead.
   Leads open the lead people for that week and channel; Spend opens the ads breakdown.
4. **Diamond growth** and **Opportunity pipeline**: "Every showcase" Registered / Came / Show-up dead;
   "Who should be invited" / "Diamond seeding gap" Gap column and one row dead.
5. **Hackathon overview**: Learning -> Practice -> Q&A % (W2, W9) and "Who stayed, who left" Back / Kept / Change dead.
6. **Hackathon retention**: top 3 cards (1,781 came W1, 259 came W8, 165 still in W10) dead.
7. **Masterclass team view**: 25 cells in its tables dead.
8. **Kit**: 52% / 36% opened lines dead; 3 numbers only jump to a page.

Left alone on purpose: Settings sync counts, Customers page count, simulator inputs.

## Harsh's demo (flute-gandharvas-crm.zip, 26 Nov) vs ours
Every page and feature in his demo is in ours (Overview cards, flute cards, retention curve, new vs returning,
funnel, Needs attention, Sessions grid + table, session detail, Learners filters + heat strip + copy + CSV,
learner profile, 6 call lists, Review queue, Sync & Alerts, Settings rules + Zoom calendar + team roles).
His Overview has only 3 clickable things; ours already has more.
