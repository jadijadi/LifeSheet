"use strict";
exports.__esModule = true;
var fs = require("fs");
var path = require("path");
var Client = require("pg").Client;
var report = require("./report.js");
var HELP = "LifeSheet visualizer: turns one user's answers into an HTML report.\n\nUsage: node visualizer/visualize.js [options]\n\n  --user <id>       Telegram user id to report on (optional if only one user has data)\n  --out <file>      Output HTML file (default: reports/lifesheet-<user>.html)\n  --from <date>     Only include answers on or after this date (YYYY-MM-DD)\n  --to <date>       Only include answers on or before this date (YYYY-MM-DD)\n  --tz <zone>       Time zone used to assign answers to days (default: " + report.defaultTz() + ")\n  --text-limit <n>  Most recent text answers kept per question (default: 2000)\n  --list-users      List users and how much data each has, then exit\n  --help            Show this help\n\nNeeds DATABASE_URL, like the bot and the worker.";
function parseArgs(argv) {
    var args = {
        user: null,
        out: null,
        from: null,
        to: null,
        tz: report.defaultTz(),
        textLimit: 2000,
        listUsers: false,
        help: false
    };
    var _loop_1 = function (i) {
        var a = argv[i];
        var next = function () {
            var v = argv[++i];
            if (v == null)
                fail("Missing value for " + a);
            return v;
        };
        if (a === "--user")
            args.user = next();
        else if (a === "--out")
            args.out = next();
        else if (a === "--from")
            args.from = next();
        else if (a === "--to")
            args.to = next();
        else if (a === "--tz")
            args.tz = next();
        else if (a === "--text-limit")
            args.textLimit = parseInt(next(), 10) || 2000;
        else if (a === "--list-users")
            args.listUsers = true;
        else if (a === "--help" || a === "-h")
            args.help = true;
        else
            fail("Unknown option " + a + "\n\n" + HELP);
        out_i_1 = i;
    };
    var out_i_1;
    for (var i = 0; i < argv.length; i++) {
        _loop_1(i);
        i = out_i_1;
    }
    [args.from, args.to].forEach(function (d) {
        if (d != null && !/^\d{4}-\d{2}-\d{2}$/.test(d))
            fail("Dates must look like YYYY-MM-DD, got " + d);
    });
    return args;
}
function fail(message) {
    console.error(message);
    process.exit(1);
    throw new Error(message);
}
function main() {
    var args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log(HELP);
        return;
    }
    if (!process.env.DATABASE_URL)
        fail("DATABASE_URL is not set (see .key_sample).");
    var client = new Client({ connectionString: process.env.DATABASE_URL });
    var done = function (code) { return client.end().then(function () { return process.exit(code); }, function () { return process.exit(code); }); };
    client
        .connect()
        .then(function () { return report.listUsers(client); })
        .then(function (users) {
        if (args.listUsers) {
            printUsers(users);
            return done(0);
        }
        var user = null;
        if (args.user != null) {
            user = users.find(function (u) { return u.user_id === String(args.user) || u.username === args.user; });
            if (!user) {
                console.error("No user " + args.user + ". Known users:");
                printUsers(users);
                return done(1);
            }
        }
        else {
            var withData = users.filter(function (u) { return u.entries > 0; });
            if (withData.length !== 1) {
                console.error(withData.length === 0 ? "No user has any data yet." : "Several users have data: pick one with --user <id>.");
                printUsers(users);
                return done(1);
            }
            user = withData[0];
        }
        if (!report.isValidTz(args.tz))
            fail("Unknown time zone " + args.tz);
        return report.renderReport(client, user, args).then(function (html) {
            var file = path.resolve(args.out || path.join("reports", "lifesheet-" + user.user_id + ".html"));
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, html);
            console.log("Wrote " + file);
            return done(0);
        });
    })["catch"](function (err) {
        console.error(err && err.stack ? err.stack : err);
        return done(1);
    });
}
function printUsers(users) {
    users.forEach(function (u) {
        var range = u.entries > 0
            ? new Date(Number(u.first)).toISOString().slice(0, 10) + " → " + new Date(Number(u.last)).toISOString().slice(0, 10)
            : "no data";
        console.error("  " + u.user_id + "  " + (u.username ? "@" + u.username : "(no username)") + "  " + u.entries + " entries  " + range);
    });
}
main();
//# sourceMappingURL=visualize.js.map