
import { loadConfig } from "./config.js";

const cfg = loadConfig();

const provider = cfg.providers.find((p) => p.key === "bookmyshow");

if (!provider) {
  throw new Error("BookMyShow provider is not configured.");
}

console.log("\nBookMyShow live validation");
console.log("Target date:", cfg.targetDate);

function findPvrShowtime(node) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const result = findPvrShowtime(item);
      if (result) return result;
    }
    return null;
  }

  if (!node || typeof node !== "object") {
    return null;
  }

  const venueName = node.additionalData?.venueName ?? "";

  if (
    venueName.includes("PVR: Providence Mall") &&
    Array.isArray(node.showtimesSections)
  ) {
    for (const section of node.showtimesSections) {
      const showtime = section.showtimes?.find(
        (st) => st.additionalData?.showTime === "07:10 PM"
      );

      if (showtime) {
        return {
          cinema: venueName,
          showtime,
        };
      }
    }
  }

  for (const value of Object.values(node)) {
    if (value && typeof value === "object") {
      const result = findPvrShowtime(value);
      if (result) return result;
    }
  }

  return null;
}

function findDivyaShowtimes(node, results = []) {
  if (Array.isArray(node)) {
    for (const item of node) {
      findDivyaShowtimes(item, results);
    }

    return results;
  }

  if (!node || typeof node !== "object") {
    return results;
  }

  const venueName = node.additionalData?.venueName ?? "";

  if (
    venueName.toLowerCase().includes("divya theatre") &&
    Array.isArray(node.showtimesSections)
  ) {
    for (const section of node.showtimesSections) {
      for (const showtime of section.showtimes ?? []) {
        results.push({
          cinema: venueName,
          showtime,
        });
      }
    }
  }

  for (const value of Object.values(node)) {
    if (value && typeof value === "object") {
      findDivyaShowtimes(value, results);
    }
  }

  return results;
}

try {
  const result = await provider.module.check(cfg, provider, cfg.targetDate);

  console.log("\nResponse kind:", result.kind);

  if (result.kind === "closed") {
    console.log("No showtime widgets found. Date may not be on sale yet.");
    process.exit(0);
  }

  const extracted = provider.module.extract(result.data, cfg, provider);

  console.log("\nMovie name:", extracted.movie);

  console.log("\nExtraction summary:");
  console.log({
    cinemaCount: extracted.cinemaCount,
    sessionCount: extracted.sessionCount,
    matchedCount: extracted.matched.length,
    otherCount: extracted.other.length,
  });

  // Inspect the complete raw PVR showtime object.
  const pvrResult = findPvrShowtime(
    result.data.data?.showtimeWidgets ?? []
  );

  console.log("\nPVR Providence 07:10 PM raw showtime:");

  if (pvrResult) {
    console.log("Cinema:", pvrResult.cinema);
    console.dir(pvrResult.showtime, { depth: null });
  } else {
    console.log("Target PVR showtime was not found in the raw response.");
  }

  // Inspect all raw Divya Theatre showtime objects.
  const divyaResults = findDivyaShowtimes(
    result.data.data?.showtimeWidgets ?? []
  );

  console.log("\nDivya Theatre raw showtimes:");
  console.log("Found:", divyaResults.length);

  if (divyaResults.length > 0) {
    for (const [index, item] of divyaResults.entries()) {
      console.log(`\nDivya Showtime ${index + 1}`);
      console.log("Cinema:", item.cinema);
      console.dir(item.showtime, { depth: null });
    }
  } else {
    console.log("No Divya Theatre showtimes found in the raw response.");
  }

  console.log("\nMatched sessions:");

  for (const session of extracted.matched) {
    console.log({
      cinema: session.cinema,
      time: session.time,
      format: session.format,
      availability: session.availability,
      categories: session.categories,
    });
  }
} catch (error) {
  console.error("\nBookMyShow validation failed:");
  console.error(error.message);
  process.exitCode = 1;
}
