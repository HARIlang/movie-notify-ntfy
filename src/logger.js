
import {
  cursorTo,
  clearScreenDown,
} from "node:readline";

const TIME_ZONE = "Asia/Kolkata";
const DASHBOARD_WIDTH = 100;
const COUNTDOWN_INTERVAL_MS = 1000;

const timestampFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: TIME_ZONE,
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: true,
});

let dashboard = null;
let renderTimer = null;
let cursorHidden = false;
let countdownRow = -1;
let runningDurationRow = -1;
let dashboardBottomRow = 0;

function timestamp() {
  return timestampFormatter.format(new Date());
}

function pad(value, width = 20) {
  return String(value).padEnd(width, " ");
}

function divider() {
  return "━".repeat(56);
}

function countdown() {
  if (!dashboard?.nextCheckAt) {
    return "--:--";
  }

  const remainingMs = Math.max(
    0,
    dashboard.nextCheckAt - Date.now(),
  );

  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatRunningDuration() {
  if (!dashboard?.startedAt) {
    return "0 secs";
  }

  const elapsedSeconds = Math.floor(
    (Date.now() - dashboard.startedAt) / 1000,
  );

  const days = Math.floor(elapsedSeconds / 86400);
  const hours = Math.floor((elapsedSeconds % 86400) / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;

  const parts = [];

  if (days > 0) {
    parts.push(`${days} ${days === 1 ? "day" : "days"}`);
  }

  if (hours > 0) {
    parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  }

  if (minutes > 0) {
    parts.push(`${minutes} ${minutes === 1 ? "min" : "mins"}`);
  }

  if (seconds > 0 || parts.length === 0) {
    parts.push(`${seconds} secs`);
  }

  return parts.join(" ");
}

function apiStatusDisplay() {
  switch (dashboard.apiStatus) {
    case "HEALTHY":
      return "🟢 HEALTHY";
    case "ERROR":
      return "🔴 ERROR";
    default:
      return "🟡 CHECKING";
  }
}

function bookingStatusDisplay() {
  switch (dashboard.bookingStatus) {
    case "AVAILABLE":
      return "🟢 AVAILABLE";
    case "NOT AVAILABLE":
      return "⚪ NOT AVAILABLE";
    case "CHECK FAILED":
      return "🔴 CHECK FAILED";
    default:
      return "🟡 CHECKING";
  }
}

function buildDashboardLines() {
  const intervalSeconds = Math.round(
    dashboard.intervalMs / 1000,
  );

  const countdownLine = `                      ${countdown()}`;

  const runningDurationLine =
    `  ${pad("Running Duration")}: ${formatRunningDuration()}`;

  return [
    divider(),
    "                 MOVIE TICKET MONITOR",
    divider(),
    "",
    `  ${pad("Movie ID")}: ${dashboard.movieId}`,
    `  ${pad("Target Date")}: ${dashboard.targetDate}`,
    `  ${pad("Provider")}: ${dashboard.provider}`,
    "",
    divider(),
    "                  LIVE MONITORING",
    divider(),
    "",
    `  ${pad("Monitor Status")}: 🟢 RUNNING`,
    `  ${pad("API Status")}: ${apiStatusDisplay()}`,
    `  ${pad("Booking Status")}: ${bookingStatusDisplay()}`,
    "",
    runningDurationLine,
    "",
    `  ${pad("Total API Requests")}: ${dashboard.totalApiRequests}`,
    `  ${pad("Matched Sessions")}: ${dashboard.matchedSessions}`,
    `  ${pad("Current Failures")}: ${dashboard.currentFailures}`,
    "",
    divider(),
    "                  NEXT API REQUEST",
    divider(),
    "",
    countdownLine,
    "",
    `  Status Server: ${dashboard.statusServer}`,
    "",
    divider(),
    `  ${dashboard.lastEvent || "Waiting for booking availability..."}`,
    "",
    `  Next check in ${intervalSeconds} seconds`,
    divider(),
  ];
}

function renderDashboard() {
  if (!dashboard || !process.stdout.isTTY) {
    return;
  }

  const lines = buildDashboardLines();

  countdownRow = lines.findIndex(
    (line) => line === `                      ${countdown()}`,
  );

  runningDurationRow = lines.findIndex(
    (line) => line.startsWith(`  ${pad("Running Duration")}:`),
  );

  dashboardBottomRow = lines.length - 1;

  cursorTo(process.stdout, 0, 0);
  clearScreenDown(process.stdout);

  process.stdout.write(lines.join("\n"));
}

function renderCountdown() {
  if (
    !dashboard ||
    !process.stdout.isTTY
  ) {
    return;
  }

  if (countdownRow >= 0) {
    const countdownLine = `                      ${countdown()}`;

    // Update only the countdown row.
    cursorTo(process.stdout, 0, countdownRow);

    process.stdout.write(
      countdownLine.padEnd(DASHBOARD_WIDTH, " "),
    );
  }

  if (runningDurationRow >= 0) {
    const runningDurationLine =
      `  ${pad("Running Duration")}: ${formatRunningDuration()}`;

    // Update only the running duration row.
    cursorTo(process.stdout, 0, runningDurationRow);

    process.stdout.write(
      runningDurationLine.padEnd(DASHBOARD_WIDTH, " "),
    );
  }

  // Keep the cursor at the bottom of the dashboard.
  cursorTo(process.stdout, 0, dashboardBottomRow);
}

function setLastEvent(level, message) {
  if (!dashboard) return;

  dashboard.lastEvent =
    `[${level}] ${String(message).replace(/\s+/g, " ").trim()}`;

  renderDashboard();
}

function log(level, message) {
  if (dashboard && process.stdout.isTTY) {
    setLastEvent(level, message);
    return;
  }

  console.log(`[${timestamp()}] [${level}] ${message}`);
}

export function configureDashboard(config) {
  dashboard = {
    ...config,

    totalApiRequests: 0,
    matchedSessions: "N/A",
    currentFailures: 0,

    apiStatus: "CHECKING",
    bookingStatus: "CHECKING",

    nextCheckAt: null,
    lastEvent: "Waiting for booking availability...",

    // Running duration starts from server initialization.
    startedAt: Date.now(),
  };

  if (process.stdout.isTTY && !cursorHidden) {
    process.stdout.write("\x1B[?25l");
    cursorHidden = true;
  }

  if (renderTimer) {
    clearInterval(renderTimer);
    renderTimer = null;
  }

  renderDashboard();

  // Countdown and running duration only.
  // Never triggers an API request.
  if (process.stdout.isTTY) {
    renderTimer = setInterval(
      renderCountdown,
      COUNTDOWN_INTERVAL_MS,
    );
  }
}

export function updateDashboard(patch) {
  if (!dashboard) return;

  Object.assign(dashboard, patch);

  // Full redraw only when dashboard data changes.
  renderDashboard();
}

export const logger = {
  info(message) {
    log("INFO", message);
  },

  success(message) {
    log("SUCCESS", message);
  },

  warn(message) {
    log("WARN", message);
  },

  error(message) {
    log("ERROR", message);
  },

  provider(name, kind, matched, failures, reason = null) {
    const details = [
      `Matched Sessions: ${matched}`,
      `Failures: ${failures}`,
    ];

    log(
      kind.toUpperCase(),
      `${name}${reason ? ` — ${reason}` : ""}; ${details.join("; ")}`,
    );
  },

  divider() {
    if (dashboard) {
      renderDashboard();
      return;
    }

    console.log(divider());
  },
};

function cleanupDashboard() {
  if (renderTimer) {
    clearInterval(renderTimer);
    renderTimer = null;
  }

  if (cursorHidden && process.stdout.isTTY) {
    process.stdout.write("\x1B[?25h");
    cursorHidden = false;
  }
}

process.on("exit", cleanupDashboard);
