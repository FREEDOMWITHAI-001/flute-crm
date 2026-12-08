// What the chatbot knows about the app: every page, tab and rule, in the app's own words (from public/index.html).
// Sections are also served one at a time by the app_help tool.

export const HELP_SECTIONS = {
  basics: `BASICS
- The app is the Flute Gandharvas Hackathon attendance CRM. Attendance comes from Zoom; paid learners come from TagMango.
- Each batch runs 7 teaching weeks. A group does Straight Flute in its first batch (weeks 1–7) and Side Flute in the next batch (weeks 8–14). So in any batch, Straight Flute = the group that started in this batch and Side Flute = the group that started one batch earlier. Side Flute's paid learners are that whole Straight paid group (also those who never came to a Side session, shown as "Paid, never came"), except people who restarted Straight Flute in this batch: they are counted in Straight only. Straight and Side are never added into one percentage.
- Sessions: Sunday Learning (the main class), Tuesday Practice and Thursday Q&A.
- Came / attended = 1+ minute in a session (Harsh's rule; Setup › Rules can change it). Rejoins in the same session are added together.
- Retention (one rule everywhere): of the paid learners who came in the flute's first week (week 1 Straight, week 8 Side; any session), how many came in the latest week. "Sunday only" is shown as a second line. Paid, never came = never joined a class in the flute so far. Finished = came in the flute's last week (7 or 14).
- Graphs (2 Dec): the paid learners are 100%; each week shows what % of them came (any session). "% of paid" is a different number from retention.
- Matching: a Zoom person counts as a paid learner by email, a fixed email typo, phone, a full name only one learner has, an email 80%+ the same as exactly one learner's email, or a name and email letters both 80%+ the same with the same first name (if two learners fit: the same phone or a clearly better match) (Zoom gives no phone, so phone rarely helps here; weaker name + email look-alikes show as "Likely match" in Check names for a person to confirm) (Setup → Check names lists those; "Not this person" undoes one).
- Repeat = came to the Straight Flute of an earlier batch before.
- Paid = matched to a TagMango learner who is not refunded. Refunded learners and do-not-contact people are left out of counts and call lists.
- A session with no Zoom report is never counted as a miss. Break weeks (e.g. Diwali) are skipped.
- Left menu: Hackathon with three views — Both flutes, Straight Flute and Side Flute — then Customers (every paid learner). Other modules (Learning, Shop, Money, Marketing, Support, Office) are faded and marked Coming soon; they can't be opened yet.
- Pick the batch at the top of the page. Hackathon tabs: Overview, Call list, Sessions, Retention, Showcase invites, Setup. Region filter: India / Overseas.`,

  overview: `OVERVIEW (tab "Overview")
- Who is coming, who has stopped, and who to call. Updated from Zoom after every session.
- Top: "Today's calls", one number per call list 1–5 (the same count as the Call list badge). Then one card per flute (paid, came in week 1, came on Sunday, still coming since week 1, paid never came, finished, priority calls, to call), the "Who came each week (% of paid learners)" graph, the Calls strip (this week, reached, will rejoin, came back on Sunday, top reasons), Next level (finished, interested; "bought next level" is not in the CRM yet), and the 14-week journey funnel.
- Choose Both flutes, Straight Flute or Side Flute in the left menu; Region (India / Overseas) at the top. Admin and Viewer can see it.`,

  calls: `CALL LIST (tab "Call list", groups on the left)
- Seven call lists, each learner on one list only, called in this order ("came" in a week = 1+ min in any session, Setup › Rules):
  1 Missed last week: came the week before last, missed the latest week. Call within 48 hours.
  2 Stopped after 3+ weeks: came 3+ weeks, then missed the last 2+ weeks. Within 3 days.
  3a Paid, never came: never joined any class, in this batch or an earlier one. Check they have the Zoom link. Newest payment first.
  3b Came before, skipped this batch: came to Straight Flute classes in an earlier batch, not in a class of this flute this batch yet. Ask what stopped them this time. Newest payment first.
  4 Left class early: joined a class (Sun, Tue or Thu) in the latest week, left in the middle and did not join it again; only if they left 30+ minutes before the end (Setup › Rules); leaving later than that doesn't count. Same day or the next day.
  5 Stopped after 1–2 weeks: came 1–2 weeks, then missed 2+ weeks. Weekly, lower priority.
  6 Paid late: move to next batch: paid after the first Sunday and came 0–1 week. Offer the next batch from week 1.
  7 Coming every week: regular and still coming. Showcase invite and next level.
- Lists 1–5 are today's calls (the Overview headline counts them). The menu starts with "Priority calls: call first" = 1 Missed last week, 2 Stopped after 3+ weeks, 3a Paid, never came, 3b Came before, skipped this batch and 4 Left class early; then "Also call today" = 5. "Start calling" goes through follow-ups due, then lists 1–5 in order, up to 40 calls a day per caller. Two no-answers in 5 days = rest for the week; three no-answers in total = send a message instead.
- Also: "Diamond Showcase", "Active only" (any session in the last 14 days, all batches), "Attended but not paid" (Zoom people who came but match no paid learner).
- Excluded — "Do-not-contact": always left out of every list.
- Each list shows "How this list is built" (3 bullets) and "What this tells you". "Exact rule" has the full rule.
- Follow-ups due today or overdue show at the top. A person calls; nothing is sent automatically.
- Admin and Team member can see it.`,

  logcall: `LOG A CALL / LEAD JOURNEY
- On the Call list or a learner's page, click "Log call". Pick the outcome: Reached – will rejoin, Reached – call back later, Reached – not continuing, No answer, Wrong or invalid number, Asked not to be called. Optional reason (Busy / schedule clash, Health or personal, Zoom / technical trouble, Did not get the link, Finds it too hard, Lost interest, Joins with another email, Watching recordings instead, Finished or no longer needs it, Money / price, Wants a different time or teacher, Wants to repeat the next batch, Interested in the next level, Other), "Wants to repeat the next batch" (Yes / No), "Next level" (Interested / Not now / Not interested), a follow-up date (needed for "will rejoin") and a note.
- "Asked not to be called" puts the person straight on the do-not-contact list.
- Opening a learner shows the lead page straight away: buttons Call, Log call, WhatsApp and Email (WhatsApp and Email are coming soon), Meeting, Note; then the timeline with tabs All / Calls / Zoom / Notes / Payments; then the week-by-week minutes grid.
- The timeline shows, from payment to today: Zoom registrations, batches, every session they came to or missed, calls, marks and notes, with counts. Attendance is never rewritten by a call.`,

  sessions: `SESSIONS (tab "Sessions")
- Every Sunday learning, Tuesday practice and Thursday Q&A session, with who came and how long they stayed. Click a session for its people, minutes, late / left early and attendance over time. Status: Synced, Upcoming, Awaiting data, Not in Zoom, Sync failed. Admin only.`,

  learners: `CUSTOMERS (left menu "Customers")
- "All customers": every paid TagMango learner (any batch), search by name, phone or email, filter Paid / Refunded and by flute in the chosen batch.
- "In this batch": every paid learner in this batch, how often they come (weeks attended, streak, minutes), status (active, at risk, inactive, late joiner, moved, refunded) and the calls made to them. Search by name, email or phone. Click a learner for their profile, minutes grid per week and lead journey. Admin only (Team members see learners through the call lists).`,

  retention: `RETENTION (tab "Retention")
- Straight Flute shows weeks 1–7 of the new group. Side Flute shows all 14 weeks of the group that started one batch earlier (their Straight weeks 1–7, then Side weeks 8–14). Both flutes shows both, one below the other.
- Each bar: % of the paid learners who came that week (paid = 100%) and how many, with "+N new" under the week. Hover a week for came, new, came back, unique so far, Sun · Tue · Thu, and combinations like W1+W2.
- Every number can be tapped to see those people. "Combine weeks": pick any weeks (W1 + W3…) to count who came to all of them or at least one.
- "Any session" = Sunday, Tuesday or Thursday, 1+ min. Funnel: started in week 1, still coming in week 7, joined Side Flute (week 8), reached week 14. Stages: In Straight Flute, In Side Flute, Completed, Stopped in Side Flute, Did not continue, Restarted next batch.
- Week detail: came, % of paid, new this week, came back, came this week and the week before (W1+W2, W2+W3…), unique so far, came every week so far, and on Sunday / Tuesday / Thursday. Admin and Viewer.`,

  showcase: `SHOWCASE INVITES (tab "Showcase invites")
- The most regular learners, first in line for the next Diamond Showcase invite: 3+ Sunday sessions in a row with 60+ min each, ranked by regularity score. Admin and Team member.`,

  setup: `SETUP (tab "Setup", Admin only)
- Check names: Zoom participants not matched to a paid learner. Match them to a learner, mark "not a learner", or skip. Confirmed matches are remembered.
- Data and sync: Zoom and TagMango sync status, last sync, errors, alerts, "Sync now", and TagMango CSV import.
- Rules and team: attendance rules, batches (start Sunday, break weeks, Zoom meetings per slot), team members and roles, do-not-contact list.`,

  rules: `RULES (Setup → Rules and team; defaults)
- Attended minimum minutes: 20. Late arrival: first join 10+ min after start. Left early: left 15+ min before the end.
- Regular learner (Diamond Showcase): 3 sessions in a row, 60+ min each, Sunday Learning.
- Missed-twice threshold: 2 Sundays in a row (call list = 2–3; 4+ = dropped off).
- Active window: 14 days (all batches).
- Attended session types: Sunday Learning, Tuesday Practice, Thursday Q&A.
- Alerts: Sunday attendance down 15%+, a past session with no Zoom data after 1 day, any unmatched Zoom participant.`,

  roles: `ROLES
- Admin = everything. Team member = call lists only (can log calls and see a learner's journey). Viewer = Overview and Retention only, numbers without names.`
};

export const CHAT_HELP = Object.values(HELP_SECTIONS).join("\n\n");

const TOPIC_WORDS = {
  basics: ["basic", "phase", "straight", "side", "flute", "attended", "definition", "20", "minute", "sunday", "batch"],
  overview: ["overview", "home", "dashboard", "came back", "called back"],
  calls: ["call list", "call", "missed", "dropped", "late", "not paid", "unpaid", "follow", "dnc", "do-not-contact", "do not contact", "group", "active"],
  logcall: ["log", "outcome", "journey", "whatsapp", "email", "note", "mark", "lead"],
  sessions: ["session", "tuesday", "thursday", "zoom report"],
  learners: ["learner", "customer", "profile", "search", "status"],
  retention: ["retention", "14-week", "week 14", "funnel", "stage", "overlap", "combo", "new", "returning", "unique"],
  showcase: ["showcase", "diamond", "regular", "invite"],
  setup: ["setup", "set up", "check names", "unmatched", "match", "sync", "import", "csv", "team", "settings"],
  rules: ["rule", "default", "threshold", "alert"],
  roles: ["role", "admin", "viewer", "team member", "access", "permission"]
};

/** The help sections that match a topic (or all of it when nothing matches). */
export function helpFor(topic) {
  const t = String(topic || "").toLowerCase().trim();
  if (!t) return CHAT_HELP;
  if (HELP_SECTIONS[t]) return HELP_SECTIONS[t];
  const hits = Object.entries(TOPIC_WORDS).filter(([, words]) => words.some(w => t.includes(w))).map(([k]) => HELP_SECTIONS[k]);
  return hits.length ? hits.slice(0, 3).join("\n\n") : CHAT_HELP;
}
