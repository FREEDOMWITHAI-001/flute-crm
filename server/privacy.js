// Phone numbers are for Admins only (Harsh 28 Dec; Saikiran 29 Dec "only admin should see mobile numbers"). The server
// blanks them in every answer to anyone else, so no page, download or assistant reply can show one. The word has no
// digits on purpose: the page then draws no Call link and copies nothing.
import crypto from "node:crypto";

export const HIDDEN_PHONE = "Hidden";
const PHONE_KEY = /phone|mobile/i;
const NUMBER_IN_NAME = /\+?\d[\d\s().-]{8,18}\d/g;

// Some answers carry matching keys ("p:9876543210", "e:a@b.in") only to count one person once. They become codes that
// still match each other; the secret is new at every start, so a code can't be turned back into a number.
const SECRET = crypto.randomBytes(16);
const codeOf = v => v.slice(0, 2) + crypto.createHmac("sha256", SECRET).update(v).digest("base64url").slice(0, 12);
const isKey = v => /^p:\+?\d{6,}$/.test(v) || /^e:\S+@/.test(v);

/** A copy with every phone number blanked (fields named phone / mobile, and a number typed into a name). */
export function hidePhones(v) {
  if (typeof v === "string") return isKey(v) ? codeOf(v) : v;
  if (Array.isArray(v)) return v.map(hidePhones);
  if (!v || typeof v !== "object" || (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null)) return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (PHONE_KEY.test(k) && ((typeof x === "string" && /\d{5}/.test(x.replace(/\D/g, ""))) || (typeof x === "number" && x > 99999))) out[k] = HIDDEN_PHONE;
    else if (/^(name|zoomName)$/.test(k) && typeof x === "string") out[k] = x.replace(NUMBER_IN_NAME, m => (m.replace(/\D/g, "").length >= 10 ? "Number hidden" : m));
    else out[k] = hidePhones(x);
  }
  return out;
}

/** After sign-in is read: answers to anyone who is not an Admin go out without phone numbers. */
export function phonePrivacy(req, res, next) {
  if (req.user && req.user.role !== "Admin") {
    const send = res.json.bind(res);
    res.json = body => send(hidePhones(body));
  }
  next();
}
