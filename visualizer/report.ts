// LifeSheet report builder
//
// Reads one user's answers from Postgres, works out the type of every tracked
// question (range, number, boolean, text, location) and renders a single,
// self-contained HTML page with a chart picked for each type.
//
// Used by the command line (visualizer/visualize.js) and by the web server,
// which serves it behind the signed links the bot sends for /visualize.
declare var require: any;
declare var process: any;
declare var __dirname: string;
declare var module: any;

const fs = require("fs");
const path = require("path");

const KNOWN_TYPES = ["range", "number", "boolean", "text", "location"];
const LOCATION_KEYS = ["locationLat", "locationLng"];
const OTHER_GROUP = "__other";

interface ReportOptions {
  from?: string | null; // YYYY-MM-DD, inclusive
  to?: string | null; // YYYY-MM-DD, inclusive
  tz?: string; // time zone used to assign answers to days
  textLimit?: number; // most recent text answers kept per question
}

interface KeyMeta {
  key: string;
  title: string;
  type: string | null;
  buttons: { [value: string]: string } | null;
  group: string;
}

interface Group {
  id: string;
  title: string;
  description: string;
  keys: string[];
}

function defaultTz(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch (e) {
    return "UTC";
  }
}

function cleanQuestion(text: string): string {
  return String(text || "")
    .replace(/\s*\[item \d+\]/gi, "")
    .replace(/\s*\/skip\b/gi, "")
    .trim();
}

// ---------------------------------------------------------------------------
// Question config (the same lists the bot asks from)

function loadUserCommands(user: any, cb: (cmds: any) => void) {
  let config: any;
  try {
    config = require("../classes/config.js");
  } catch (e) {
    // e.g. dependencies not installed: the local lifesheet.json still gives titles and types
    console.warn("Could not load the bot's question config (" + (e as Error).message.split("\n")[0] + "), using lifesheet.json");
    const raw = require("../lifesheet.json");
    const lists = raw && raw.lists && typeof raw.lists === "object" ? raw.lists : { default: raw };
    const id = user.preferred_question_list && lists[user.preferred_question_list] ? user.preferred_question_list : "default";
    cb(lists[id] || {});
    return;
  }
  const listId = user.preferred_question_list ? String(user.preferred_question_list) : null;
  const yamlUrl = user.preferred_question_yaml_url ? String(user.preferred_question_yaml_url) : null;

  // With LIFESHEET_JSON_URL the default lists load asynchronously: give them a moment.
  let waited = 0;
  const ready = () =>
    !process.env.LIFESHEET_JSON_URL || Object.keys(config.questionLists || {}).length > 0 || waited >= 5000;
  const go = () => {
    if (!ready()) {
      waited += 100;
      setTimeout(go, 100);
      return;
    }
    config.resolveQuestionCommands(listId, yamlUrl, (_err: any, cmds: any) => cb(cmds || {}));
  };
  go();
}

function buildMeta(cmds: any): { meta: { [key: string]: KeyMeta }; groups: Group[] } {
  const meta: { [key: string]: KeyMeta } = {};
  const groups: Group[] = [];
  Object.keys(cmds || {}).forEach(name => {
    const cmd = cmds[name] || {};
    const group: Group = { id: name, title: name, description: cmd.description || "", keys: [] };
    (cmd.questions || []).forEach((q: any) => {
      if (!q || !q.key || q.type === "header") return;
      if (meta[q.key]) return; // e.g. gratefulFor is asked three times
      meta[q.key] = {
        key: q.key,
        title: cleanQuestion(q.question) || q.key,
        type: q.type || null,
        buttons: q.buttons || null,
        group: name
      };
      group.keys.push(q.key);
    });
    if (group.keys.length > 0) groups.push(group);
  });
  return { meta, groups };
}

// ---------------------------------------------------------------------------
// SQL

// $1 user, $2 from (ms, inclusive), $3 to (ms, exclusive)
const TS = `COALESCE(timestamp, (EXTRACT(EPOCH FROM matcheddate) * 1000)::bigint)`;
const FILTER = `user_id = $1 AND ($2::bigint IS NULL OR ${TS} >= $2::bigint) AND ($3::bigint IS NULL OR ${TS} < $3::bigint)`;
// $4 time zone
const DAY = `COALESCE(matcheddate, (to_timestamp(timestamp / 1000.0) AT TIME ZONE $4::text)::date)`;
const NUM = `CASE WHEN trim(value) ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN trim(value)::float8 END`;

function dateToMs(date: string | null, tz: string, client: any): Promise<number | null> {
  if (date == null) return Promise.resolve(null);
  return client
    .query("SELECT (EXTRACT(EPOCH FROM ($1::date::timestamp AT TIME ZONE $2::text)) * 1000)::bigint AS ms", [date, tz])
    .then((r: any) => Number(r.rows[0].ms));
}

function addDay(date: string): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function todayIn(tz: string): string {
  try {
    // en-CA formats as YYYY-MM-DD
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
  } catch (e) {
    return new Date().toISOString().slice(0, 10);
  }
}

function resolveType(key: string, meta: KeyMeta | undefined, summary: any): string {
  if (meta && meta.type && KNOWN_TYPES.indexOf(meta.type) >= 0) return meta.type;
  // Fall back to the type the bot or importer stored with the answers.
  const stored = summary.types.sort((a: any, b: any) => b.n - a.n)[0];
  const numericShare = summary.numericN / Math.max(1, summary.n);
  if (stored && KNOWN_TYPES.indexOf(stored.type) >= 0 && stored.type !== "location") {
    if (stored.type !== "text" && numericShare < 0.5) return "text";
    return stored.type;
  }
  if (numericShare >= 0.9) {
    if (summary.min >= 0 && summary.max <= 1 && summary.distinct <= 2) return "boolean";
    return "number";
  }
  return "text";
}

function isValidTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch (e) {
    return false;
  }
}

const USERS_SQL = `SELECT u.user_id::text AS user_id, u.username, u.preferred_question_list, u.preferred_question_yaml_url,
                          COUNT(r.id)::int AS entries, MIN(r.timestamp) AS first, MAX(r.timestamp) AS last
                     FROM users u LEFT JOIN raw_data r ON r.user_id = u.user_id`;

// Every user with how much data they have, most data first.
function listUsers(client: any): Promise<any[]> {
  return client.query(USERS_SQL + " GROUP BY u.user_id ORDER BY entries DESC").then((res: any) => res.rows);
}

// One user's row (as listUsers returns it), or null.
function findUser(client: any, userId: string | number): Promise<any> {
  return client
    .query(USERS_SQL + " WHERE u.user_id = $1::bigint GROUP BY u.user_id", [String(userId)])
    .then((res: any) => res.rows[0] || null);
}

// Renders the report for one user row (from listUsers or findUser) and resolves with the HTML.
function renderReport(client: any, user: any, options?: ReportOptions): Promise<string> {
  const opts = options || {};
  const args = {
    from: opts.from || null,
    to: opts.to || null,
    tz: opts.tz && isValidTz(opts.tz) ? opts.tz : defaultTz(),
    textLimit: opts.textLimit || 2000
  };
  let fromMs: number | null = null;
  let toMs: number | null = null;
  let cmds: any = {};
  const out: any = {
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

  return new Promise<any>(resolve => loadUserCommands(user, resolve))
    .then(c => {
      cmds = c;
      return dateToMs(args.from, args.tz, client);
    })
    .then(ms => {
      fromMs = ms;
      return dateToMs(args.to == null ? null : addDay(args.to), args.tz, client);
    })
    .then(ms => {
      toMs = ms;
      const base = [user.user_id, fromMs, toMs];
      const { meta, groups } = buildMeta(cmds);

      return client
        .query(
          `SELECT key, type, COUNT(*)::int AS n, COUNT(num)::int AS numeric_n,
                  MIN(num) AS min, MAX(num) AS max, COUNT(DISTINCT num)::int AS distinct
             FROM (SELECT key, type, ${NUM} AS num FROM raw_data WHERE ${FILTER} AND key IS NOT NULL) t
            GROUP BY key, type`,
          base
        )
        .then((res: any) => {
          // Summarise every key that has answers
          const summaries: { [key: string]: any } = {};
          res.rows.forEach((r: any) => {
            const s = summaries[r.key] || (summaries[r.key] = { n: 0, numericN: 0, min: Infinity, max: -Infinity, distinct: 0, types: [] });
            s.n += r.n;
            s.numericN += r.numeric_n;
            if (r.min != null) s.min = Math.min(s.min, r.min);
            if (r.max != null) s.max = Math.max(s.max, r.max);
            s.distinct = Math.max(s.distinct, r.distinct);
            s.types.push({ type: r.type, n: r.n });
          });

          const hasLocation = LOCATION_KEYS.every(k => summaries[k]);
          let locationKey: string | null = null;
          Object.keys(meta).forEach(k => {
            if (meta[k].type === "location" && locationKey == null) locationKey = k;
          });

          const typeOf: { [key: string]: string } = {};
          Object.keys(summaries).forEach(k => {
            if (LOCATION_KEYS.indexOf(k) >= 0 && hasLocation) return;
            typeOf[k] = resolveType(k, meta[k], summaries[k]);
          });
          if (hasLocation) {
            if (locationKey == null) locationKey = "location";
            typeOf[locationKey] = "location";
            summaries[locationKey] = summaries.locationLat;
          }

          // Groups: the user's surveys in order, then everything else (importers, retired questions)
          const otherKeys = Object.keys(typeOf)
            .filter(k => !meta[k])
            .sort();
          groups.forEach(g => {
            const keys = g.keys.filter(k => typeOf[k]);
            g.keys.filter(k => !typeOf[k]).forEach(k => out.missing.push({ key: k, title: meta[k].title, group: g.id }));
            if (keys.length) out.groups.push({ id: g.id, title: g.title, description: g.description, keys: keys });
          });
          if (otherKeys.length) {
            out.groups.push({
              id: OTHER_GROUP,
              title: "Other tracked data",
              description: "Answers to questions that are not in your current list, and imported data",
              keys: otherKeys
            });
          }

          Object.keys(typeOf).forEach(k => {
            const m = meta[k];
            const s: any = {
              key: k,
              type: typeOf[k],
              title: m ? m.title : k === "location" ? "Where you shared your location" : k,
              total: summaries[k].n
            };
            if (m && m.buttons && (s.type === "range" || s.type === "boolean")) s.buttons = m.buttons;
            out.series[k] = s;
          });

          const numericKeys = Object.keys(typeOf).filter(k => ["range", "number", "boolean"].indexOf(typeOf[k]) >= 0);
          const textKeys = Object.keys(typeOf).filter(k => typeOf[k] === "text");
          const params = base.concat([args.tz]);

          return Promise.all([
            client.query(
              `SELECT key, to_char(day, 'YYYY-MM-DD') AS day, AVG(num) AS avg, COUNT(*)::int AS n,
                      MIN(num) AS min, MAX(num) AS max,
                      ${[0, 1, 2, 3, 4, 5, 6].map(v => `COUNT(*) FILTER (WHERE num = ${v})::int AS c${v}`).join(", ")}
                 FROM (SELECT key, ${DAY} AS day, ${NUM} AS num FROM raw_data
                        WHERE ${FILTER} AND key = ANY($5::text[])) t
                WHERE num IS NOT NULL AND day IS NOT NULL
                GROUP BY key, day ORDER BY key, day`,
              params.concat([numericKeys])
            ),
            client.query(
              `SELECT key, ts::text AS ts, to_char(day, 'YYYY-MM-DD') AS day, value
                 FROM (SELECT key, ${TS} AS ts, ${DAY} AS day, trim(value) AS value,
                              row_number() OVER (PARTITION BY key ORDER BY ${TS} DESC) AS rn
                         FROM raw_data
                        WHERE ${FILTER} AND key = ANY($5::text[]) AND value IS NOT NULL AND trim(value) <> '') t
                WHERE rn <= $6 ORDER BY key, ts`,
              params.concat([textKeys, args.textLimit])
            ),
            hasLocation
              ? client.query(
                  `SELECT ${TS}::text AS ts, to_char(${DAY}, 'YYYY-MM-DD') AS day, key, ${NUM} AS num
                     FROM raw_data WHERE ${FILTER} AND key = ANY($5::text[]) ORDER BY 1`,
                  params.concat([LOCATION_KEYS])
                )
              : Promise.resolve({ rows: [] }),
            client.query(
              `SELECT to_char(day, 'YYYY-MM-DD') AS day, COUNT(*)::int AS n
                 FROM (SELECT ${DAY} AS day FROM raw_data WHERE ${FILTER}) t
                WHERE day IS NOT NULL GROUP BY day ORDER BY day`,
              params
            )
          ]).then((results: any[]) => {
            const [daily, texts, locs, activity] = results;
            daily.rows.forEach((r: any) => {
              const s = out.series[r.key];
              const row: any[] = [r.day, round(r.avg), r.n, round(r.min), round(r.max)];
              if (s.type === "range") row.push([r.c0, r.c1, r.c2, r.c3, r.c4, r.c5, r.c6]);
              (s.days || (s.days = [])).push(row);
            });
            texts.rows.forEach((r: any) => {
              const s = out.series[r.key];
              (s.entries || (s.entries = [])).push([Number(r.ts), r.day, r.value]);
            });
            if (hasLocation && locationKey) {
              const byTs: { [ts: string]: any } = {};
              locs.rows.forEach((r: any) => {
                if (r.num == null) return;
                const p = byTs[r.ts] || (byTs[r.ts] = { ts: Number(r.ts), day: r.day });
                p[r.key === "locationLat" ? "lat" : "lng"] = r.num;
              });
              out.series[locationKey].points = Object.keys(byTs)
                .map(t => byTs[t])
                .filter(p => p.lat != null && p.lng != null)
                .sort((a, b) => a.ts - b.ts)
                .map(p => [p.ts, p.day, round(p.lat, 5), round(p.lng, 5)]);
              out.series[locationKey].total = out.series[locationKey].points.length;
            }
            out.activity = activity.rows.map((r: any) => [r.day, r.n]);
            return renderHtml(out, user);
          });
        });
    });
}

function round(v: any, digits: number = 4): number | null {
  if (v == null) return null;
  const f = Math.pow(10, digits);
  return Math.round(Number(v) * f) / f;
}

function renderHtml(data: any, user: any): string {
  const template = fs.readFileSync(path.join(__dirname, "template.html"), "utf8");
  const hasMap = Object.keys(data.series).some(k => data.series[k].type === "location");
  const who = user.username ? "@" + user.username : "user " + user.user_id;
  // Escape "<" so no answer text can close the <script> block.
  const json = JSON.stringify(data)
    .replace(/</g, "\\u003c");
  const leaflet = hasMap
    ? '<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" crossorigin="">\n' +
      '<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" crossorigin=""></script>'
    : "";
  const html = template
    .split("__TITLE__")
    .join(escapeHtml("LifeSheet · " + who))
    .split("<!--__HEAD_EXTRA__-->")
    .join(leaflet)
    .split("__DATA__")
    .join(json);

  return html;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" } as any)[c]);
}

module.exports.renderReport = renderReport;
module.exports.listUsers = listUsers;
module.exports.findUser = findUser;
module.exports.defaultTz = defaultTz;
module.exports.isValidTz = isValidTz;

export { ReportOptions };
