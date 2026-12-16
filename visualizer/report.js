"use strict";
exports.__esModule = true;
var fs = require("fs");
var path = require("path");
var KNOWN_TYPES = ["range", "number", "boolean", "text", "location"];
var LOCATION_KEYS = ["locationLat", "locationLng"];
var OTHER_GROUP = "__other";
function defaultTz() {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    }
    catch (e) {
        return "UTC";
    }
}
function cleanQuestion(text) {
    return String(text || "")
        .replace(/\s*\[item \d+\]/gi, "")
        .replace(/\s*\/skip\b/gi, "")
        .trim();
}
function loadUserCommands(user, cb) {
    var config;
    try {
        config = require("../classes/config.js");
    }
    catch (e) {
        console.warn("Could not load the bot's question config (" + e.message.split("\n")[0] + "), using lifesheet.json");
        var raw = require("../lifesheet.json");
        var lists = raw && raw.lists && typeof raw.lists === "object" ? raw.lists : { "default": raw };
        var id = user.preferred_question_list && lists[user.preferred_question_list] ? user.preferred_question_list : "default";
        cb(lists[id] || {});
        return;
    }
    var listId = user.preferred_question_list ? String(user.preferred_question_list) : null;
    var yamlUrl = user.preferred_question_yaml_url ? String(user.preferred_question_yaml_url) : null;
    var waited = 0;
    var ready = function () {
        return !process.env.LIFESHEET_JSON_URL || Object.keys(config.questionLists || {}).length > 0 || waited >= 5000;
    };
    var go = function () {
        if (!ready()) {
            waited += 100;
            setTimeout(go, 100);
            return;
        }
        config.resolveQuestionCommands(listId, yamlUrl, function (_err, cmds) { return cb(cmds || {}); });
    };
    go();
}
function buildMeta(cmds) {
    var meta = {};
    var groups = [];
    Object.keys(cmds || {}).forEach(function (name) {
        var cmd = cmds[name] || {};
        var group = { id: name, title: name, description: cmd.description || "", keys: [] };
        (cmd.questions || []).forEach(function (q) {
            if (!q || !q.key || q.type === "header")
                return;
            if (meta[q.key])
                return;
            meta[q.key] = {
                key: q.key,
                title: cleanQuestion(q.question) || q.key,
                type: q.type || null,
                buttons: q.buttons || null,
                group: name
            };
            group.keys.push(q.key);
        });
        if (group.keys.length > 0)
            groups.push(group);
    });
    return { meta: meta, groups: groups };
}
var TS = "COALESCE(timestamp, (EXTRACT(EPOCH FROM matcheddate) * 1000)::bigint)";
var FILTER = "user_id = $1 AND ($2::bigint IS NULL OR " + TS + " >= $2::bigint) AND ($3::bigint IS NULL OR " + TS + " < $3::bigint)";
var DAY = "COALESCE(matcheddate, (to_timestamp(timestamp / 1000.0) AT TIME ZONE $4::text)::date)";
var NUM = "CASE WHEN trim(value) ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN trim(value)::float8 END";
function dateToMs(date, tz, client) {
    if (date == null)
        return Promise.resolve(null);
    return client
        .query("SELECT (EXTRACT(EPOCH FROM ($1::date::timestamp AT TIME ZONE $2::text)) * 1000)::bigint AS ms", [date, tz])
        .then(function (r) { return Number(r.rows[0].ms); });
}
function addDay(date) {
    var d = new Date(date + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
}
function todayIn(tz) {
    try {
        return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
    }
    catch (e) {
        return new Date().toISOString().slice(0, 10);
    }
}
function resolveType(key, meta, summary) {
    if (meta && meta.type && KNOWN_TYPES.indexOf(meta.type) >= 0)
        return meta.type;
    var stored = summary.types.sort(function (a, b) { return b.n - a.n; })[0];
    var numericShare = summary.numericN / Math.max(1, summary.n);
    if (stored && KNOWN_TYPES.indexOf(stored.type) >= 0 && stored.type !== "location") {
        if (stored.type !== "text" && numericShare < 0.5)
            return "text";
        return stored.type;
    }
    if (numericShare >= 0.9) {
        if (summary.min >= 0 && summary.max <= 1 && summary.distinct <= 2)
            return "boolean";
        return "number";
    }
    return "text";
}
function isValidTz(tz) {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
    }
    catch (e) {
        return false;
    }
}
var USERS_SQL = "SELECT u.user_id::text AS user_id, u.username, u.preferred_question_list, u.preferred_question_yaml_url,\n                          COUNT(r.id)::int AS entries, MIN(r.timestamp) AS first, MAX(r.timestamp) AS last\n                     FROM users u LEFT JOIN raw_data r ON r.user_id = u.user_id";
function listUsers(client) {
    return client.query(USERS_SQL + " GROUP BY u.user_id ORDER BY entries DESC").then(function (res) { return res.rows; });
}
function findUser(client, userId) {
    return client
        .query(USERS_SQL + " WHERE u.user_id = $1::bigint GROUP BY u.user_id", [String(userId)])
        .then(function (res) { return res.rows[0] || null; });
}
function renderReport(client, user, options) {
    var opts = options || {};
    var args = {
        from: opts.from || null,
        to: opts.to || null,
        tz: opts.tz && isValidTz(opts.tz) ? opts.tz : defaultTz(),
        textLimit: opts.textLimit || 2000
    };
    var fromMs = null;
    var toMs = null;
    var cmds = {};
    var out = {
        generatedAt: new Date().toISOString(),
        user: { id: user.user_id, username: user.username || null },
        tz: args.tz,
        from: args.from,
        to: args.to,
        anchor: args.to || todayIn(args.tz),
        groups: [],
        series: {},
        activity: [],
        missing: []
    };
    return new Promise(function (resolve) { return loadUserCommands(user, resolve); })
        .then(function (c) {
        cmds = c;
        return dateToMs(args.from, args.tz, client);
    })
        .then(function (ms) {
        fromMs = ms;
        return dateToMs(args.to == null ? null : addDay(args.to), args.tz, client);
    })
        .then(function (ms) {
        toMs = ms;
        var base = [user.user_id, fromMs, toMs];
        var _a = buildMeta(cmds), meta = _a.meta, groups = _a.groups;
        return client
            .query("SELECT key, type, COUNT(*)::int AS n, COUNT(num)::int AS numeric_n,\n                  MIN(num) AS min, MAX(num) AS max, COUNT(DISTINCT num)::int AS distinct\n             FROM (SELECT key, type, " + NUM + " AS num FROM raw_data WHERE " + FILTER + " AND key IS NOT NULL) t\n            GROUP BY key, type", base)
            .then(function (res) {
            var summaries = {};
            res.rows.forEach(function (r) {
                var s = summaries[r.key] || (summaries[r.key] = { n: 0, numericN: 0, min: Infinity, max: -Infinity, distinct: 0, types: [] });
                s.n += r.n;
                s.numericN += r.numeric_n;
                if (r.min != null)
                    s.min = Math.min(s.min, r.min);
                if (r.max != null)
                    s.max = Math.max(s.max, r.max);
                s.distinct = Math.max(s.distinct, r.distinct);
                s.types.push({ type: r.type, n: r.n });
            });
            var hasLocation = LOCATION_KEYS.every(function (k) { return summaries[k]; });
            var locationKey = null;
            Object.keys(meta).forEach(function (k) {
                if (meta[k].type === "location" && locationKey == null)
                    locationKey = k;
            });
            var typeOf = {};
            Object.keys(summaries).forEach(function (k) {
                if (LOCATION_KEYS.indexOf(k) >= 0 && hasLocation)
                    return;
                typeOf[k] = resolveType(k, meta[k], summaries[k]);
            });
            if (hasLocation) {
                if (locationKey == null)
                    locationKey = "location";
                typeOf[locationKey] = "location";
                summaries[locationKey] = summaries.locationLat;
            }
            var otherKeys = Object.keys(typeOf)
                .filter(function (k) { return !meta[k]; })
                .sort();
            groups.forEach(function (g) {
                var keys = g.keys.filter(function (k) { return typeOf[k]; });
                g.keys.filter(function (k) { return !typeOf[k]; }).forEach(function (k) { return out.missing.push({ key: k, title: meta[k].title, group: g.id }); });
                if (keys.length)
                    out.groups.push({ id: g.id, title: g.title, description: g.description, keys: keys });
            });
            if (otherKeys.length) {
                out.groups.push({
                    id: OTHER_GROUP,
                    title: "Other tracked data",
                    description: "Answers to questions that are not in your current list, and imported data",
                    keys: otherKeys
                });
            }
            Object.keys(typeOf).forEach(function (k) {
                var m = meta[k];
                var s = {
                    key: k,
                    type: typeOf[k],
                    title: m ? m.title : k === "location" ? "Where you shared your location" : k,
                    total: summaries[k].n
                };
                if (m && m.buttons && (s.type === "range" || s.type === "boolean"))
                    s.buttons = m.buttons;
                out.series[k] = s;
            });
            var numericKeys = Object.keys(typeOf).filter(function (k) { return ["range", "number", "boolean"].indexOf(typeOf[k]) >= 0; });
            var textKeys = Object.keys(typeOf).filter(function (k) { return typeOf[k] === "text"; });
            var params = base.concat([args.tz]);
            return Promise.all([
                client.query("SELECT key, to_char(day, 'YYYY-MM-DD') AS day, AVG(num) AS avg, COUNT(*)::int AS n,\n                      MIN(num) AS min, MAX(num) AS max,\n                      " + [0, 1, 2, 3, 4, 5, 6].map(function (v) { return "COUNT(*) FILTER (WHERE num = " + v + ")::int AS c" + v; }).join(", ") + "\n                 FROM (SELECT key, " + DAY + " AS day, " + NUM + " AS num FROM raw_data\n                        WHERE " + FILTER + " AND key = ANY($5::text[])) t\n                WHERE num IS NOT NULL AND day IS NOT NULL\n                GROUP BY key, day ORDER BY key, day", params.concat([numericKeys])),
                client.query("SELECT key, ts::text AS ts, to_char(day, 'YYYY-MM-DD') AS day, value\n                 FROM (SELECT key, " + TS + " AS ts, " + DAY + " AS day, trim(value) AS value,\n                              row_number() OVER (PARTITION BY key ORDER BY " + TS + " DESC) AS rn\n                         FROM raw_data\n                        WHERE " + FILTER + " AND key = ANY($5::text[]) AND value IS NOT NULL AND trim(value) <> '') t\n                WHERE rn <= $6 ORDER BY key, ts", params.concat([textKeys, args.textLimit])),
                hasLocation
                    ? client.query("SELECT " + TS + "::text AS ts, to_char(" + DAY + ", 'YYYY-MM-DD') AS day, key, " + NUM + " AS num\n                     FROM raw_data WHERE " + FILTER + " AND key = ANY($5::text[]) ORDER BY 1", params.concat([LOCATION_KEYS]))
                    : Promise.resolve({ rows: [] }),
                client.query("SELECT to_char(day, 'YYYY-MM-DD') AS day, COUNT(*)::int AS n\n                 FROM (SELECT " + DAY + " AS day FROM raw_data WHERE " + FILTER + ") t\n                WHERE day IS NOT NULL GROUP BY day ORDER BY day", params)
            ]).then(function (results) {
                var daily = results[0], texts = results[1], locs = results[2], activity = results[3];
                daily.rows.forEach(function (r) {
                    var s = out.series[r.key];
                    var row = [r.day, round(r.avg), r.n, round(r.min), round(r.max)];
                    if (s.type === "range")
                        row.push([r.c0, r.c1, r.c2, r.c3, r.c4, r.c5, r.c6]);
                    (s.days || (s.days = [])).push(row);
                });
                texts.rows.forEach(function (r) {
                    var s = out.series[r.key];
                    (s.entries || (s.entries = [])).push([Number(r.ts), r.day, r.value]);
                });
                if (hasLocation && locationKey) {
                    var byTs_1 = {};
                    locs.rows.forEach(function (r) {
                        if (r.num == null)
                            return;
                        var p = byTs_1[r.ts] || (byTs_1[r.ts] = { ts: Number(r.ts), day: r.day });
                        p[r.key === "locationLat" ? "lat" : "lng"] = r.num;
                    });
                    out.series[locationKey].points = Object.keys(byTs_1)
                        .map(function (t) { return byTs_1[t]; })
                        .filter(function (p) { return p.lat != null && p.lng != null; })
                        .sort(function (a, b) { return a.ts - b.ts; })
                        .map(function (p) { return [p.ts, p.day, round(p.lat, 5), round(p.lng, 5)]; });
                    out.series[locationKey].total = out.series[locationKey].points.length;
                }
                out.activity = activity.rows.map(function (r) { return [r.day, r.n]; });
                return renderHtml(out, user);
            });
        });
    });
}
function round(v, digits) {
    if (digits === void 0) { digits = 4; }
    if (v == null)
        return null;
    var f = Math.pow(10, digits);
    return Math.round(Number(v) * f) / f;
}
function renderHtml(data, user) {
    var template = fs.readFileSync(path.join(__dirname, "template.html"), "utf8");
    var hasMap = Object.keys(data.series).some(function (k) { return data.series[k].type === "location"; });
    var who = user.username ? "@" + user.username : "user " + user.user_id;
    var json = JSON.stringify(data)
        .replace(/</g, "\\u003c");
    var leaflet = hasMap
        ? '<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" crossorigin="">\n' +
            '<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" crossorigin=""></script>'
        : "";
    var html = template
        .split("__TITLE__")
        .join(escapeHtml("LifeSheet · " + who))
        .split("<!--__HEAD_EXTRA__-->")
        .join(leaflet)
        .split("__DATA__")
        .join(json);
    return html;
}
function escapeHtml(s) {
    return s.replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]); });
}
module.exports.renderReport = renderReport;
module.exports.listUsers = listUsers;
module.exports.findUser = findUser;
module.exports.defaultTz = defaultTz;
module.exports.isValidTz = isValidTz;
//# sourceMappingURL=report.js.map