// Per-person page access (Harsh 28 Dec: "I give the control access to people based on who is doing what"; Sai: "if he
// wants to give access to only GoSurila, he should be able to"). The role still sets the most a person can see; an Admin
// can choose the pages per person. No list saved for a person = their role's pages. A Team member can also be given pages
// outside their role's (GRANT_PAGES), e.g. only GoSurila or only Diamond growth.
// The server checks it on the CEO pages and the Masterclass, Kit, GoSurila and Customers data, not only the menu.
import { q, q1 } from "./db.js";

/** Every page that can be given or taken away, in menu order: [key, label, group]. */
export const PAGES = [
  ["ceo", "Morning overview", "CEO"], ["ceo-marketing", "Marketing & spends", "CEO"], ["ceo-masterclass", "Masterclass performance", "CEO"],
  ["ceo-diamond", "Diamond growth", "CEO"], ["ceo-opportunities", "Opportunity pipeline", "CEO"], ["ceo-simulator", "ROAS simulator", "CEO"],
  ["ceo-ads", "Advertising manager", "CEO"], ["ceo-creative", "Creative engine", "CEO"], ["ceo-dispatch", "Flute dispatch", "CEO"],
  ["ceo-finance", "Finance & bills", "CEO"], ["ceo-support", "Support desk", "CEO"], ["ceo-brief", "Implementation brief", "CEO"], // Kundan review 1 Jan F35
  ["overview", "Hackathon", "Teams"], ["lists", "Call lists", "Teams"], ["learners", "Customers", "Teams"], ["gosurila", "GoSurila app", "Teams"],
  ["masterclass", "Masterclass (team)", "Teams"], ["kit", "Email (Kit)", "Teams"], ["whatsapp", "WhatsApp", "Teams"]
];
export const PAGE_KEYS = PAGES.map(p => p[0]);
const CEO_KEYS = PAGE_KEYS.filter(k => k.startsWith("ceo"));
/** The most each role can see (the CEO pages: Admin and Viewer; Team members are callers). */
export const ROLE_PAGES = {
  "Admin": PAGE_KEYS,
  "Viewer": [...CEO_KEYS, "overview", "gosurila", "masterclass", "kit"],
  "Team member": ["lists", "whatsapp"]
};

/** The most an Admin can give each role. The Hackathon and Customers pages stay with their own roles. */
export const GRANT_PAGES = {
  ...ROLE_PAGES,
  "Team member": PAGE_KEYS.filter(k => k !== "overview" && k !== "learners")
};

let cache = null, cacheAt = 0;
export async function pageAccess() {
  if (cache && Date.now() - cacheAt < 30_000) return cache;
  const row = await q1(`SELECT value FROM settings WHERE key = 'page_access'`);
  cache = row ? (typeof row.value === "string" ? JSON.parse(row.value) : row.value) || {} : {};
  cacheAt = Date.now();
  return cache;
}
export const resetAccessCache = () => { cache = null; };

/** The pages one person may open: their own list when an Admin saved one (within what the role can be given), else the role's. */
export function pagesFor(user, access = {}) {
  const role = ROLE_PAGES[user?.role] || [];
  // Kundan review 1 Jan F21: the page says "Admins always see everything", so a list saved for an Admin is never used
  if (user?.role === "Admin") return role;
  const own = access[String(user?.id)];
  return Array.isArray(own) ? (GRANT_PAGES[user?.role] || []).filter(k => own.includes(k)) : role;
}

/** Save one person's list (null = back to their role's pages). Unknown page names are refused. */
export async function savePageAccess(userId, pages) {
  const id = Number(userId);
  if (!Number.isInteger(id) || id <= 0) throw Object.assign(new Error("Unknown person"), { status: 400 });
  const all = { ...(await pageAccess()) };
  if (pages == null) delete all[String(id)];
  else {
    if (!Array.isArray(pages) || pages.some(p => !PAGE_KEYS.includes(p))) throw Object.assign(new Error("Unknown page"), { status: 400 });
    all[String(id)] = [...new Set(pages)];
  }
  await q(`INSERT INTO settings (key, value) VALUES ('page_access', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [JSON.stringify(all)]);
  resetAccessCache();
  return all;
}

// What a Team member's pages open on the server: without the page (or one of the pages), the data behind it is refused too
const TEAM_ROUTES = [
  [/^\/wa(\/|$)/, ["whatsapp"]],
  [/^\/email\//, ["lists", "gosurila"]],
  [/^\/(batches\/[^/]+\/(lists|call-stats|nudges|trend-people|week1-risk-people|typo-emails|side-origin|engagement-people)|sessions\/[^/]+\/room|calls|activity|activities|learners|nudges|person)(\/|$)/, ["lists"]]
];
export async function teamPages(req, res, next) {
  try {
    if (req.user?.role !== "Team member") return next();
    const hit = TEAM_ROUTES.find(([re]) => re.test(req.path.toLowerCase()));
    if (!hit) return next();
    const mine = pagesFor(req.user, await pageAccess());
    if (!hit[1].some(p => mine.includes(p))) return res.status(403).json({ error: "You don't have access to this page" });
    next();
  } catch (e) { next(e); }
}

/** Route gate: the signed-in person must have this page (or any page starting with "ceo" for "ceo*"). */
export function requirePage(page) {
  return async (req, res, next) => {
    try {
      if (!req.user) return res.status(401).json({ error: "Please sign in" });
      const mine = pagesFor(req.user, await pageAccess());
      if (!(page === "ceo*" ? mine.some(p => p.startsWith("ceo")) : mine.includes(page))) return res.status(403).json({ error: "You don't have access to this page" });
      next();
    } catch (e) { next(e); }
  };
}
