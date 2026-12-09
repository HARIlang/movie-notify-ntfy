
// BookMyShow (in.bookmyshow.com) provider.
//
// BMS sits behind Cloudflare bot management that rejects Node's fetch and curl
// with 403 regardless of headers or cookies. `impit` performs the request with
// a Chrome fingerprint.
//
// Unlike District there is no 204. A date that is not on sale yet answers 200
// with a short body that simply has no `showtimeWidgets` key, so "closed" is
// inferred from the payload rather than the status code.

import { CheckError } from "../lib.js";

export const key = "bookmyshow";
export const label = "BookMyShow";

let Impit = null;
let client = null;

async function getClient(cfg) {
  if (client) return client;

  if (!Impit) {
    ({ Impit } = await import("impit"));
  }

  // With socks5:// impit resolves DNS locally and asks the proxy for that
  // address. socks5h:// leaves resolution to the proxy.
  const proxyUrl = cfg.proxyUrl
    ? cfg.proxyUrl.replace(/^socks5:\/\//i, "socks5h://")
    : "";

  client = new Impit({
    browser: "chrome",
    ...(proxyUrl ? { proxyUrl } : {}),
  });

  return client;
}

/** BMS dates are YYYYMMDD; the rest of the app speaks YYYY-MM-DD. */
export const toDateCode = (isoDate) => isoDate.replaceAll("-", "");

const BOOKABLE_STATUSES = new Set([
  "AVAILABLE",
  "FILLING FAST",
  "ALMOST FULL",
]);

const KNOWN_STATUSES = new Set([
  ...BOOKABLE_STATUSES,
  "SOLD OUT",
]);

/**
 * Normalize the availability text returned by BookMyShow.
 * Unknown or missing values must never be treated as bookable.
 */
export function normalizeSeatStatus(value) {
  if (typeof value !== "string" || !value.trim()) {
    return "UNKNOWN";
  }

  const status = value.trim().toUpperCase().replace(/\s+/g, " ");

  return KNOWN_STATUSES.has(status) ? status : "UNKNOWN";
}

/**
 * Calculate showtime availability from its seat categories.
 */
export function evaluateShowtimeAvailability(categories) {
  if (!Array.isArray(categories) || categories.length === 0) {
    return "UNKNOWN";
  }

  const statuses = categories.map((category) => {
    if (!category || typeof category !== "object") {
      return "UNKNOWN";
    }

    return category.status;
  });

  // One confirmed bookable category is enough.
  if (statuses.some((status) => BOOKABLE_STATUSES.has(status))) {
    return "AVAILABLE";
  }

  // Only classify as sold out when every category is confirmed sold out.
  if (statuses.every((status) => status === "SOLD OUT")) {
    return "SOLD_OUT";
  }

  return "UNKNOWN";
}

/**
 * Extract language and viewing format from BMS format-container metadata.
 *
 * Example API value:
 * "English • 2D | DEVI"
 *
 * language      = English
 * viewingFormat = 2D
 *
 * The trailing "DEVI" is not treated as a screen number or viewing format.
 */
function presentationOf(showtime) {
  const widgets =
    showtime?.customGestureCTA?.additionalData?.bottomSheetData?.widgets ??
    [];

  if (!Array.isArray(widgets)) {
    return {
      language: null,
      viewingFormat: null,
    };
  }

  const formatWidget = widgets.find(
    (widget) => widget?.layoutId === "format-container",
  );

  const raw = formatWidget?.variableData?.format;

  if (typeof raw !== "string" || !raw.trim()) {
    return {
      language: null,
      viewingFormat: null,
    };
  }

  // Remove the trailing venue/screen attribute after "|".
  const presentation = raw.split("|")[0].trim();

  const separator = presentation.indexOf("•");

  if (separator === -1) {
    return {
      language: presentation || null,
      viewingFormat: null,
    };
  }

  return {
    language: presentation.slice(0, separator).trim() || null,
    viewingFormat: presentation.slice(separator + 1).trim() || null,
  };
}

/**
 * Extract seat categories from the BMS double-tap bottom sheet.
 * BMS uses the property name "seatAvalibility" (with this spelling).
 */
function categoriesOf(showtime) {
  const widgets =
    showtime?.customGestureCTA?.additionalData?.bottomSheetData?.widgets ??
    [];

  if (!Array.isArray(widgets)) {
    return [];
  }

  return widgets
    .filter((widget) => widget?.variableData?.seatType)
    .map((widget) => {
      const v = widget.variableData;

      const rawCost = String(v.seatCost ?? "").replace(/[^\d.]/g, "");
      const parsedCost = rawCost ? Number(rawCost) : null;

      return {
        name: String(v.seatType).trim(),
        price: Number.isFinite(parsedCost) ? Math.round(parsedCost) : null,
        status: normalizeSeatStatus(v.seatAvalibility),
        rawStatus: v.seatAvalibility ?? null,
      };
    });
}

/**
 * Keep the existing human-readable tier summary for notification compatibility.
 */
function tiersOf(categories, cfg) {
  return categories
    .map(({ name, price, status }) => {
      const formattedPrice =
        price !== null ? `${cfg.currency}${price}` : "";

      return `${name} ${formattedPrice} (${status})`
        .replace(/\s+/g, " ")
        .trim();
    })
    .join(" · ");
}

/**
 * Return the actual format-container value.
 *
 * Do not use screenAttr or additionalData.attributes here:
 * the inspected response contains "DEVI" in those fields, which is not
 * the actual viewing format.
 */
function formatOf(showtime) {
  const widgets =
    showtime?.customGestureCTA?.additionalData?.bottomSheetData?.widgets ??
    [];

  if (!Array.isArray(widgets)) {
    return "";
  }

  const formatWidget = widgets.find(
    (widget) => widget?.layoutId === "format-container",
  );

  const format = formatWidget?.variableData?.format;

  return typeof format === "string" ? format.trim() : "";
}

/**
 * Match the configured format against the actual BMS format metadata.
 */
function isMatch(showtime, p) {
  if (!p.formatMatch) {
    return true;
  }

  return formatOf(showtime)
    .toUpperCase()
    .includes(p.formatMatch.toUpperCase());
}

/** Build the BMS API URL for a particular event and date. */
function apiUrl(p, date) {
  const q = new URLSearchParams({
    etCodes: p.eventCode,
    dateCode: toDateCode(date),
    isDesktop: "true",
    regionCode: p.regionCode,
    xLocationShared: "false",
    memberId: "",
    lsId: "",
    subCode: "",
    appCode: "WEB",
    refEventCode: p.refEventCode || p.eventCode,
    ...(p.language ? { language: p.language } : {}),
  });

  return `https://in.bookmyshow.com/api/movies-data/v5/showtimes-by-event/primary-dynamic?${q}`;
}

/** Generated by the BMS web client itself, not issued by the server. */
const bmsId = () =>
  `1.${Math.floor(Math.random() * 9e8 + 1e8)}.${Date.now()}`;

export async function check(cfg, p, date) {
  const impit = await getClient(cfg);

  let res;
  let text;

  try {
    res = await impit.fetch(apiUrl(p, date), {
      headers: {
        accept: "application/json, text/plain, */*",
        "x-region-code": p.regionCode,
        "x-region-slug": p.regionSlug,
        "x-latitude": p.lat,
        "x-longitude": p.lng,
        "x-bms-id": bmsId(),
        "x-app-code": "WEB",
        "x-platform-code": "WEB",
        "x-platform": "WEB",
      },
    });

    text = await res.text();
  } catch (err) {
    throw new CheckError(`fetch failed: ${err.message}`);
  }

  if (res.status !== 200) {
    throw new CheckError(`HTTP ${res.status}`);
  }

  let data;

  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new CheckError(`unparseable body: ${err.message}`);
  }

  // No showtime widgets at all means the date has not gone on sale.
  if (!data?.data?.showtimeWidgets) {
    return { kind: "closed" };
  }

  return {
    kind: "open",
    data,
  };
}

/** Venue cards sit several widget layers deep, so walk rather than index blindly. */
function collectVenueCards(node, out = []) {
  if (Array.isArray(node)) {
    for (const n of node) {
      collectVenueCards(n, out);
    }
  } else if (node && typeof node === "object") {
    if (node.type === "venue-card") {
      out.push(node);
    }

    for (const v of Object.values(node)) {
      collectVenueCards(v, out);
    }
  }

  return out;
}

/**
 * Extract normalized movie and showtime data from the BMS response.
 */
export function extract(data, cfg, p) {
  const movie = data?.data?.header?.title?.text ?? "Unknown movie";
  const cards = collectVenueCards(data?.data?.showtimeWidgets ?? []);

  const out = {
    movie,
    matched: [],
    other: [],
    cinemaCount: cards.length,
    sessionCount: 0,
    showDates: [],
  };

  for (const card of cards) {
    const info = card.additionalData ?? {};
    const name = info.venueName || info.venueCode || "unknown venue";

    for (const section of card.showtimesSections ?? []) {
      for (const st of section.showtimes ?? []) {
        out.sessionCount++;

        if (!isMatch(st, p)) {
          continue;
        }

        const ad = st.additionalData ?? {};

        const categories = categoriesOf(st);
        const availability = evaluateShowtimeAvailability(categories);
        const presentation = presentationOf(st);

        const session = {
          sid: String(
            ad.sessionId ||
              `${info.venueCode}-${ad.showTimeCode || st.title}`,
          ),
          cinema: name,
          time: ad.showTime || st.title || "",
          audi: "",

          // Actual BMS format-container value, not screenAttr.
          format: formatOf(st),

          // Structured presentation metadata.
          language: presentation.language,
          viewingFormat: presentation.viewingFormat,

          // Structured availability data.
          availability,
          categories,

          // Keep existing fields for compatibility with current monitor code.
          avail: null,
          total: null,
          tiers: tiersOf(categories, cfg),
        };

        const wanted =
          !p.venueId ||
          String(info.venueCode) === String(p.venueId);

        (wanted ? out.matched : out.other).push(session);
      }
    }
  }

  return out;
}
