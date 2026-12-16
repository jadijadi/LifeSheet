// LifeSheet data visualizer: writes a user's report (see report.ts) to an HTML file.
//
// Reads one user's answers from Postgres, works out the type of every tracked
// question (range, number, boolean, text, location) and writes a single,
// self-contained HTML report with a chart picked for each type.
//
// Usage:
//   DATABASE_URL=postgres://... node visualizer/visualize.js --user <telegram user id>
//   node visualizer/visualize.js --list-users
//   node visualizer/visualize.js --user 123 --from 2025-01-01 --to 2025-12-31 --out me.html
//
declare var require: any;
declare var process: any;
declare var __dirname: string;

const fs = require("fs");
const path = require("path");
const { Client } = require("pg");
const report = require("./report.js");

interface Args {
  user: string | null;
  out: string | null;
  from: string | null;
  to: string | null;
  tz: string;
  textLimit: number;
  listUsers: boolean;
  help: boolean;
}

const HELP = `LifeSheet visualizer: turns one user's answers into an HTML report.

Usage: node visualizer/visualize.js [options]

  --user <id>       Telegram user id to report on (optional if only one user has data)
  --out <file>      Output HTML file (default: reports/lifesheet-<user>.html)
  --from <date>     Only include answers on or after this date (YYYY-MM-DD)
  --to <date>       Only include answers on or before this date (YYYY-MM-DD)
  --tz <zone>       Time zone used to assign answers to days (default: ${report.defaultTz()})
  --text-limit <n>  Most recent text answers kept per question (default: 2000)
  --list-users      List users and how much data each has, then exit
  --help            Show this help

Needs DATABASE_URL, like the bot and the worker.`;

function parseArgs(argv: string[]): Args {
  const args: Args = {
    user: null,
    out: null,
    from: null,
    to: null,
    tz: report.defaultTz(),
    textLimit: 2000,
    listUsers: false,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v == null) fail("Missing value for " + a);
      return v;
    };
    if (a === "--user") args.user = next();
    else if (a === "--out") args.out = next();
    else if (a === "--from") args.from = next();
    else if (a === "--to") args.to = next();
    else if (a === "--tz") args.tz = next();
    else if (a === "--text-limit") args.textLimit = parseInt(next(), 10) || 2000;
    else if (a === "--list-users") args.listUsers = true;
    else if (a === "--help" || a === "-h") args.help = true;
    else fail("Unknown option " + a + "\n\n" + HELP);
  }
  [args.from, args.to].forEach(d => {
    if (d != null && !/^\d{4}-\d{2}-\d{2}$/.test(d)) fail("Dates must look like YYYY-MM-DD, got " + d);
  });
  return args;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
  throw new Error(message);
}
// ---------------------------------------------------------------------------

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set (see .key_sample).");

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  const done = (code: number) => client.end().then(() => process.exit(code), () => process.exit(code));

  client
    .connect()
    .then(() => report.listUsers(client))
    .then((users: any[]) => {
      if (args.listUsers) {
        printUsers(users);
        return done(0);
      }
      let user = null;
      if (args.user != null) {
        user = users.find((u: any) => u.user_id === String(args.user) || u.username === args.user);
        if (!user) {
          console.error("No user " + args.user + ". Known users:");
          printUsers(users);
          return done(1);
        }
      } else {
        const withData = users.filter((u: any) => u.entries > 0);
        if (withData.length !== 1) {
          console.error(
            withData.length === 0 ? "No user has any data yet." : "Several users have data: pick one with --user <id>."
          );
          printUsers(users);
          return done(1);
        }
        user = withData[0];
      }
      if (!report.isValidTz(args.tz)) fail("Unknown time zone " + args.tz);
      return report.renderReport(client, user, args).then((html: string) => {
        const file = path.resolve(args.out || path.join("reports", "lifesheet-" + user.user_id + ".html"));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, html);
        console.log("Wrote " + file);
        return done(0);
      });
    })
    .catch((err: any) => {
      console.error(err && err.stack ? err.stack : err);
      return done(1);
    });
}

function printUsers(users: any[]) {
  users.forEach(u => {
    const range =
      u.entries > 0
        ? new Date(Number(u.first)).toISOString().slice(0, 10) + " → " + new Date(Number(u.last)).toISOString().slice(0, 10)
        : "no data";
    console.error("  " + u.user_id + "  " + (u.username ? "@" + u.username : "(no username)") + "  " + u.entries + " entries  " + range);
  });
}

main();

export {};
