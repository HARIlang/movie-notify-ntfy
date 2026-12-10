import {
  cursorTo,
  clearScreenDown,
} from "node:readline";

const TIME_ZONE = "Asia/Kolkata";
const DASHBOARD_WIDTH = 56;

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

function timestamp() {
  return timestampFormatter.format(new Date());
}

function pad(value, width = 20) {
  return String(value).padEnd(width, " ");
}

function divider() {
  return "━".repeat(DASHBOARD_WIDTH);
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

function renderDashboard() {
  if (!dashboard || !process.stdout.isTTY) {
    return;
  }

  const intervalSeconds = Math.round(
    dashboard.intervalMs / 1000,
  );

  const lines = [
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
    `  ${pad("Total API Requests")}: ${dashboard.totalApiRequests}`,
    `  ${pad("Matched Sessions")}: ${dashboard.matchedSessions}`,
    `  ${pad("Current Failures")}: ${dashboard.currentFailures}`,
    "",
    divider(),
    "                  NEXT API REQUEST",
    divider(),
    "",
    `                      ${countdown()}`,
    "",
    `             Next check in ${intervalSeconds} seconds`,
    "",
    divider(),
    `  ${dashboard.lastEvent || "Waiting for booking availability..."}`,
    "",
    `  Status Server: ${dashboard.statusServer}`,
    divider(),
  ];

  // Move cursor to the beginning and clear the old dashboard.
  // This redraws the same terminal area instead of appending new lines.
  cursorTo(process.stdout, 0, 0);
  clearScreenDown(process.stdout);

  process.stdout.write(lines.join("\n"));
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
  };

  if (process.stdout.isTTY && !cursorHidden) {
    process.stdout.write("\x1B[?25l");
    cursorHidden = true;
  }

  if (renderTimer) {
    clearInterval(renderTimer);
  }

  renderDashboard();

  // Display-only countdown refresh.
  // This timer never triggers API requests.
  renderTimer = setInterval(() => {
    renderDashboard();
  }, 1000);
}

export function updateDashboard(patch) {
  if (!dashboard) return;

  Object.assign(dashboard, patch);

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

process.on("exit", () => {
  if (renderTimer) {
    clearInterval(renderTimer);
  }

  if (cursorHidden && process.stdout.isTTY) {
    process.stdout.write("\x1B[?25h");
    cursorHidden = false;
  }
});