import assert from "node:assert/strict";
import test from "node:test";
import { timingBands } from "./ui/screens/timing-bands.js";

const locate = ({ edges }, ms) => edges.findLastIndex((edge) => edge <= ms);

test("automatic timing bands separate job durations 15 seconds apart across the observed range", () => {
  const samples = Array.from({ length: 12 }, (_, index) => 130000 + 15000 * index);
  const bands = timingBands(samples, "auto");
  assert.ok(bands.edges.length >= 12 && bands.edges.length <= 22);
  assert.equal(new Set(samples.map((ms) => locate(bands, ms))).size, samples.length);
});

test("automatic timing bands preserve short waits and distinguish long outliers", () => {
  const samples = [2000, 7000, 300000, 900000];
  const bands = timingBands(samples, "auto");
  assert.ok(bands.width <= 1000);
  assert.equal(new Set(samples.map((ms) => locate(bands, ms))).size, samples.length);
  assert.ok(bands.edges.length <= 26);
});

test("manual bands include their exact lower boundary and exclude their exact upper boundary", () => {
  const bands = timingBands([0, 4999, 5000, 10000, 900000], "5000");
  assert.equal(locate(bands, 0), locate(bands, 4999));
  assert.equal(locate(bands, 5000), locate(bands, 4999) + 1);
  assert.equal(locate(bands, 10000), locate(bands, 5000) + 1);
  assert.ok(locate(bands, 900000) > locate(bands, 10000));
});

test("constant and zero timings each have a valid band", () => {
  for (const ms of [0, 130000]) {
    const bands = timingBands([ms, ms], "auto");
    assert.equal(locate(bands, ms), 0);
    assert.ok(bands.end > ms);
  }
});

test("bounded manual bands retain uniform widths for every occupied row", () => {
  const samples = Array.from({ length: 50 }, (_, index) => 110000 + index * 3000);
  const bands = timingBands(samples, "1000");
  assert.ok(bands.edges.length <= 28);
  assert.ok(bands.width > 1000);
  for (const ms of samples) {
    const row = locate(bands, ms);
    assert.equal((bands.edges[row + 1] ?? bands.end) - bands.edges[row], bands.width);
  }
});

test("each populated tail band retains its exact upper boundary", () => {
  const samples = [2000, 7000, 300000, 302000, 600000, 604000, 900000];
  const bands = timingBands(samples, "1000");
  assert.equal(bands.width, 1000);
  for (const ms of samples) {
    const row = locate(bands, ms);
    assert.equal(bands.edges[row], ms);
    assert.equal((bands.edges[row + 1] ?? bands.end) - ms, 1000);
  }
});
