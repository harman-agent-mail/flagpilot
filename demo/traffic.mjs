// FlagPilot demo traffic — simulated shoppers for experiment #1411.
//
// Simulates N visitors with stable identifiers (deterministic bucketing:
// the same visitor always sees the same variation). Each visitor is
// exposed to the `checkout_cta` flag via getExperimentFlag (records a
// $flag_exposure event); a seeded share then "completes checkout"
// (trackEvent('checkout_completed')). Conversion rates are seeded so the
// run is reproducible: control ~8%, treatment ~14%.
//
// This is the demo accelerator from Flagsmith's own agent guide —
// simulated traffic is acceptable for the hackathon demo (kickoff stream,
// ~26:00). No real users involved; identifiers are prefixed `sim-`.
//
// Usage: node traffic.mjs [--visitors 300] [--seed 42]

import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Flagsmith } from "@flagsmith/nodejs";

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

const envKey = process.env.FLAGSMITH_ENVIRONMENT_KEY;
if (!envKey) throw new Error("FLAGSMITH_ENVIRONMENT_KEY is not set (see ../.env).");

const fs = new Flagsmith({
  environmentKey: envKey,
  enableEvents: true,
  defaultFlagHandler: () => ({ enabled: true, value: "Buy now" }),
});

const rand = rng(SEED);
const counts = { control: 0, treatment: 0 };
const conversions = { control: 0, treatment: 0 };
const t0 = Date.now();

for (let i = 1; i <= VISITORS; i++) {
  const id = `sim-visitor-${String(i).padStart(4, "0")}`;
  let flag;
  try {
    flag = await fs.getExperimentFlag("checkout_cta", id);
  } catch (e) {
    console.error(`visitor ${i}: getExperimentFlag failed: ${e.message}`);
    break;
  }
  const value = typeof flag.value === "string" ? flag.value : "Buy now";
  const isTreatment = value === "Get free shipping";
  const bucket = isTreatment ? "treatment" : "control";
  counts[bucket]++;
  // Seeded conversion: treatment converts more often.
  const p = isTreatment ? 0.14 : 0.08;
  if (rand() < p) {
    fs.trackEvent("checkout_completed", { identifier: id });
    conversions[bucket]++;
  }
  if (i % 100 === 0) console.log(`… ${i}/${VISITORS} visitors`);
}

await fs.flushEvents();
console.log(`\nDone in ${((Date.now() - t0) / 1000).toFixed(1)}s — ${VISITORS} simulated visitors, seed ${SEED}`);
console.log(`control "Buy now":        ${counts.control} exposures, ${conversions.control} checkouts (${counts.control ? ((conversions.control / counts.control) * 100).toFixed(1) : "0.0"}%)`);
console.log(`treatment "Get free shipping": ${counts.treatment} exposures, ${conversions.treatment} checkouts (${counts.treatment ? ((conversions.treatment / counts.treatment) * 100).toFixed(1) : "0.0"}%)`);
console.log("Events flushed. Give Flagsmith ~1 min, then: flagpilot results --experiment 1411 --refresh");
