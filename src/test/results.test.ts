// Offline tests for the results readout (Day 3). No network: the live
// endpoint is exercised by `flagpilot results` itself.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatResults,
  parseResults,
  refreshAllowed,
  rolloutCall,
  writeResultsState,
} from "../results.js";

test("parseResults picks win probability, lift and CI out of a payload", () => {
  const rows = parseResults([
    { variation: "control", win_probability: 0.12, lift: 0, credible_interval: { lower: -0.05, upper: 0.06 }, exposures: 149, conversions: 12 },
    { variation: "get_free_shipping", win_probability: 0.88, lift: 0.047, credible_interval: { lower: -0.01, upper: 0.11 }, exposures: 151, conversions: 18 },
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].label, "get_free_shipping");
  assert.equal(rows[1].winProbability, 0.88);
  assert.equal(rows[1].lift, 0.047);
  assert.equal(rows[1].ciLower, -0.01);
  assert.equal(rows[1].ciUpper, 0.11);
  assert.equal(rows[1].exposures, 151);
});

test("rolloutCall: 95%+ win with CI above zero says ROLL OUT", () => {
  const call = rolloutCall([
    { label: "control", winProbability: 0.03, raw: {} },
    { label: "get_free_shipping", winProbability: 0.97, lift: 0.05, ciLower: 0.01, ciUpper: 0.09, raw: {} },
  ]);
  assert.match(call, /ROLL OUT/);
});

test("rolloutCall: high win but CI spanning zero says KEEP RUNNING", () => {
  const call = rolloutCall([
    { label: "control", winProbability: 0.16, raw: {} },
    { label: "get_free_shipping", winProbability: 0.84, lift: 0.04, ciLower: -0.02, ciUpper: 0.1, raw: {} },
  ]);
  assert.match(call, /KEEP RUNNING/);
  assert.match(call, /direction is fairly clear, size is not/);
});

test("rolloutCall: no clear winner says KEEP RUNNING", () => {
  const call = rolloutCall([
    { label: "control", winProbability: 0.5, raw: {} },
    { label: "get_free_shipping", winProbability: 0.5, raw: {} },
  ]);
  assert.match(call, /KEEP RUNNING/);
});

test("formatResults on null says NOT COMPUTED YET, not an error", () => {
  const out = formatResults(null);
  assert.match(out, /NOT COMPUTED YET/);
});

test("parseResults handles the live Flagsmith payload shape", () => {
  const live = {
    as_of: "2026-11-29T12:05:32.320003Z",
    payload: {
      metrics: [{
        variants: { get_free_shipping: { n: 1, sum: 0.0, sum_squares: 0.0 } },
        inference: { get_free_shipping: null },
        metric_id: 1467,
      }],
      srm_p_value: null,
      exposures_timeseries: { points: [], granularity: "hour" },
    },
    is_final: false,
  };
  const rows = parseResults(live);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, "get_free_shipping");
  assert.equal(rows[0].exposures, 1);
  assert.equal(rows[0].conversions, 0);
  assert.equal(rows[0].winProbability, undefined); // inference null
  assert.match(formatResults(live), /inference not computed yet/);
});

test("parseResults reads computed inference (chance_to_win / ci_low / ci_high)", () => {
  const live = {
    as_of: "2026-11-29T12:10:43.732742Z",
    payload: {
      metrics: [{
        variants: {
          control: { n: 149, sum: 12.0, sum_squares: 12.0 },
          get_free_shipping: { n: 151, sum: 18.0, sum_squares: 18.0 },
        },
        inference: {
          get_free_shipping: { lift: 0.4801324503311259, ci_low: -0.5512513755539681, ci_high: 1.51151627621622, chance_to_win: 0.8192228715095833 },
        },
        metric_id: 1467,
      }],
      srm_p_value: null,
    },
    is_final: false,
  };
  const rows = parseResults(live);
  assert.equal(rows.length, 2);
  const t = rows.find((r) => r.label === "get_free_shipping");
  assert.ok(t);
  assert.ok(Math.abs((t.winProbability ?? 0) - 0.8192) < 0.001);
  assert.ok(Math.abs((t.lift ?? 0) - 0.4801) < 0.001);
  assert.ok(Math.abs((t.ciLower ?? 0) - -0.5513) < 0.001);
  assert.ok(Math.abs((t.ciUpper ?? 0) - 1.5115) < 0.001);
  // 81.9% win, CI spanning zero → the guide's "direction fairly clear, size is not"
  assert.match(rolloutCall(rows), /KEEP RUNNING/);
  assert.match(rolloutCall(rows), /direction is fairly clear, size is not/);
});

test("refresh discipline: refused inside 5 minutes, allowed after", () => {
  const root = mkdtempSync(join(tmpdir(), "flagpilot-results-"));
  writeResultsState(root, { "1411": { lastRefreshAt: new Date(Date.now() - 60_000).toISOString() } });
  const tooSoon = refreshAllowed(root, 1411);
  assert.equal(tooSoon.allowed, false);
  if (!tooSoon.allowed) assert.ok(tooSoon.waitMs > 3 * 60 * 1000); // ~4 min left of the 5
  writeResultsState(root, { "1411": { lastRefreshAt: new Date(Date.now() - 6 * 60_000).toISOString() } });
  assert.equal(refreshAllowed(root, 1411).allowed, true);
});
