import test from "node:test";
import assert from "node:assert/strict";
import { fitRange, validRange, zoomRange } from "./ui/charts/viewport-range.js";

test("fit includes visible high percentages and handles missing, flat and zero data", () => {
  assert.equal(fitRange([null, Infinity, undefined]), null);
  assert.deepEqual(fitRange([0, null]), [0, 1]);
  const flat = fitRange([160, 160]);
  assert.ok(flat[0] < 160 && flat[1] > 160);
  assert.ok(fitRange([20, 160])[1] > 160);
  assert.ok(fitRange([0, 3], true)[0] > 0);
});

test("zoom uses native units and anchors logarithmic ranges multiplicatively", () => {
  assert.deepEqual(zoomRange([0, 100], 0.5, 0.25), [12.5, 62.5]);
  const [min, max] = zoomRange([1, 10000], 0.5, 0.5, true);
  assert.ok(Math.abs(min - 10) < 1e-10 && Math.abs(max - 1000) < 1e-10);
  assert.equal(zoomRange([0, 1], 0.5, 0.5, true), null);
  assert.equal(zoomRange([0, 1], 1e-15, 0.5), null);
  assert.equal(validRange([0, Infinity]), false);
});
