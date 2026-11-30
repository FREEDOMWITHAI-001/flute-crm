// What the chatbot knows about the app: every page, tab and rule, in the app's own words (from public/index.html).
// Sections are also served one at a time by the app_help tool.

export const HELP_SECTIONS = {
  basics: `BASICS
- The app is the Flute Gandharvas Hackathon attendance CRM. Attendance comes from Zoom; paid learners come from TagMango.
- Each batch runs 7 teaching weeks. A group does Straight Flute in its first batch (Phase 1, weeks 1–7) and Side Flute in the next batch (Phase 2, weeks 8–14). So in any batch, Phase 1 = the new group (Straight Flute) and Phase 2 = the group that started one batch earlier (Side Flute).
- Sessions: Sunday Learning (the main class), Tuesday Practice and Thursday Q&A.
- Attended = 20+ minutes in a session (rejoins in the same session are added together). Under 20 minutes = partial.
- "Sundays only" (the Overview's retention) counts only Sunday Learning. "Any session" (the Retention page) counts Sunday, Tuesday or Thursday.
- Paid = matched to a TagMango learner who is not refunded. Refunded learners and do-not-contact people are left out of counts and call lists.
- A session with no Zoom report is never counted as a miss. Break weeks (e.g. Diwali) are skipped.
- Left menu: Hackathon with three views — Combined (both flutes), Straight Flute (Phase 1) and Side Flute (Phase 2) — then Customers (every paid learner). Other modules (Learning, Shop, Money, Marketing, Support, Office) are faded and marked Coming soon; they can't be opened yet.
- Pick the batch at the top of the page. Hackathon tabs: Overview, Call list, Sessions, Retention, Showcase invites, Setup. Region filter: India / Overseas.`,

  overview: `OVERVIEW (tab "Overview")
- Who is coming, who has stopped, and who to call. Updated from Zoom after every session.
- Shows the call list size, people who never came, regular learners, how many came back after a call (called between the last two Sundays, then came on the latest Sunday), the last and next sessions, and Sunday retention: of the paid learners who came on the week-1 Sunday (20+ min), how many came on each later Sunday.
- Choose Combined, Straight Flute or Side Flute in the left menu; Region (India / Overseas) at the top. Admin and Viewer can see it.`,

  calls: `CALL LIST (tab "Call list", groups on the left)
- Work queue — "All leads" (shown first): everyone on Call list, Dropped off and Late joiners, each person once, tagged with their list. "Call list · missed 2 Sundays": attended before, then missed the last 2–3 Sunday sessions in a row (under 20 min). Excludes refunded, do-not-contact and late joiners. "Came to practice" = attended a Tue/Thu since their last Sunday (warmest first).
- Recovery — "Dropped off (4+ missed)": attended before but missed 4+ Sundays in a row, so not on the call list. "Late joiners → next batch": first came in week 2 or later, should restart at week 1 of the next batch (or already moved). "Attended but not paid": Zoom people who attended 20+ min but match no paid learner.
- Showcase — "Diamond Showcase" and "Active only" (attended any session in the last 14 days, across all batches).
- Excluded — "Do-not-contact": always left out of every list.
- Each list shows "How this list is built" (3 bullets) and "What this tells you". "Exact rule" has the full rule.
- Follow-ups due today or overdue show at the top. A person calls; nothing is sent automatically.
- Admin and Team member can see it.`,

  logcall: `LOG A CALL / LEAD JOURNEY
- On the Call list or a learner's page, click "Log call". Pick the outcome: Reached – will rejoin, Reached – call back later, Reached – not continuing, No answer, Wrong or invalid number, Asked not to be called. Optional reason (Busy / schedule clash, Health or personal, Zoom / technical trouble, Finds it too hard, Lost interest, Joins with another email, Other), a follow-up date and a note.
- "Asked not to be called" puts the person straight on the do-not-contact list.
- Opening a learner shows the lead page straight away: buttons Call, Log call, WhatsApp and Email (WhatsApp and Email are coming soon), Meeting, Note; then the timeline with tabs All / Calls / Zoom / Notes / Payments; then the week-by-week minutes grid.
- The timeline shows, from payment to today: Zoom registrations, batches, every session they came to or missed, calls, marks and notes, with counts. Attendance is never rewritten by a call.`,

  sessions: `SESSIONS (tab "Sessions")
- Every Sunday learning, Tuesday practice and Thursday Q&A session, with who came and how long they stayed. Click a session for its people, minutes, late / left early and attendance over time. Status: Synced, Upcoming, Awaiting data, Not in Zoom, Sync failed. Admin only.`,

  learners: `CUSTOMERS (left menu "Customers")
- "All customers": every paid TagMango learner (any batch), search by name, phone or email, filter Paid / Refunded and by flute in the chosen batch.
- "In this batch": every paid learner in this batch, how often they come (weeks attended, streak, minutes), status (active, at risk, inactive, late joiner, moved, refunded) and the calls made to them. Search by name, email or phone. Click a learner for their profile, minutes grid per week and lead journey. Admin only (Team members see learners through the call lists).`,

  retention: `RETENTION (tab "Retention")
- Straight Flute shows weeks 1–7 of the new group. Side Flute shows all 14 weeks of the group that started one batch earlier (their Straight weeks 1–7, then Side weeks 8–14). Combined shows both.
- Each week: people who came, new this week, came back, unique so far; hover a week for combinations like W1+W2, W1+W2+W3.
- "Any session" = Sunday, Tuesday or Thursday with 20+ min. Funnel: started in week 1, still coming in week 7, joined Phase 2, reached week 14. Stages: In Phase 1, In Phase 2, Completed, Stopped in Phase 2, Did not continue, Restarted next batch.
- Week detail: new this week, returning, total unique so far, came every week so far, and overlaps like "W1+W3". Admin and Viewer.`,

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
