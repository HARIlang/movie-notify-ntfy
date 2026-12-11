#!/usr/bin/env node

// Entry point. Runs one check across every configured provider (default), or loops
// forever with a status server (--loop).

import { createServer } from "node:http";
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { loadConfig } from "./config.js";
import { localDate } from "./lib.js";
import { logger, configureDashboard, updateDashboard } from "./logger.js";

import {
  decideProvider,
  decideGlobal,
  defaultState,
  providerState,
  heartbeatDue,
  notify,
} from "./monitor.js";

// Last tick per provider, surfaced by the status server.
const lastTick = {};

// Live dashboard metrics. API requests count provider check() calls made by
// the monitoring loop; optional showDates probes and forced status-server
// checks are intentionally excluded.
const dashboardProviders = new Map();
let totalApiRequests = 0;

function refreshDashboardMetrics() {
  const entries = [...dashboardProviders.values()];
  const hasFailure = entries.some((item) => item.apiStatus === "ERROR");
  const hasSuccessfulCheck = entries.some((item) => item.apiStatus === "HEALTHY");
  const hasAvailable = entries.some((item) => item.bookingStatus === "AVAILABLE");

  const matchedSessions = hasFailure
    ? "N/A"
    : entries.reduce((total, item) => total + (item.matchedSessions ?? 0), 0);

  const currentFailures = entries.reduce(
    (total, item) => total + (item.failures ?? 0),
    0,
  );

  updateDashboard({
    totalApiRequests,
    matchedSessions,
    currentFailures,
    apiStatus: hasFailure ? "ERROR" : hasSuccessfulCheck ? "HEALTHY" : "CHECKING",
    bookingStatus: hasAvailable
      ? "AVAILABLE"
      : hasFailure
        ? "CHECK FAILED"
        : hasSuccessfulCheck
          ? "NOT AVAILABLE"
          : "CHECKING",
  });
}

function getMovieIds(cfg) {
  return cfg.providers
    .map((p) => p.eventCode ?? p.contentId)
    .filter(Boolean)
    .join(" + ") || "Not configured";
}

function readState(cfg) {
  try {
    return {
      ...defaultState(),
      ...JSON.parse(readFileSync(cfg.statePath, "utf8")),
    };
  } catch {
    return defaultState();
  }
}

function writeState(cfg, state) {
  mkdirSync(dirname(cfg.statePath), { recursive: true });

  const tmp = cfg.statePath + ".tmp";

  writeFileSync(tmp, JSON.stringify(state, null, 1));
  renameSync(tmp, cfg.statePath);
}

/**
 * Routes provider requests through a SOCKS5 proxy.
 * Notifications stay direct.
 */
async function attachProxy(cfg) {
  if (!cfg.proxyUrl) return;

  const u = new URL(cfg.proxyUrl);

  const { socksDispatcher } = await import("fetch-socks");
  const { fetch: undiciFetch } = await import("undici");

  globalThis.fetch = undiciFetch;

  cfg.dispatcher = socksDispatcher({
    type: 5,
    host: u.hostname,
    port: Number(u.port),
    ...(u.username
      ? {
          userId: decodeURIComponent(u.username),
          password: decodeURIComponent(u.password),
        }
      : {}),
  });

  logger.info(`Checks routed via SOCKS5 ${u.hostname}:${u.port}`);
}

/** Check one provider and return its alerts plus the next sub-state. */
async function tickProvider(cfg, p, state, now) {
  const pstate = providerState(state, p.key);

  let probeMax = null;

  if (
    p.module.probeShowDates &&
    heartbeatDue(state, now, cfg) &&
    !pstate.brokenAlerted
  ) {
    try {
      probeMax = await p.module.probeShowDates(
        cfg,
        p,
        localDate(now, cfg.tzOffsetMinutes),
      );
    } catch (err) {
      logger.error(
        `[${p.key}] showDates probe failed (best-effort): ${err.message}`,
      );
    }
  }

  let input;

  try {
    totalApiRequests += 1;
    updateDashboard({ totalApiRequests });
    const res = await p.module.check(cfg, p, cfg.targetDate);

    input =
      res.kind === "open"
        ? {
            kind: "open",
            extract: p.module.extract(res.data, cfg, p),
            now,
            probeMax,
          }
        : {
            kind: "closed",
            now,
            probeMax,
            note: res.note ?? null,
          };
  } catch (err) {
    input = {
      kind: "error",
      reason: String(err.message ?? err),
      now,
      probeMax,
    };
  }

  const { baseState, alerts } = decideProvider(pstate, input, cfg, p);

  lastTick[p.key] = {
    at: new Date().toISOString(),
    kind: input.kind,
    reason: input.reason ?? input.note ?? null,
  };

  const matched = input.extract?.matched?.length ?? 0;
  const hasAvailableSession = (input.extract?.matched ?? []).some(
    (session) => session.availability === "AVAILABLE",
  );

  dashboardProviders.set(p.key, {
    apiStatus: input.kind === "error" ? "ERROR" : "HEALTHY",
    matchedSessions: input.kind === "error" ? null : matched,
    failures: baseState.failures,
    bookingStatus:
      input.kind === "error"
        ? "CHECK FAILED"
        : hasAvailableSession
          ? "AVAILABLE"
          : "NOT AVAILABLE",
  });
  refreshDashboardMetrics();

  return {
    pstate: baseState,
    alerts,
    input,
  };
}

/**
 * Build one notification representing the initial status of all providers.
 */
function createInitialNotification(cfg, results) {
  const available = results.some(
    ({ status }) => status === "AVAILABLE",
  );

  const failed = results.some(
    ({ status }) => status === "CHECK FAILED",
  );

  const overallStatus = available
    ? "AVAILABLE"
    : failed
      ? "CHECK FAILED"
      : "NOT AVAILABLE";

  const priority =
    overallStatus === "AVAILABLE"
      ? "5"
      : overallStatus === "CHECK FAILED"
        ? "4"
        : "3";

  const tags =
    overallStatus === "AVAILABLE"
      ? "white_check_mark,movie_camera"
      : overallStatus === "CHECK FAILED"
        ? "warning"
        : "hourglass";

  const title =
    overallStatus === "AVAILABLE"
      ? "Movie Booking Available"
      : overallStatus === "CHECK FAILED"
        ? "Movie Availability Check Failed"
        : "Movie Booking Not Available";

  const providerLines = results.map(
    ({ label, status, details }) =>
      `${label}: ${status}${details ? `\n${details}` : ""}`,
  );

  // Collect unique movie names from the configured providers.
  const movieNames = [
    ...new Set(
      results
        .map(({ movie }) => movie?.trim())
        .filter(Boolean),
    ),
  ];

  const body = [
    "MOVIE TICKET MONITOR",
    "",
    `Movie Name: ${movieNames.join(" + ") || "Unknown movie"}`,
    `Movie ID: ${getMovieIds(cfg)}`,
    `Target Date: ${cfg.targetDate}`,
    `Provider: ${cfg.providers.map((p) => p.label).join(" + ")}`,
    "",
    `Initial Status: ${overallStatus}`,
    "",
    ...providerLines,
    "",
    "Monitoring: ACTIVE",
    `Check Interval: ${cfg.intervalMs / 1000} seconds`,
    "",
    "You will be notified when availability changes.",
  ].join("\n");

  return {
    title,
    priority,
    tags,
    click: cfg.bookingUrl,
    body,
  };
}

/**
 * Execute one monitoring tick.
 *
 * initialStatus=true sends one startup status notification first, then
 * sends any first-tick provider alerts as separate notifications.
 */
export async function tick(cfg, { initialStatus = false } = {}) {
  const now = new Date();

  const state = readState(cfg);

  if (state.retired) {
    logger.warn("Monitor is retired.");
    return "retired";
  }

  const merged = structuredClone(state);

  merged.providers ??= {};

  const summaries = [];
  const initialResults = [];
  const initialPatches = [];

  const expired = now.getTime() >= Date.parse(cfg.expiryUtc);

  const send = async (alert, apply) => {
    try {
      await notify(cfg, alert);

      apply();

      logger.success(`Alert sent: ${alert.title}`);
    } catch (err) {
      logger.error(
        `Notify failed for "${alert.title}" (will retry): ${err.message}`,
      );
    }
  };

  if (!expired) {
    for (const p of cfg.providers) {
      const { pstate, alerts, input } = await tickProvider(
        cfg,
        p,
        state,
        now,
      );

      merged.providers[p.key] = pstate;

      if (initialStatus) {
        const matched = input.extract?.matched ?? [];

        const hasAvailableSession = matched.some(
          (session) => session.availability === "AVAILABLE",
        );

        const status =
          input.kind === "error"
            ? "CHECK FAILED"
            : hasAvailableSession
              ? "AVAILABLE"
              : "NOT AVAILABLE";

        const details =
          input.kind === "error"
            ? `Reason: ${input.reason}`
            : hasAvailableSession
              ? `${matched.filter((s) => s.availability === "AVAILABLE").length} bookable session(s) detected.`
              : "No confirmed bookable matching sessions found.";

        initialResults.push({
          label: p.label,
          movie: input.extract?.movie ?? null,
          status,
          details,
        });

        // Keep first-tick provider alerts separate from the startup summary.
        // Their state patches are applied only after each alert is delivered.
        for (const alert of alerts) {
          initialPatches.push({
            provider: p.key,
            alert,
          });
        }
      } else {
        for (const alert of alerts) {
          await send(alert, () => {
            merged.providers[p.key] = {
              ...merged.providers[p.key],
              ...alert.statePatch,
            };
          });
        }
      }

      summaries.push({
        label: p.label,
        kind:
          input.kind === "error"
            ? "checks failing"
            : merged.providers[p.key].lastGood?.kind,
        showDatesMax: merged.providers[p.key].lastGood?.showDatesMax,
        note: merged.providers[p.key].lastGood?.note,
      });
    }
  } else {
    logger.warn("Monitoring target date has expired.");
  }

  // Send the startup status notification first. Any provider availability
  // alerts collected during this tick are sent separately afterward.
  if (initialStatus) {
    const results = expired
      ? [{
          label: "Monitor",
          status: "CHECK FAILED",
          details: "The monitoring target date has expired.",
        }]
      : initialResults;

    const startupAlert = createInitialNotification(cfg, results);

    try {
      await notify(cfg, startupAlert);

      logger.success(
        `Initial status notification sent: ${startupAlert.title}`,
      );

      // Send first-tick availability alerts separately, after the startup
      // status notification. Apply each state patch only after delivery.
      for (const item of initialPatches) {
        await send(item.alert, () => {
          merged.providers[item.provider] = {
            ...merged.providers[item.provider],
            ...item.alert.statePatch,
          };
        });
      }
    } catch (err) {
      logger.error(
        `Initial status notification failed: ${err.message}`,
      );
    }
  }

  const global = decideGlobal(state, cfg, now, summaries);

  Object.assign(merged, global.baseState, {
    providers: merged.providers,
  });

  if (initialStatus) {
    // Do not send separate heartbeat/retirement notifications during
    // the startup tick. Provider availability alerts were handled above.
    if (expired) {
      for (const alert of global.alerts) {
        Object.assign(merged, alert.statePatch);
      }
    }
  } else {
    for (const alert of global.alerts) {
      await send(alert, () => Object.assign(merged, alert.statePatch));
    }
  }

  if (JSON.stringify(merged) !== JSON.stringify(state)) {
    try {
      writeState(cfg, merged);
    } catch (err) {
      logger.error(
        `State write failed (may duplicate pushes): ${err.message}`,
      );
    }
  }

  return merged.retired ? "retired" : "ok";
}

function printStartupBanner(cfg) {
  configureDashboard({
    movieId: getMovieIds(cfg),
    targetDate: cfg.targetDate,
    provider: cfg.providers.map((p) => p.label).join(" + "),
    intervalMs: cfg.intervalMs,
    statusServer: `http://localhost:${cfg.port}`,
  });

  logger.info("Monitor started");
}


function startStatusServer(cfg) {
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const send = (code, obj) => {
        res.writeHead(code, {
          "content-type": "application/json; charset=utf-8",
        });

        res.end(JSON.stringify(obj, null, 1));
      };

      try {
        const url = new URL(req.url, "http://localhost");

        if (url.pathname === "/healthz") {
          return send(200, { ok: true });
        }

        const state = readState(cfg);

        const out = {
          now: new Date().toISOString(),
          targetDate: cfg.targetDate,

          watching: Object.fromEntries(
            cfg.providers.map((p) => [
              p.key,
              {
                movie: p.contentId ?? p.eventCode,
                variant:
                  p.movieCode ||
                  p.language ||
                  "(any language/format variant)",
                venue: p.venueId || "(any venue)",
                format:
                  [p.formatTag, p.formatMatch].filter(Boolean).join(" or ") ||
                  "(any format)",
              },
            ]),
          ),

          proxied: Boolean(cfg.dispatcher),
          retired: state.retired,
          lastTick,
          state,
        };

        if (url.searchParams.get("force") === "1") {
          out.live = {};

          for (const p of cfg.providers) {
            try {
              const r = await p.module.check(cfg, p, cfg.targetDate);

              out.live[p.key] =
                r.kind === "open"
                  ? {
                      kind: "open",
                      ...p.module.extract(r.data, cfg, p),
                    }
                  : { kind: "closed" };
            } catch (err) {
              out.live[p.key] = {
                kind: "error",
                reason: String(err.message ?? err),
              };
            }
          }
        }

        send(200, out);
      } catch (err) {
        send(500, {
          error: String(err.message ?? err),
        });
      }
    });

    server.once("error", reject);

    server.listen(0, "0.0.0.0", () => {
      const actualPort = server.address().port;

      cfg.port = actualPort;

      logger.success(`Status server running on port ${actualPort}`);

      resolve(actualPort);
    });
  });
}



const cfg = loadConfig();

await attachProxy(cfg);

if (process.argv.includes("--loop")) {
  await startStatusServer(cfg);

  printStartupBanner(cfg);

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      logger.warn(`Received ${sig}. Stopping monitor.`);
      process.exit(0);
    });
  }

  let firstTick = true;

  for (;;) {
    const result = await tick(cfg, {
      initialStatus: firstTick,
    }).catch((err) => {
      logger.error(`Tick crashed: ${err.message ?? err}`);
      return "crash";
    });

    if (result === "crash") {
      updateDashboard({ nextCheckAt: Date.now() + cfg.intervalMs });
      await new Promise((resolve) => setTimeout(resolve, cfg.intervalMs));
      continue;
    }

    firstTick = false;

    if (result === "retired") {
      logger.warn("Monitor stopped because it is retired.");
      break;
    }

    // Display-only countdown. The existing loop remains the sole scheduler
    // and performs the next API check after this timeout completes.
    updateDashboard({ nextCheckAt: Date.now() + cfg.intervalMs });
    await new Promise((resolve) => setTimeout(resolve, cfg.intervalMs));
  }
} else {
  logger.info(`Running one-time check for Movie ID: ${getMovieIds(cfg)}`);
  await tick(cfg);
}