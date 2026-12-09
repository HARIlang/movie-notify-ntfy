
import { localDate, localMinutes } from "./lib.js";

/**
 * Consecutive successful checks a previously announced show must be absent
 * before it is forgotten.
 */
export const REARM_AFTER = 3;

export function defaultProviderState() {
  return {
    dateOpenAlerted: false,
    sidsAlerted: {},
    missing: {},
    closedTicks: 0,
    failures: 0,
    brokenAlerted: false,
    lastGood: null,
  };
}

export function defaultState() {
  return {
    hbDate: "",
    retired: false,
    providers: {},
  };
}

export function providerState(state, key) {
  return {
    ...defaultProviderState(),
    ...((state.providers ?? {})[key] ?? {}),
  };
}

export function heartbeatDue(state, now, cfg) {
  if (cfg.heartbeatHour < 0) return false;

  return (
    localMinutes(now, cfg.tzOffsetMinutes) >= cfg.heartbeatHour * 60 &&
    state.hbDate !== localDate(now, cfg.tzOffsetMinutes)
  );
}

/** Format YYYY-MM-DD without local timezone shifting the date. */
function formatTargetDate(date) {
  const parsed = new Date(`${date}T00:00:00.000Z`);

  if (Number.isNaN(parsed.getTime())) return date;

  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(parsed);
}

/**
 * Format category information for one showtime.
 */
function formatCategoryLines(session) {
  const categories = Array.isArray(session?.categories)
    ? session.categories
    : [];

  if (categories.length > 0) {
    return categories.map((category) => {
      const name = category.name || "Unknown category";
      const status = category.status || "UNKNOWN";

      const price =
        category.price !== null &&
        category.price !== undefined &&
        category.price !== ""
          ? `₹${category.price}`
          : "Price unavailable";

      return `      • ${name} | ${price} | ${status}`;
    });
  }

  const tiers =
    typeof session?.tiers === "string"
      ? session.tiers.trim()
      : "";

  if (tiers) return [`      • ${tiers}`];

  return ["      • Availability information unavailable"];
}

/**
 * Group sessions by theatre and screen, then render their showtimes.
 *
 * Screen metadata is used only when it is actually provided.
 * We never generate or assume screen numbers.
 */
function formatTheatreGroups(sessions) {
  const theatres = new Map();

  for (const session of sessions) {
    const cinema = session.cinema || "Unknown cinema";
    const screen = session.screen || "Screen information unavailable";

    if (!theatres.has(cinema)) {
      theatres.set(cinema, new Map());
    }

    const screens = theatres.get(cinema);

    if (!screens.has(screen)) {
      screens.set(screen, []);
    }

    screens.get(screen).push(session);
  }

  const lines = [];

  for (const [cinema, screens] of theatres) {
    lines.push(`🎭 ${cinema}`);
    lines.push("━━━━━━━━━━━━━━━━━━━━");

    for (const [screen, showtimes] of screens) {
      lines.push(`  🖥 ${screen}`);
      lines.push("");

      for (const session of showtimes) {
        const time = session.time || "Time unavailable";
        const format =
          session.format || session.audi || "Format unavailable";

        lines.push(`  🕒 ${time} | ${format}`);
        lines.push(...formatCategoryLines(session));
        lines.push("");
      }
    }
  }

  return lines;
}

/**
 * Decide what to alert for ONE provider on one tick.
 *
 * Each alert carries its own statePatch. The caller merges that patch
 * only after the corresponding notification succeeds.
 */
export function decideProvider(pstate, input, cfg, p) {
  const base = structuredClone(pstate);
  const alerts = [];
  const now = input.now;

  const tag = (alert) => ({
    ...alert,
    provider: p.key,
  });

  // Track the maximum date observed by the provider.
  if (input.probeMax && base.lastGood?.showDatesMax !== input.probeMax) {
    base.lastGood = {
      ...(base.lastGood ?? {}),
      showDatesMax: input.probeMax,
      at: now.toISOString(),
    };
  }

  // Handle provider failures.
  if (input.kind === "error") {
    base.failures = Math.min(
      (pstate.failures ?? 0) + 1,
      cfg.failureThreshold,
    );

    if (
      base.failures >= cfg.failureThreshold &&
      !pstate.brokenAlerted
    ) {
      alerts.push(
        tag({
          title: `${p.label} checks BROKEN - check manually`,
          priority: "4",
          tags: "warning",
          click: p.bookingUrl,
          body:
            `${cfg.failureThreshold} consecutive failures against ${p.label} ` +
            `(last: ${input.reason}). The site may be blocking this host, or be down. ` +
            `Until this recovers, silence does NOT mean "not open yet" - ` +
            `check the page yourself.`,
          statePatch: {
            brokenAlerted: true,
          },
        }),
      );
    }

    return { baseState: base, alerts };
  }

  // Provider recovered successfully.
  base.failures = 0;

  if (pstate.brokenAlerted) {
    alerts.push(
      tag({
        title: `${p.label} checks recovered`,
        priority: "3",
        tags: "white_check_mark",
        click: p.bookingUrl,
        body: `${p.label} checks are succeeding again. Normal service resumed.`,
        statePatch: {
          brokenAlerted: false,
        },
      }),
    );
  }

  const ex = input.kind === "open" ? input.extract : null;

  // A provider is considered open only when it has sessions.
  const effectiveKind =
    ex && ex.sessionCount > 0 ? "open" : "closed";

  const note = input.note ?? null;

  if (
    base.lastGood?.kind !== effectiveKind ||
    base.lastGood?.note !== note
  ) {
    base.lastGood = {
      ...(base.lastGood ?? {}),
      kind: effectiveKind,
      note,
      at: now.toISOString(),
    };
  }

  // Track listed sessions.
  // SOLD_OUT sessions are immediately re-armed.
  // UNKNOWN sessions remain listed and preserve previous alert state.
  const sessions =
    effectiveKind === "open" ? ex.matched : [];

  const present = new Set();
  const alerted = {
    ...(pstate.sidsAlerted ?? {}),
  };
  const missing = {
    ...(pstate.missing ?? {}),
  };

  for (const session of sessions) {
    const sid = session.sid;

    if (session.availability === "SOLD_OUT") {
      delete alerted[sid];
      delete missing[sid];
    } else {
      present.add(sid);
    }
  }

  // Re-arm previously alerted sessions after consecutive absences.
  for (const sid of Object.keys(alerted)) {
    if (present.has(sid)) {
      delete missing[sid];
    } else {
      missing[sid] = (missing[sid] ?? 0) + 1;

      if (missing[sid] >= REARM_AFTER) {
        delete alerted[sid];
        delete missing[sid];
      }
    }
  }

  // Remove missing counters that no longer have an alerted session.
  for (const sid of Object.keys(missing)) {
    if (!(sid in alerted)) {
      delete missing[sid];
    }
  }

  base.sidsAlerted = alerted;
  base.missing = missing;

  // Handle the entire date becoming unavailable after it was opened.
  if (effectiveKind === "closed" && pstate.dateOpenAlerted) {
    base.closedTicks = (pstate.closedTicks ?? 0) + 1;

    if (base.closedTicks >= REARM_AFTER) {
      // Re-arm immediately. This must not depend on notification delivery.
      base.dateOpenAlerted = false;
      base.closedTicks = 0;

      alerts.push(
        tag({
          title: `${formatTargetDate(cfg.targetDate)} shows withdrawn on ${p.label}`,
          priority: "3",
          tags: "arrows_counterclockwise",
          click: p.bookingUrl,
          body:
            `${p.label} is no longer listing shows for ${cfg.targetDate}. ` +
            `The monitor is re-armed and will send another booking alert if shows return.`,
          statePatch: {},
        }),
      );
    }
  } else if (pstate.closedTicks) {
    base.closedTicks = 0;
  }

  // Handle newly available showtimes.
  if (effectiveKind === "open") {
  //   const fresh = ex.matched.filter(
  //     (session) =>
  //       session.availability === "AVAILABLE" &&.   // avoid duplicate
  //       !alerted[session.sid],
  //   );



   const fresh = ex.matched.filter( // allow duplicate
  (session) => session.availability === "AVAILABLE",
);

    if (fresh.length > 0) {
      const movie = ex.movie || "Unknown movie";

      // Group available showtimes by theatre and screen.
      const primaryLines = formatTheatreGroups(fresh);

      // Other venues are informational only.
      // Their session IDs are deliberately not added to dedupe state.
      const otherByCinema = new Map();

      for (const session of ex.other ?? []) {
        const cinema = session.cinema || "Unknown cinema";
        const time = session.time || "Time unavailable";

        if (!otherByCinema.has(cinema)) {
          otherByCinema.set(cinema, []);
        }

        otherByCinema.get(cinema).push(time);
      }

      const secondaryLines = Array.from(
        otherByCinema,
        ([cinema, times]) =>
          `Also at ${cinema}: ${times.join(", ")}`,
      );

      const lines = [
        `🎬 Movie: ${movie}`,
        `📅 Date: ${formatTargetDate(cfg.targetDate)}`,
        "",
        ...primaryLines,
        ...secondaryLines,
      ];

      // Prepare the alert state.
      // The caller persists this patch only after successful notification.
      const sidsAlerted = {
        ...alerted,
      };

      for (const session of fresh) {
        sidsAlerted[session.sid] = true;
      }

      alerts.push(
        tag({
          title:
            `${movie} | ${formatTargetDate(cfg.targetDate)} ` +
            `OPEN on ${p.label} - BOOK NOW`,
          priority: "5",
          tags: "rotating_light,movie_camera",
          click: p.bookingUrl,
          body: lines.join("\n"),
          statePatch: {
            sidsAlerted,
            dateOpenAlerted: true,
            closedTicks: 0,
          },
        }),
      );
    } else if (
      !base.dateOpenAlerted &&
      ex.matched.length === 0
    ) {
      // Date is listed, but no matching sessions are available yet.
      alerts.push(
        tag({
          title:
            `${formatTargetDate(cfg.targetDate)} is OPEN on ${p.label} ` +
            `(no ${cfg.formatLabel} yet)`,
          priority: "4",
          tags: "eyes",
          click: p.bookingUrl,
          body:
            `${p.label} is listing ${cfg.targetDate} at ${ex.cinemaCount} cinemas, ` +
            `but nothing matching "${cfg.formatLabel}" so far. ` +
            `You'll get a max-priority push the moment it appears.` +
            `${
              ex.showDates.length
                ? ` Open dates: ${ex.showDates.join(", ")}.`
                : ""
            }`,
          statePatch: {
            dateOpenAlerted: true,
            closedTicks: 0,
          },
        }),
      );
    }
  }

  return {
    baseState: base,
    alerts,
  };
}

/**
 * Tick-level decisions that are not per-provider:
 * retirement and the daily heartbeat.
 */
export function decideGlobal(state, cfg, now, summaries) {
  const base = structuredClone(state);
  const alerts = [];

  if (base.retired) {
    return { baseState: base, alerts };
  }

  if (now.getTime() >= Date.parse(cfg.expiryUtc)) {
    alerts.push({
      title: "Monitor retired",
      priority: "3",
      tags: "checkered_flag",
      click: cfg.bookingUrl,
      body:
        `${cfg.targetDate} has passed, so this monitor is now idle. ` +
        `Stop it when convenient.`,
      statePatch: {
        retired: true,
      },
    });

    return { baseState: base, alerts };
  }

  if (heartbeatDue(state, now, cfg)) {
    const lines = summaries.map(
      (summary) =>
        `${summary.label}: ${summary.kind ?? "unknown"}` +
        `${summary.note ? `, ${summary.note}` : ""}` +
        `${
          summary.showDatesMax
            ? ` (open through ${summary.showDatesMax})`
            : ""
        }`,
    );

    alerts.push({
      title: `Still watching ${cfg.targetDate}`,
      priority: "1",
      tags: "hourglass",
      click: cfg.bookingUrl,
      body: `Monitor healthy.\n${lines.join("\n")}`,
      statePatch: {
        hbDate: localDate(now, cfg.tzOffsetMinutes),
      },
    });
  }

  return {
    baseState: base,
    alerts,
  };
}

/** Send a notification through ntfy. */
export async function notify(cfg, alert) {
  if (!cfg.ntfyTopic) {
    throw new Error("NTFY_TOPIC is not set");
  }

  const headers = {
    Title: alert.title,
    Priority: alert.priority,
    Tags: alert.tags,
    "Content-Type": "text/plain; charset=utf-8",
  };

  if (alert.click) {
    headers.Click = alert.click;
  }

  if (cfg.ntfyToken) {
    headers.Authorization = `Bearer ${cfg.ntfyToken}`;
  }

  const res = await fetch(
    `${cfg.ntfyUrl}/${cfg.ntfyTopic}`,
    {
      method: "POST",
      headers,
      body: alert.body,
      signal: AbortSignal.timeout(10000),
    },
  );

  if (!res.ok) {
    throw new Error(`ntfy HTTP ${res.status}`);
  }
}
