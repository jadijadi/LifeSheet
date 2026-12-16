"use strict";
exports.__esModule = true;
var crypto = require("crypto");
var DEFAULT_TTL_HOURS = 24 * 7;
function secret() {
    if (process.env.REPORT_LINK_SECRET)
        return String(process.env.REPORT_LINK_SECRET);
    if (process.env.TELEGRAM_BOT_TOKEN) {
        return crypto
            .createHmac("sha256", String(process.env.TELEGRAM_BOT_TOKEN))
            .update("lifesheet-report-link")
            .digest("hex");
    }
    return null;
}
function sign(userId, expires, key) {
    return crypto
        .createHmac("sha256", key)
        .update(userId + "." + expires)
        .digest("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}
function ttlHours() {
    var n = Number(process.env.REPORT_LINK_TTL_HOURS);
    return n > 0 ? n : DEFAULT_TTL_HOURS;
}
function configProblem() {
    if (!process.env.PUBLIC_URL)
        return "PUBLIC_URL is not set";
    if (!secret())
        return "neither REPORT_LINK_SECRET nor TELEGRAM_BOT_TOKEN is set";
    return null;
}
function createLink(userId) {
    var key = secret();
    if (!process.env.PUBLIC_URL || !key)
        return null;
    var id = String(userId);
    var expires = Math.floor(Date.now() / 1000) + Math.round(ttlHours() * 3600);
    var base = String(process.env.PUBLIC_URL).replace(/\/+$/, "");
    return {
        url: base + "/report/" + encodeURIComponent(id) + "/" + expires + "/" + sign(id, expires, key),
        expires: new Date(expires * 1000)
    };
}
function verifyPath(pathname) {
    var m = /^\/report\/(\d{1,20})\/(\d{1,12})\/([A-Za-z0-9_-]{43})\/?$/.exec(pathname);
    if (!m)
        return { status: "invalid" };
    var key = secret();
    if (!key)
        return { status: "unconfigured" };
    var userId = m[1];
    var expires = Number(m[2]);
    var expected = Buffer.from(sign(userId, expires, key));
    var given = Buffer.from(m[3]);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
        return { status: "invalid" };
    }
    if (expires * 1000 < Date.now())
        return { status: "expired" };
    return { status: "ok", userId: userId };
}
module.exports.createLink = createLink;
module.exports.verifyPath = verifyPath;
module.exports.configProblem = configProblem;
module.exports.ttlHours = ttlHours;
//# sourceMappingURL=report_link.js.map