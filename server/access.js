// Per-person page access (Harsh 28 Dec: "I give the control access to people based on who is doing what"; Sai: "if he
// wants to give access to only GoSurila, he should be able to"). The role still sets the most a person can see; an Admin
// can narrow it to some pages per person. No list saved for a person = everything their role allows.
// The server checks it on the CEO pages and the Masterclass, Kit, GoSurila and Customers data, not only the menu.
import { q, q1 } from "./db.js";

/** Every page that can be given or taken away, in menu order: [key, label, group]. */
export const PAGES = [
  ["ceo", "Morning overview", "CEO"], ["ceo-marketing", "Marketing & spends", "CEO"], ["ceo-masterclass", "Masterclass performance", "CEO"],
  ["ceo-diamond", "Diamond growth", "CEO"], ["ceo-opportunities", "Opportunity pipeline", "CEO"], ["ceo-simulator", "ROAS simulator", "CEO"],
  ["ceo-ads", "Advertising manager", "CEO"], ["ceo-creative", "Creative engine", "CEO"], ["ceo-dispatch", "Flute dispatch", "CEO"],
  ["ceo-finance", "Finance & bills", "CEO"], ["ceo-support", "Support desk", "CEO"],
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

let cache = null, cacheAt = 0;
export async function pageAccess() {
  if (cache && Date.now() - cacheAt < 30_000) return cache;
  const row = await q1(`SELECT value FROM settings WHERE key = 'page_access'`);
  cache = row ? (typeof row.value === "string" ? JSON.parse(row.value) : row.value) || {} : {};
  cacheAt = Date.now();
  return cache;
}
export const resetAccessCache = () => { cache = null; };

/** The pages one person may open: their role's pages, narrowed by their own list when an Admin saved one. */
export function pagesFor(user, access = {}) {
  const role = ROLE_PAGES[user?.role] || [];
  const own = access[String(user?.id)];
  return Array.isArray(own) ? role.filter(k => own.includes(k)) : role;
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

/** Route gate: the signed-in person must have this page. */
export function requirePage(page) {
  return async (req, res, next) => {
    try {
      if (!req.user) return res.status(401).json({ error: "Please sign in" });
      if (!pagesFor(req.user, await pageAccess()).includes(page)) return res.status(403).json({ error: "You don't have access to this page" });
      next();
    } catch (e) { next(e); }
  };
}
