// Signed, expiring links to a user's report (/visualize in the bot, served by web.js).
//
// A link is PUBLIC_URL/report/<user id>/<expiry, unix seconds>/<signature>.
// The signature is an HMAC of the user id and the expiry, so a link can't be
// changed to show someone else's data or to live longer. Nothing is stored:
// the bot signs, the web server checks.
//
// Environment:
//   PUBLIC_URL            Base URL where web.js is reachable, e.g. https://my-lifesheet.herokuapp.com
//   REPORT_LINK_SECRET    Signing key. Optional: without it a key is derived from TELEGRAM_BOT_TOKEN.
//                         Changing it invalidates every link already sent.
//   REPORT_LINK_TTL_HOURS How long a link works (default 168, one week)
declare var require: any;
declare var process: any;
declare var module: any;

const crypto = require("crypto");

const DEFAULT_TTL_HOURS = 24 * 7;

function secret(): string | null {
  if (process.env.REPORT_LINK_SECRET) return String(process.env.REPORT_LINK_SECRET);
  if (process.env.TELEGRAM_BOT_TOKEN) {
    // A separate key derived from the bot token, so the token itself never signs anything.
    return crypto
      .createHmac("sha256", String(process.env.TELEGRAM_BOT_TOKEN))
      .update("lifesheet-report-link")
      .digest("hex");
  }
  return null;
}

function sign(userId: string, expires: number, key: string): string {
  return crypto
    .createHmac("sha256", key)
    .update(userId + "." + expires)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function ttlHours(): number {
  const n = Number(process.env.REPORT_LINK_TTL_HOURS);
  return n > 0 ? n : DEFAULT_TTL_HOURS;
}

// Why links can't be made, or null when they can.
function configProblem(): string | null {
  if (!process.env.PUBLIC_URL) return "PUBLIC_URL is not set";
  if (!secret()) return "neither REPORT_LINK_SECRET nor TELEGRAM_BOT_TOKEN is set";
  return null;
}

// A link for this user, or null when the server isn't configured for links.
function createLink(userId: string | number): { url: string; expires: Date } | null {
  const key = secret();
  if (!process.env.PUBLIC_URL || !key) return null;
  const id = String(userId);
  const expires = Math.floor(Date.now() / 1000) + Math.round(ttlHours() * 3600);
  const base = String(process.env.PUBLIC_URL).replace(/\/+$/, "");
  return {
    url: base + "/report/" + encodeURIComponent(id) + "/" + expires + "/" + sign(id, expires, key),
    expires: new Date(expires * 1000)
  };
}

// Checks a request path. "ok" carries the user id; otherwise why it was refused.
function verifyPath(
  pathname: string
): { status: "ok"; userId: string } | { status: "invalid" | "expired" | "unconfigured" } {
  const m = /^\/report\/(\d{1,20})\/(\d{1,12})\/([A-Za-z0-9_-]{43})\/?$/.exec(pathname);
  if (!m) return { status: "invalid" };
  const key = secret();
  if (!key) return { status: "unconfigured" };
  const userId = m[1];
  const expires = Number(m[2]);
  const expected = Buffer.from(sign(userId, expires, key));
  const given = Buffer.from(m[3]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return { status: "invalid" };
  }
  if (expires * 1000 < Date.now()) return { status: "expired" };
  return { status: "ok", userId: userId };
}

module.exports.createLink = createLink;
module.exports.verifyPath = verifyPath;
module.exports.configProblem = configProblem;
module.exports.ttlHours = ttlHours;
export {};
