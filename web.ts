// Third party dependencies
var http = require("http");
const moment = require("moment");
let postgres = require("./classes/postgres.js");
const reportLink = require("./classes/report_link.js");
const report = require("./visualizer/report.js");

// State
var lastFetchedData = {};

function loadCurrentData(key) {
  console.log(`Refreshing latest ${key} entry...`);

  let query;
  if (key == "gym" || key == "meditated") {
    query =
      "SELECT * FROM raw_data WHERE key = $1 AND value != '0' ORDER BY timestamp DESC LIMIT 1";
  } else {
    query =
      "SELECT * FROM raw_data WHERE key = $1 ORDER BY timestamp DESC LIMIT 1";
  }

  console.log(query);
  postgres.client.query(
    {
      text: query,
      values: [key]
    },
    (err, res) => {
      if (err) {
        console.error(err);
        return;
      }

      let lastRow = res.rows[0];

      if (lastRow != null) {
        lastFetchedData[key] = {
          time: moment(Number(lastRow.timestamp)).format(),
          value: Number(lastRow.value)
        };
      }
    }
  );
}

console.log("Launching up API web server...");

// Periodically refresh the value
let interval = 5 * 60 * 1000;
let keys = [
  "mood",
  "sleepDurationWithings",
  "emailsInbox",
  "weight",
  "gym",
  "macrosCarbs",
  "macrosProtein",
  "macrosFat",
  "weeklyComputerTime",
  "meditated"
];
for (let i = 0; i < keys.length; i++) {
  let key = keys[i];
  setInterval(function() {
    loadCurrentData(key);
  }, interval);

  loadCurrentData(key);

  lastFetchedData[key] = {
    time: null,
    value: null
  };
}

// One-off total computer usage
postgres.client.query(
  {
    text:
      "SELECT SUM(value::int) FROM raw_data WHERE key = 'rescue_time_daily_computer_used'"
  },
  (err, res) => {
    if (err) {
      console.error(err);
      return;
    }

    let hoursComputerUsed = res.rows[0]["sum"] / 60.0;
    // calculate up averages since we don't import RescueTime every day
    let daysDifference = moment().diff(moment("2020-03-22"), "days"); // that's when we imported last
    hoursComputerUsed += daysDifference * 6.5; // average computer usage a day nowadays

    lastFetchedData["totalComputerUsageHours"] = {
      time: moment().format(),
      value: Math.round(hoursComputerUsed)
    };
  }
);

// One-off query to get the total amount of entries
postgres.client.query(
  {
    text: "SELECT COUNT(*) FROM raw_data"
  },
  (err, res) => {
    if (err) {
      console.error(err);
      return;
    }

    lastFetchedData["totalAmountOfEntries"] = {
      time: moment().format(),
      value: Number(res.rows[0]["count"])
    };
  }
);

// Periodically refresh the total amount of entries
interval = 15 * 60 * 1000;
const keysStartingWith = ["rescue_time", "swarm", "weather", "dailySteps"];
function loadKeysCountData(key) {
  const keyPlusHash = key + "%";
  const query = "SELECT COUNT(*) AS value FROM raw_data WHERE key LIKE $1";
  console.log(query);
  postgres.client.query(
    {
      text: query,
      values: [keyPlusHash]
    },
    (err, res) => {
      if (err) {
        console.error(err);
        return;
      }

      let lastRow = res.rows[0];
      if (lastRow != null) {
        lastFetchedData[key] = {
          time: moment().format(),
          value: Number(lastRow.value)
        };
      }
    }
  );
}

for (let i = 0; i < keysStartingWith.length; i++) {
  let key = keysStartingWith[i];
  setInterval(function() {
    loadKeysCountData(key);
  }, interval);

  lastFetchedData[key] = {
    time: null,
    value: null
  };
  loadKeysCountData(key);
}

// One Off to fetch manually entered, and time ranges
postgres.client.query(
  {
    text:
      "SELECT COUNT(*) AS value FROM raw_data WHERE source = 'tag_days' OR source = 'add_time_range'"
  },
  (err, res) => {
    lastFetchedData["timeRanges"] = {
      time: moment().format(),
      value: Number(res.rows[0].value)
    };
  }
);

setInterval(function() {
  postgres.client.query(
    {
      text: "SELECT COUNT(*) AS value FROM raw_data"
    },
    (err, res) => {
      const manually =
        Number(res.rows[0].value) -
        lastFetchedData["timeRanges"].value -
        lastFetchedData["rescue_time"].value -
        lastFetchedData["swarm"].value -
        lastFetchedData["weather"].value -
        lastFetchedData["dailySteps"].value;
      lastFetchedData["manuallyEntered"] = {
        time: moment().format(),
        value: manually
      };
    }
  );
}, 10000);

function updateOverviewTable() {
  const keysForDashboard = ["gym", "veggies", "withingsSleepingHR"];
  let queryToUse = "SELECT";
  const weekTimestamp =
    moment()
      .subtract(7, "days")
      .unix() * 1000;
  const monthTimestamp =
    moment()
      .subtract(30, "days")
      .unix() * 1000;
  const quarterTimestamp =
    moment()
      .subtract(90, "days")
      .unix() * 1000;
  const yearTimestamp =
    moment()
      .subtract(365, "days")
      .unix() * 1000;

  for (let i = 0; i < keysForDashboard.length; i++) {
    let athTimestamp = moment("2019-04-12").unix() * 1000;

    let key = keysForDashboard[i];
    if (key == "mood") {
      athTimestamp = moment("2018-02-01").unix() * 1000;
    }
    queryToUse += `(SELECT ROUND(AVG(value::numeric), 4) FROM raw_data WHERE timestamp > ${weekTimestamp} AND key='${key}') as ${key}Week,`;
    queryToUse += `(SELECT ROUND(AVG(value::numeric), 4) FROM raw_data WHERE timestamp > ${monthTimestamp} AND key='${key}') as ${key}Month,`;
    queryToUse += `(SELECT ROUND(AVG(value::numeric), 4) FROM raw_data WHERE timestamp > ${quarterTimestamp} AND key='${key}') as ${key}Quarter,`;
    queryToUse += `(SELECT ROUND(AVG(value::numeric), 4) FROM raw_data WHERE timestamp > ${yearTimestamp} AND key='${key}') as ${key}Year,`;
    queryToUse += `(SELECT ROUND(AVG(value::numeric), 4) FROM raw_data WHERE timestamp > ${athTimestamp} AND key='${key}') as ${key}AllTime,`;
    queryToUse += `(SELECT COUNT(value::numeric) FROM raw_data WHERE timestamp > ${weekTimestamp} AND key='${key}') as ${key}WeekCount,`;
    queryToUse += `(SELECT COUNT(value::numeric) FROM raw_data WHERE timestamp > ${monthTimestamp} AND key='${key}') as ${key}MonthCount,`;
    queryToUse += `(SELECT COUNT(value::numeric) FROM raw_data WHERE timestamp > ${quarterTimestamp} AND key='${key}') as ${key}QuarterCount,`;
    queryToUse += `(SELECT COUNT(value::numeric) FROM raw_data WHERE timestamp > ${yearTimestamp} AND key='${key}') as ${key}YearCount,`;
    queryToUse += `(SELECT COUNT(value::numeric) FROM raw_data WHERE timestamp > ${athTimestamp} AND key='${key}') as ${key}AllTimeCount`;

    if (i != keysForDashboard.length - 1) {
      queryToUse += ",";
    }
  }
  console.log(queryToUse);
  postgres.client.query(
    {
      text: queryToUse
    },
    (err, res) => {
      lastFetchedData["overviewTable"] = {
        time: moment().format(),
        value: res.rows[0]
      };
    }
  );
}
setInterval(updateOverviewTable, 60 * 60 * 1000);
updateOverviewTable();

// Reports are personal: never cache them, never index them, and never send the
// signed URL on as a Referer (the page loads map tiles from other sites).
const REPORT_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff"
};

function sendMessagePage(res, status, title, message) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  res.writeHead(status, REPORT_HEADERS);
  res.end(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${esc(title)}</title><style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#191919}` +
      `@media (prefers-color-scheme:dark){body{background:#111;color:#efefef}}p{color:#888}</style></head>` +
      `<body><h1>${esc(title)}</h1><p>${esc(message)}</p></body></html>`
  );
}

// GET /report/<user id>/<expiry>/<signature>[?tz=Area/City]: the links the bot sends for /visualize
function serveReport(req, res, pathname, searchParams) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { Allow: "GET, HEAD" });
    return res.end();
  }
  const check = reportLink.verifyPath(pathname);
  if (check.status === "expired") {
    return sendMessagePage(res, 410, "This link has expired", "Send /visualize to the bot again to get a fresh link to your report.");
  }
  if (check.status === "unconfigured") {
    return sendMessagePage(res, 503, "Reports are not set up", "The server has no key to check report links with.");
  }
  if (check.status !== "ok") {
    return sendMessagePage(res, 404, "Report not found", "This link is not valid. Send /visualize to the bot to get a link to your report.");
  }
  const tzParam = searchParams.get("tz");
  const tz = tzParam && report.isValidTz(tzParam) ? tzParam : process.env.REPORT_TZ || undefined;
  report
    .findUser(postgres.client, check.userId)
    .then(user => {
      if (!user) {
        return sendMessagePage(res, 404, "Nothing to show yet", "Answer a few questions in the bot first, then send /visualize again.");
      }
      return report.renderReport(postgres.client, user, { tz: tz }).then(html => {
        res.writeHead(200, REPORT_HEADERS);
        res.end(req.method === "HEAD" ? undefined : html);
      });
    })
    .catch(err => {
      console.error("Rendering report failed for user " + check.userId, err);
      sendMessagePage(res, 500, "Something went wrong", "The report could not be built right now. Please try again in a minute.");
    });
}

// Only reachable from this machine by default (put a reverse proxy in front). Hosts that route
// traffic to the process themselves, such as Heroku, Railway or a container, need HOST=0.0.0.0.
const PORT = Number(process.env.PORT) || 3139;
const HOST = process.env.HOST || "127.0.0.1";

http
  .createServer(function(req, res) {
    let parsed = null;
    try {
      parsed = new URL(req.url || "/", "http://localhost");
    } catch (e) {}
    if (parsed && parsed.pathname.indexOf("/report/") === 0) {
      return serveReport(req, res, parsed.pathname, parsed.searchParams);
    }

    // Verify the GET parameter "password" includes our keyphrase
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers":
        "Origin, X-Requested-With, Content-Type, Accept"
    });
    res.write(JSON.stringify(lastFetchedData));
    return res.end();
  })
  .listen(PORT, HOST, () => console.log(`web.js listening on http://${HOST}:${PORT}`));

export {};
