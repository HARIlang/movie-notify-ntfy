
import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeSeatStatus,
  evaluateShowtimeAvailability,
} from "../src/providers/bookmyshow.js";

test("normalizes known BookMyShow statuses", () => {
  assert.equal(normalizeSeatStatus("AVAILABLE"), "AVAILABLE");
  assert.equal(normalizeSeatStatus("FILLING FAST"), "FILLING FAST");
  assert.equal(normalizeSeatStatus("ALMOST FULL"), "ALMOST FULL");
  assert.equal(normalizeSeatStatus("SOLD OUT"), "SOLD OUT");
});

test("normalizes case and extra whitespace", () => {
  assert.equal(normalizeSeatStatus(" filling   fast "), "FILLING FAST");
});

test("unknown or missing statuses remain UNKNOWN", () => {
  assert.equal(normalizeSeatStatus("FAST_FILLING"), "UNKNOWN");
  assert.equal(normalizeSeatStatus(""), "UNKNOWN");
  assert.equal(normalizeSeatStatus(null), "UNKNOWN");
  assert.equal(normalizeSeatStatus(undefined), "UNKNOWN");
});

test("showtime is AVAILABLE when at least one category is bookable", () => {
  const categories = [
    { status: "SOLD OUT" },
    { status: "FILLING FAST" },
    { status: "SOLD OUT" },
  ];

  assert.equal(evaluateShowtimeAvailability(categories), "AVAILABLE");
});

test("showtime is SOLD_OUT when every category is sold out", () => {
  const categories = [
    { status: "SOLD OUT" },
    { status: "SOLD OUT" },
  ];

  assert.equal(evaluateShowtimeAvailability(categories), "SOLD_OUT");
});

test("showtime is UNKNOWN when categories are empty", () => {
  assert.equal(evaluateShowtimeAvailability([]), "UNKNOWN");
});

test("showtime is UNKNOWN when no category is bookable and some status is unknown", () => {
  const categories = [
    { status: "SOLD OUT" },
    { status: "UNKNOWN" },
  ];

  assert.equal(evaluateShowtimeAvailability(categories), "UNKNOWN");
});


test("showtime is UNKNOWN when a category entry is malformed", () => {
  const categories = [
    { status: "SOLD OUT" },
    null,
  ];

  assert.equal(evaluateShowtimeAvailability(categories), "UNKNOWN");
});

test("showtime remains AVAILABLE when one category is bookable and another is malformed", () => {
  const categories = [
    { status: "AVAILABLE" },
    null,
  ];

  assert.equal(evaluateShowtimeAvailability(categories), "AVAILABLE");
});
