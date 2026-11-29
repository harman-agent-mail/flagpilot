// FlagPilot demo traffic — simulated shoppers for experiment #1411.
//
// Simulates N visitors with stable identifiers (deterministic bucketing:
// the same visitor always sees the same variation). Each visitor is
// exposed to the `checkout_cta` flag; a seeded share then "completes
// checkout" (event `checkout_completed`). Conversion rates are seeded so
// the run is reproducible: control ~8%, treatment ~14%.
//
// This is the demo accelerator from Flagsmith's own agent guide —
// simulated traffic is acceptable for the hackathon demo (kickoff stream,
// ~26:00). No real users involved; identifiers are prefixed `sim-`.
//
// TRANSPORT (VM reality, verified 2026-11-28/29): Node fetch POSTs and
// the Node SDK's identity POST hung on this VM while approval cards for
// the edge/events hosts were pending — the daily-cycle run verified
// ~17:40 IST 29 Nov that those cards had timed out undecided and the
// pending list was empty, so the hangs were most likely approval-
// gating, not transport. What is verified to work, regardless:
//   - flag evaluation: official Flagsmith CLI v2, SDK passthrough
//     `flagsmith api --sdk "api/v1/identities/?identifier=<id>"`
//     (GET; returns the variant + experiment enrolment)
//   - events: plain curl POST to https://events.api.flagsmith.com/v1/events
//     with header `X-Environment-Key`, body `{"events": [...]}` —
//     returns 202 `{"accepted": N, "rejected": []}`
// On a normal host the same flow runs through the @flagsmith/nodejs SDK
// (getExperimentFlag + trackEvent + flushEvents); the events and the
// payload shape are identical. If a POST hangs here, check pending
// approval cards FIRST before concluding transport is dead.
//
// Usage: node traffic.mjs [--visitors 300] [--seed 42] [--concurrency 8]

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = dirname(fileURLToPath(import.meta.url));

function loadEnv(path) {
  try {
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  } catch { /* no .env here */ }
}
loadEnv(join(ROOT, ".env"));
loadEnv(join(ROOT, "..", "..", ".env"));

const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
};
const VISITORS = Number(arg("--visitors", "300"));
const SEED = Number(arg("--seed", "42"));
const CONCURRENCY = Number(arg("--concurrency", "8"));
const ENV_KEY = process.env.FLAGSMITH_ENVIRONMENT_KEY;
if (!ENV_KEY) throw new Error("FLAGSMITH_ENVIRONMENT_KEY is not set (see ../.env).");
const CLI = process.env.FLAGSMITH_CLI_PATH ?? `${process.env.HOME}/.local/bin/flagsmith`;

// mulberry32 — deterministic, so a re-run replays the same visitors.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function evaluateVisitor(id) {
  const { stdout } = await execFileAsync(
    CLI,
    ["api", "--sdk", `api/v1/identities/?identifier=${id}`],
    { env: { ...process.env, FLAGSMITH_ENVIRONMENT: ENV_KEY }, timeout: 30_000 },
  );
  const data = JSON.parse(stdout);
  const flag = (data.flags ?? []).find((f) => f.feature?.name === "checkout_cta");
  if (!flag) throw new Error(`checkout_cta not in identity flags for ${id}`);
  return {
    id,
    variant: flag.variant ?? null, // "get_free_shipping" or null (control)
    value: flag.feature_state_value,
    inExperiment: flag.metadata?.experiment?.in_experiment === true,
  };
}

const rand = rng(SEED);
const ids = Array.from({ length: VISITORS }, (_, i) => `sim-visitor-${String(i + 1).padStart(4, "0")}`);
const t0 = Date.now();
const results = [];
let done = 0;
for (let i = 0; i < ids.length; i += CONCURRENCY) {
  const batch = ids.slice(i, i + CONCURRENCY);
  const settled = await Promise.allSettled(batch.map(evaluateVisitor));
  for (const [j, s] of settled.entries()) {
    if (s.status === "fulfilled") results.push(s.value);
    else console.error(`${batch[j]}: evaluation failed: ${s.reason.message}`);
  }
  done += batch.length;
  if (done % 100 === 0 || done === ids.length) console.log(`… ${done}/${ids.length} visitors evaluated`);
}

// Build the events: one $flag_exposure per visitor + checkout_completed
// for a seeded subset. Conversion: control ~8%, treatment ~14%.
const events = [];
const counts = { control: 0, treatment: 0 };
const conversions = { control: 0, treatment: 0 };
for (const v of results) {
  const isTreatment = v.variant === "get_free_shipping";
  const bucket = isTreatment ? "treatment" : "control";
  counts[bucket]++;
  events.push({
    event: "$flag_exposure",
    feature_name: "checkout_cta",
    identifier: v.id,
    value: isTreatment ? "get_free_shipping" : "control",
    traits: null,
    metadata: { experiment_id: 1411 },
    timestamp: Date.now(),
  });
  if (rand() < (isTreatment ? 0.14 : 0.08)) {
    events.push({
      event: "checkout_completed",
      feature_name: null,
      identifier: v.id,
      value: null,
      traits: null,
      metadata: {},
      timestamp: Date.now(),
    });
    conversions[bucket]++;
  }
}

const batchPath = join(ROOT, "events-batch.json");
writeFileSync(batchPath, JSON.stringify({ events }));
console.log(`\nPosting ${events.length} events (${results.length} exposures + ${events.length - results.length} conversions)…`);
const { stdout } = await execFileAsync("curl", [
  "-s", "-m", "60", "-X", "POST", "https://events.api.flagsmith.com/v1/events",
  "-H", "Content-Type: application/json",
  "-H", `X-Environment-Key: ${ENV_KEY}`,
  "--data", `@${batchPath}`,
], { timeout: 65_000 });
console.log("events API:", stdout.trim());
console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(1)}s — ${results.length} simulated visitors, seed ${SEED}`);
console.log(`control "Buy now":             ${counts.control} exposures, ${conversions.control} checkouts (${counts.control ? ((conversions.control / counts.control) * 100).toFixed(1) : "0.0"}%)`);
console.log(`treatment "Get free shipping": ${counts.treatment} exposures, ${conversions.treatment} checkouts (${counts.treatment ? ((conversions.treatment / counts.treatment) * 100).toFixed(1) : "0.0"}%)`);
console.log("Give Flagsmith ~1 min, then: flagpilot results --experiment 1411 --refresh");
