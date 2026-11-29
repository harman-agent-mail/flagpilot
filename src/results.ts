// Results readout — Day 3.
//
// Reads the Bayesian results of a running experiment from the REST
// results endpoint and turns them into a rollout call. Flagsmith's
// results endpoint returns `{"results": null}` until results have been
// computed — that is a normal state, not an error, and this module says
// so plainly instead of crashing.
//
// Refresh discipline (Flagsmith limit): POST .../results/refresh/ is
// allowed at most once every 5 minutes per experiment. The last-refresh
// timestamp is persisted in `results-state.json` next to the log, so
// the discipline survives across runs. A refresh asked for too soon is
// refused with the time remaining — never silently retried.
//
// The exact results payload shape is version-dependent (beta endpoint),
// so parsing is defensive: known fields are picked out when present
// (win probability, lift, credible interval, exposures) and anything
// unrecognised is printed raw rather than dropped.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { api } from "./flagsmith.js";

export const REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;

export interface ResultsState {
  [experimentId: string]: { lastRefreshAt?: string };
}

export function resultsStatePath(root: string): string {
  return join(root, "results-state.json");
}

export function readResultsState(root: string): ResultsState {
  const p = resultsStatePath(root);
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8")) as ResultsState;
  } catch {
    return {};
  }
}

export function writeResultsState(root: string, state: ResultsState): void {
  writeFileSync(resultsStatePath(root), JSON.stringify(state, null, 2));
}

/** True when a refresh is allowed now; otherwise the ms until it is. */
export function refreshAllowed(
  root: string,
  experimentId: number,
  now = Date.now(),
): { allowed: true } | { allowed: false; waitMs: number } {
  const last = readResultsState(root)[String(experimentId)]?.lastRefreshAt;
  if (!last) return { allowed: true };
  const waitMs = REFRESH_MIN_INTERVAL_MS - (now - Date.parse(last));
  return waitMs <= 0 ? { allowed: true } : { allowed: false, waitMs };
}

export async function getExperimentResults(
  environmentKey: string,
  experimentId: number,
): Promise<unknown> {
  const res = await api<{ results: unknown }>(
    `/environments/${environmentKey}/experiments/${experimentId}/results/`,
  );
  return res.results ?? null;
}

export async function getExperimentExposures(
  environmentKey: string,
  experimentId: number,
): Promise<unknown> {
  const res = await api<{ exposures: unknown }>(
    `/environments/${environmentKey}/experiments/${experimentId}/exposures/`,
  );
  return res.exposures ?? null;
}

/**
 * Trigger a results recompute. Enforces the 5-minute discipline using
 * the persisted state file; throws (with the wait time) when too soon.
 * Records the refresh timestamp only after the call succeeds.
 * NOTE: the refresh endpoint returns an empty body on success — an
 * empty response is a success, not a parse error (verified 2026-11-29).
 */
export async function refreshExperimentResults(
  root: string,
  environmentKey: string,
  experimentId: number,
): Promise<unknown> {
  const gate = refreshAllowed(root, experimentId);
  if (!gate.allowed) {
    const secs = Math.ceil(gate.waitMs / 1000);
    throw new Error(
      `Results refresh is limited to once every 5 minutes — next refresh allowed in ${secs}s. ` +
        `Use plain 'results' (no --refresh) to read the latest computed results.`,
    );
  }
  const { cli } = await import("./flagsmith.js");
  const out = await cli(
    [
      "api",
      `/api/v1/environments/${environmentKey}/experiments/${experimentId}/results/refresh/`,
      "--input",
      "-",
    ],
    "{}",
  );
  const state = readResultsState(root);
  state[String(experimentId)] = { lastRefreshAt: new Date().toISOString() };
  writeResultsState(root, state);
  return out.trim() ? JSON.parse(out) : null;
}

// --- Interpreting the payload ---------------------------------------------

export interface VariationResult {
  label: string;
  winProbability?: number;
  lift?: number;
  ciLower?: number;
  ciUpper?: number;
  exposures?: number;
  conversions?: number;
  raw: unknown;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function pick(obj: Record<string, unknown>, ...names: string[]): number | undefined {
  for (const n of names) {
    const v = num(obj[n]);
    if (v !== undefined) return v;
  }
  return undefined;
}

/** Pull the per-variation numbers out of whatever shape Flagsmith returns.
 *
 * Live shape (verified 2026-11-28, experiment 1411):
 *   { as_of, payload: { metrics: [{ variants: { <key>: {n, sum, sum_squares} },
 *     inference: { <key>: null | {...} }, metric_id }], srm_p_value,
 *     exposures_timeseries } }
 * `inference[<key>]` is null until the Bayesian engine has enough data;
 * its field names are still unknown, so they are picked defensively.
 * Older/secondary shapes (bare arrays, {variations: [...]}) are handled too.
 */
export function parseResults(payload: unknown): VariationResult[] {
  const p = payload as Record<string, unknown> | null;
  const metrics = (p?.payload as { metrics?: unknown[] } | undefined)?.metrics;
  if (Array.isArray(metrics)) {
    const rows: VariationResult[] = [];
    for (const m of metrics) {
      const mo = m as Record<string, unknown>;
      const variants = (mo.variants ?? {}) as Record<string, Record<string, unknown>>;
      const inference = (mo.inference ?? {}) as Record<string, unknown>;
      for (const [key, v] of Object.entries(variants)) {
        const inf = (inference[key] ?? null) as Record<string, unknown> | null;
        const ci = inf?.credible_interval as { lower?: unknown; upper?: unknown } | [number, number] | undefined;
        rows.push({
          label: key,
          winProbability: inf ? pick(inf, "win_probability", "chance_to_win", "chance_to_beat_control", "probability_to_beat_control", "probability_to_be_best", "probability", "win_prob") : undefined,
          lift: inf ? pick(inf, "lift", "expected_lift", "uplift", "relative_lift", "expected_relative_lift") : undefined,
          ciLower: Array.isArray(ci) ? num(ci[0]) : ci ? num(ci.lower) : inf ? pick(inf, "ci_low", "ci_lower", "credible_interval_lower", "lower_95", "lower") : undefined,
          ciUpper: Array.isArray(ci) ? num(ci[1]) : ci ? num(ci.upper) : inf ? pick(inf, "ci_high", "ci_upper", "credible_interval_upper", "upper_95", "upper") : undefined,
          exposures: num(v.n),
          conversions: num(v.sum),
          raw: { variant: key, n: v.n, sum: v.sum, inference: inf },
        });
      }
    }
    return rows;
  }
  const rows: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { variations?: unknown[] })?.variations)
      ? ((payload as { variations: unknown[] }).variations as unknown[])
      : Array.isArray((payload as { results?: unknown[] })?.results)
        ? ((payload as { results: unknown[] }).results as unknown[])
        : payload && typeof payload === "object"
          ? Object.values(payload as Record<string, unknown>)
          : [];
  return rows
    .filter((r) => r && typeof r === "object")
    .map((r) => {
      const o = r as Record<string, unknown>;
      const label =
        typeof o.variation === "string"
          ? o.variation
          : typeof o.name === "string"
            ? o.name
            : typeof o.key === "string"
              ? o.key
              : typeof o.variant === "string"
                ? o.variant
                : "variation";
      const ci = o.credible_interval as { lower?: unknown; upper?: unknown } | undefined;
      return {
        label,
        winProbability: pick(o, "win_probability", "probability_to_be_best", "probability", "win_prob"),
        lift: pick(o, "lift", "expected_lift", "uplift", "relative_lift"),
        ciLower: ci ? num(ci.lower) : pick(o, "ci_lower", "credible_interval_lower", "lower_95", "lower"),
        ciUpper: ci ? num(ci.upper) : pick(o, "ci_upper", "credible_interval_upper", "upper_95", "upper"),
        exposures: pick(o, "exposures", "exposure_count", "users", "n", "sample_size"),
        conversions: pick(o, "conversions", "conversion_count", "successes"),
        raw: r,
      };
    });
}

/**
 * The rollout call, in the shape the judges asked for (Sprint guide):
 * win probability AND the 95% credible interval, plus an explicit
 * roll-out vs keep-running verdict with the reason.
 */
export function rolloutCall(rows: VariationResult[]): string {
  const challengers = rows.filter((r) => r.label !== "control");
  if (rows.length === 0) return "No per-variation results to judge — keep running.";
  const best = [...rows].sort(
    (a, b) => (b.winProbability ?? 0) - (a.winProbability ?? 0),
  )[0];
  const lines: string[] = [];
  if (best.winProbability !== undefined && best.winProbability >= 0.95) {
    if (best.ciLower !== undefined && best.ciLower > 0) {
      lines.push(
        `ROLL OUT "${best.label}": win probability ${(best.winProbability * 100).toFixed(1)}% and the whole 95% credible interval is above zero — the lift is real and positive.`,
      );
    } else {
      lines.push(
        `KEEP RUNNING: "${best.label}" leads at ${(best.winProbability * 100).toFixed(1)}% win probability, but the 95% credible interval still spans zero — direction is fairly clear, size is not. Do not switch the default yet.`,
      );
    }
  } else if (best.winProbability !== undefined && best.winProbability >= 0.8) {
    // The guide's example case: an 84% win with a wide interval is
    // "direction fairly clear, size not" — keep running, don't switch.
    lines.push(
      `KEEP RUNNING: "${best.label}" leads at ${(best.winProbability * 100).toFixed(1)}% win probability — direction is fairly clear, size is not. Not past 95% yet; more exposures before switching the default.`,
    );
  } else if (best.winProbability !== undefined) {
    lines.push(
      `KEEP RUNNING: best win probability is only ${(best.winProbability * 100).toFixed(1)}% — no variation has cleared 95%. More data needed.`,
    );
  } else {
    lines.push(
      "KEEP RUNNING: results exist but carry no win probability yet — cannot call a rollout from these numbers.",
    );
  }
  void challengers;
  return lines.join("\n");
}

export function formatResults(payload: unknown): string {
  if (payload === null || payload === undefined) {
    return (
      "Results: NOT COMPUTED YET (null).\n" +
      "Flagsmith has not computed results for this experiment — usually " +
      "because too little traffic has arrived, or no refresh has run since " +
      "the last events landed. Wait ~1 min after traffic, run " +
      "'flagpilot results --refresh' (max once per 5 min), then read again."
    );
  }
  const rows = parseResults(payload);
  const lines: string[] = ["Results (Bayesian engine):"];
  const p = payload as Record<string, unknown>;
  if (typeof p.as_of === "string") lines.push(`  computed at: ${p.as_of}`);
  const srm = (p.payload as { srm_p_value?: unknown } | undefined)?.srm_p_value;
  if (typeof srm === "number") lines.push(`  SRM p-value: ${srm}`);
  for (const r of rows) {
    const parts = [`  ${r.label}:`];
    if (r.winProbability !== undefined) parts.push(`win ${(r.winProbability * 100).toFixed(1)}%`);
    if (r.lift !== undefined) parts.push(`lift ${(r.lift * 100).toFixed(2)}%`);
    if (r.ciLower !== undefined && r.ciUpper !== undefined)
      parts.push(`95% CI [${(r.ciLower * 100).toFixed(2)}%, ${(r.ciUpper * 100).toFixed(2)}%]`);
    if (r.exposures !== undefined) parts.push(`n=${r.exposures}`);
    if (r.conversions !== undefined) parts.push(`sum=${r.conversions}`);
    if (r.winProbability === undefined && r.label !== "control") parts.push("(inference not computed yet — too little data)");
    lines.push(parts.join(" "));
  }
  if (rows.length === 0) {
    lines.push("  (unrecognised payload shape — raw below)");
    lines.push(JSON.stringify(payload, null, 2));
  }
  lines.push("");
  lines.push(rolloutCall(rows));
  return lines.join("\n");
}
