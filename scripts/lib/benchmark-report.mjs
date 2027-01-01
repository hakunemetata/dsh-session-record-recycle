// Aggregation helpers: raw.json -> public summary.json.
// Values are rounded for publication; comparisons in tests should use raw
// precision from the raw report.

import { isDeepStrictEqual } from "node:util";
import {
  buildBaseline, DEFAULT_SMALL_SAMPLES, MAX_SUMMARY_BYTES, projectEnvironment, projectTarget, validDate, validateSummary,
} from "./benchmark-summary.mjs";

export const RELEASE_TAGS = {
  old: { version: "2.1.2", sha: "ba94160f3da0a77e27692624911fbd4272ddfa05" },
  new: { version: "3.0.2", sha: "0799b5a68defce31bc9763877b635c9ee26c3e14" },
};

export const MIN_RESPONSE_SAMPLES = 20;
export const MIN_RESPONSE_ROUNDS = 3;
export const CLEAR_SIZES = [20, 200, 1000, 2000];
export const RESPONSE_SIZES = [200, 1000, 2000];
const CASE_GROUPS = ["clear", "response"];
const HISTORY_SEED = 20261231;
const HISTORY_REPEAT = 3;
const HISTORY_PERIOD_MS = 100;

function requireReport(condition, where, message) {
  if (!condition) throw new Error(`${where}: ${message}`);
}

function isCount(value, min = 1) {
  return Number.isSafeInteger(value) && value >= min;
}

function isDuration(value) {
  return Number.isFinite(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSizeList(sizes) {
  return Array.isArray(sizes) && sizes.length > 0 &&
    sizes.every((size) => isCount(size)) && new Set(sizes).size === sizes.length;
}

function requirePassingRound(run, seed, where) {
  requireReport(run.status === "passed" && (run.failures === undefined ||
    (Array.isArray(run.failures) && run.failures.length === 0)), where, "round did not pass");
  requireReport(run.seed === seed, `${where}.seed`, "does not match recipe");
  const checks = run.checks;
  for (const [key, expected] of Object.entries({
    wrongDeletions: 0,
    targetResidue: 0,
    sharedImageRetentionPct: 100,
  })) {
    requireReport(checks?.[key] === expected, `${where}.checks.${key}`, `expected ${expected}`);
  }
  for (const key of ["targetDirsRemaining", "manifestRemaining", "queueRemaining", "journalRemaining",
    "exclusiveImagesRemaining", "projectionCacheRemaining"]) {
    requireReport(checks[key] === undefined || checks[key] === 0, `${where}.checks.${key}`, "expected zero");
  }
  for (const key of ["sharedImagesAllRetained", "orphanImageRetained"]) {
    requireReport(checks[key] === undefined || checks[key] === true, `${where}.checks.${key}`, "expected true");
  }
  // History reports collected before the field was unified use the singular name.
  for (const key of ["sentinelsMissing", "sentinelMissing"]) {
    const missing = checks[key];
    requireReport(missing === undefined || (Array.isArray(missing) && missing.length === 0),
      `${where}.checks.${key}`, "expected no missing sentinels");
  }
  for (const [alive, expected] of [["liveSessionsAlive", "liveSessionsExpected"], ["storagesAlive", "storagesExpected"]]) {
    requireReport(checks[alive] === checks[expected], `${where}.checks.${alive}`, `does not match ${expected}`);
  }
}

function validateFullEnvironment(environment) {
  requireReport(environment && typeof environment === "object" && !Array.isArray(environment),
    "raw.environment", "expected an environment object");
  for (const key of ["os", "cpu", "disk", "node"]) {
    requireReport(isNonEmptyString(environment[key]), `raw.environment.${key}`, "expected a non-empty string");
  }
  requireReport(environment.kernelRelease === undefined || isNonEmptyString(environment.kernelRelease),
    "raw.environment.kernelRelease", "expected a non-empty string when present");
  const { zstd } = environment;
  requireReport(zstd && typeof zstd === "object" && !Array.isArray(zstd) &&
    (zstd.library === null || isNonEmptyString(zstd.library)) &&
    typeof zstd.streamApi === "boolean" && typeof zstd.multiFrameStream === "boolean" &&
    ["native", "fallback"].includes(zstd.pluginPath), "raw.environment.zstd",
    "expected a library version or null, boolean stream flags, and a native or fallback plugin path");
}

function validateFull(raw) {
  requireReport(raw.mode === "full", "raw.mode", "expected full");
  requireReport(validDate(raw.measuredOn), "raw.measuredOn", "expected a valid YYYY-MM-DD date");
  validateFullEnvironment(raw.environment);
  const recipe = raw.recipe;
  requireReport(recipe?.id === "p3-v1", "raw.recipe.id", "expected p3-v1");
  requireReport(isCount(recipe.seed, 0), "raw.recipe.seed", "expected a non-negative integer");
  requireReport(recipe.probePeriodMs === 50, "raw.recipe.probePeriodMs", "expected 50");
  for (const key of ["repeat", "smallSamples"]) {
    requireReport(isCount(recipe[key]), `raw.recipe.${key}`, "expected a positive integer");
  }
  requireReport(recipe.roundTimeoutMs === undefined || isCount(recipe.roundTimeoutMs),
    "raw.recipe.roundTimeoutMs", "expected a positive integer");
  for (const key of ["clearSizes", "responseSizes"]) {
    requireReport(isSizeList(recipe[key]), `raw.recipe.${key}`, "expected unique positive sizes");
  }
  const groups = recipe.cases ?? CASE_GROUPS;
  requireReport(Array.isArray(groups) && groups.length > 0 && new Set(groups).size === groups.length &&
    groups.every((group) => CASE_GROUPS.includes(group)), "raw.recipe.cases", "expected clear and/or response");
  requireReport(/^[a-f0-9]{40}$/.test(raw.target?.sha) && typeof raw.target?.version === "string" &&
    raw.target.version.length > 0, "raw.target", "expected version and commit SHA");
  requireReport(Array.isArray(raw.runs), "raw.runs", "expected recorded rounds");

  const cases = new Map();
  for (const scenario of groups) {
    const sizes = scenario === "clear" ? recipe.clearSizes : recipe.responseSizes;
    for (const size of sizes) {
      const id = scenario === "clear" ? `clear-${size}` : `response-${size}-high`;
      const repeat = scenario === "clear" && size === 20 ? recipe.smallSamples : recipe.repeat;
      cases.set(id, { size, scenario, repeat, indexes: new Set(), inputBytes: null });
    }
  }
  for (const [index, run] of raw.runs.entries()) {
    const where = `raw.runs[${index}] (${run?.caseId ?? "unknown"} round ${run?.index ?? "unknown"})`;
    const entry = cases.get(run?.caseId);
    requireReport(entry && run.scenario === entry.scenario && run.workload?.sessions === entry.size,
      where, "round does not match a recipe case");
    requirePassingRound(run, recipe.seed, where);
    requireReport(isCount(run.index, 0) && run.index <= entry.repeat && run.warmup === (run.index === 0),
      where, "unexpected warmup or formal round index");
    requireReport(!entry.indexes.has(run.index), where, "duplicate round index");
    entry.indexes.add(run.index);
    const highBackground = entry.scenario === "response";
    requireReport(run.workload.items === entry.size && run.workload.driver === "http" &&
      run.workload.backgroundSessions === (highBackground ? 10_000 : 100) &&
      run.workload.backgroundStorages === (highBackground ? 2_000 : 100),
      `${where}.workload`, "does not match recipe workload");
    requireReport(run.checks.removedCount === undefined || run.checks.removedCount === entry.size,
      `${where}.checks.removedCount`, "does not match target count");
    const bytes = run.workload.inputBytes;
    requireReport(isCount(bytes) && (entry.inputBytes === null || entry.inputBytes === bytes),
      `${where}.workload.inputBytes`, "missing or inconsistent input size");
    entry.inputBytes = bytes;
    for (const key of ["visible", "drain"]) {
      requireReport(isDuration(run.stagesMs?.[key]), `${where}.stagesMs.${key}`, "missing or invalid duration");
    }
    requireReport(isDuration(run.memory?.extraPeakRssBytes),
      `${where}.memory.extraPeakRssBytes`, "missing or invalid sample");
  }
  for (const [id, entry] of cases) {
    requireReport(entry.indexes.size === entry.repeat + 1, `raw.runs (${id})`,
      `missing rounds: expected 1 warmup + ${entry.repeat} formal, got ${entry.indexes.size} total`);
  }
  for (const key of ["crashRecovery", "migration"]) {
    const result = raw.correctness?.[key];
    requireReport(result == null || result === true, `raw.correctness.${key}`, "check did not pass");
  }
  return groups;
}

function validateHistoryEnvironment(raw, history) {
  for (const key of ["os", "cpu", "disk", "node", "kernelRelease"]) {
    requireReport(raw.environment[key] === history.environment?.[key],
      `history.environment.${key}`, "missing or does not match full report");
  }
  requireReport(isDeepStrictEqual(raw.environment.zstd, history.environment?.zstd),
    "history.environment.zstd", "missing or does not match full report");
}

function validateHistoryRound(run, job) {
  const { size, index, side, inputBytes } = job;
  const where = `history.runs (${size} sessions, ${side}, round ${index})`;
  const release = RELEASE_TAGS[side];
  requireReport(run?.caseId === `compare-${size}` && run.scenario === "compare" &&
    run.side === side && run.index === index && run.warmup === (index === 0),
    where, "missing or out-of-order paired round");
  requireReport(run.version === release.version && run.sha === release.sha,
    where, `expected v${release.version} at ${release.sha}`);
  requireReport(run.mode === (side === "old" ? "per-item" : "batch"), `${where}.mode`, "wrong deletion mode");
  requirePassingRound(run, HISTORY_SEED, where);
  const workload = run.workload;
  requireReport(workload?.items === size && workload.sessions === size && workload.driver === "http" &&
    workload.backgroundSessions === 100 && workload.backgroundStorages === 100 && workload.inputBytes === inputBytes,
    `${where}.workload`, "does not match paired standard workload");
  requireReport(isDuration(run.stagesMs?.total) && run.stagesMs.pollPeriodMs === HISTORY_PERIOD_MS,
    `${where}.stagesMs`, "missing total duration or wrong polling period");
  return run.stagesMs.total;
}

function buildComparison(raw, history) {
  if (history === undefined) return { ...RELEASE_TAGS, cases: [] };
  requireReport(history?.schemaVersion === 1 && history.mode === "history" && history.comparison,
    "history", "expected a schemaVersion 1 history-mode raw report with comparison data");
  const { recipe, comparison, runs } = history;
  requireReport(recipe?.id === "p3-history-v1", "history.recipe.id", "expected p3-history-v1");
  requireReport(recipe.seed === HISTORY_SEED && recipe.seed === raw.recipe.seed,
    "history.recipe.seed", `expected ${HISTORY_SEED} and the same seed as full`);
  requireReport(recipe.repeat === HISTORY_REPEAT && recipe.repeat === raw.recipe.repeat && recipe.warmup === true,
    "history.recipe.repeat/warmup", "expected 1 warmup and 3 formal rounds, matching full repeat");
  requireReport(recipe.probePeriodMs === HISTORY_PERIOD_MS, "history.recipe.probePeriodMs", "expected 100");
  requireReport(isDeepStrictEqual(recipe.sizes, RESPONSE_SIZES), "history.recipe.sizes", "expected 200,1000,2000");
  validateHistoryEnvironment(raw, history);
  for (const [side, release] of Object.entries(RELEASE_TAGS)) {
    requireReport(comparison[side]?.version === release.version && comparison[side]?.sha === release.sha,
      `history.comparison.${side}`, `expected v${release.version} at ${release.sha}`);
  }
  requireReport(Array.isArray(comparison.cases) && comparison.cases.length === RESPONSE_SIZES.length,
    "history.comparison.cases", "expected exactly three paired size tiers");
  const expectedRounds = RESPONSE_SIZES.length * (HISTORY_REPEAT + 1) * 2;
  requireReport(Array.isArray(runs) && runs.length === expectedRounds, "history.runs",
    `expected ${expectedRounds} paired rounds including warmups`);
  let cursor = 0;
  const cases = RESPONSE_SIZES.map((size, sizeIndex) => {
    const entry = comparison.cases[sizeIndex];
    const where = `history.comparison.cases (${size} sessions)`;
    requireReport(entry?.sessions === size && isCount(entry.inputBytes), where, "wrong size or missing inputBytes");
    const totals = { old: [], new: [] };
    for (let index = 0; index <= HISTORY_REPEAT; index += 1) {
      const order = index > 0 && index % 2 === 0 ? ["new", "old"] : ["old", "new"];
      for (const side of order) {
        const ms = validateHistoryRound(runs[cursor], { size, index, side, inputBytes: entry.inputBytes });
        cursor += 1;
        if (index > 0) totals[side].push(ms);
      }
    }
    const summary = { sessions: size, inputBytes: entry.inputBytes };
    for (const side of ["old", "new"]) {
      const key = `${side}TotalMs`;
      const stats = summarizeRelease(totals[side]);
      requireReport(Object.keys(stats).every((field) => stats[field] === entry[key]?.[field]),
        `${where}.${key}`, "n/median/min/max do not match the paired raw rounds");
      summary[key] = stats;
    }
    return summary;
  });
  return { ...RELEASE_TAGS, cases };
}

function publicCommand(recipe, groups) {
  const args = ["node", "scripts/stress-recycle.mjs", "full",
    "--repeat", recipe.repeat, "--seed", recipe.seed, "--target-ref", "HEAD"];
  if (!isDeepStrictEqual(groups, CASE_GROUPS)) args.push("--cases", groups.join(","));
  if (!isDeepStrictEqual(recipe.clearSizes, CLEAR_SIZES)) args.push("--clear-sizes", recipe.clearSizes.join(","));
  if (!isDeepStrictEqual(recipe.responseSizes, RESPONSE_SIZES)) args.push("--response-sizes", recipe.responseSizes.join(","));
  if (recipe.smallSamples !== DEFAULT_SMALL_SAMPLES) args.push("--small-samples", recipe.smallSamples);
  if (recipe.roundTimeoutMs !== undefined) args.push("--round-timeout-ms", recipe.roundTimeoutMs);
  return args.join(" ");
}

export function recentRank(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

export function median(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round2(value) {
  return value === null || value === undefined || !Number.isFinite(value)
    ? null
    : Number(value.toFixed(2));
}

function summarizeVisible(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: round2(recentRank(sorted, 0.5)),
    p95: round2(recentRank(sorted, 0.95)),
    p99: sorted.length >= 100 ? round2(recentRank(sorted, 0.99)) : null,
  };
}

function summarizeRelease(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    median: round2(median(sorted)),
    min: round2(sorted[0]),
    max: round2(sorted[sorted.length - 1]),
  };
}

function summarizeMemory(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    median: Math.round(median(sorted)),
    max: Math.round(sorted[sorted.length - 1]),
  };
}

function buildCases(runs) {
  const groups = new Map();
  for (const run of runs) {
    if (run.scenario !== "clear" || run.warmup) continue;
    const { sessions, inputBytes } = run.workload;
    let group = groups.get(run.caseId);
    if (!group) {
      group = {
        id: run.caseId,
        sessions,
        inputBytes,
        visible: [],
        release: [],
        extraPeakRss: [],
      };
      groups.set(run.caseId, group);
    }
    group.visible.push(run.stagesMs.visible);
    group.release.push(run.stagesMs.drain);
    group.extraPeakRss.push(run.memory.extraPeakRssBytes);
  }
  return [...groups.values()]
    .sort((a, b) => a.sessions - b.sessions)
    .map((group) => ({
      id: group.id,
      sessions: group.sessions,
      inputBytes: group.inputBytes,
      visibleMs: summarizeVisible(group.visible),
      releaseMs: summarizeRelease(group.release),
      extraPeakRssBytes: summarizeMemory(group.extraPeakRss),
    }));
}

const RESPONSE_ROUTE_FIELDS = [
  ["previewMs", "preview"],
  ["cleanupStatusMs", "cleanupStatus"],
  ["stateMs", "state"],
];

function buildResponseCases(runs) {
  const groups = new Map();
  for (const run of runs) {
    if (run.scenario !== "response" || run.warmup) continue;
    let group = groups.get(run.caseId);
    if (!group) {
      const { sessions, inputBytes } = run.workload;
      group = { id: run.caseId, sessions, inputBytes, rounds: [] };
      groups.set(run.caseId, group);
    }
    group.rounds.push(run);
  }
  const out = [];
  for (const group of [...groups.values()].sort((a, b) => a.sessions - b.sessions)) {
    const entry = {
      id: group.id,
      sessions: group.sessions,
      background: "high",
      inputBytes: group.inputBytes,
    };
    for (const [summaryField, probeName] of RESPONSE_ROUTE_FIELDS) {
      const activeRoundP95 = [];
      const idleRoundP95 = [];
      let idleN = 0;
      let activeN = 0;
      let rounds = 0;
      for (const run of group.rounds) {
        const probe = run.probes?.[probeName];
        if (!probe) continue;
        const active = Array.isArray(probe.activeMs) ? probe.activeMs.filter(isDuration) : [];
        const idle = Array.isArray(probe.idleMs) ? probe.idleMs.filter(isDuration) : [];
        if (active.length < MIN_RESPONSE_SAMPLES || idle.length < MIN_RESPONSE_SAMPLES) continue;
        active.sort((a, b) => a - b);
        idle.sort((a, b) => a - b);
        rounds += 1;
        activeRoundP95.push(round2(recentRank(active, 0.95)));
        idleRoundP95.push(round2(recentRank(idle, 0.95)));
        activeN += active.length;
        idleN += idle.length;
      }
      entry[summaryField] = {
        idleP95: round2(median(idleRoundP95)),
        activeP95: round2(median(activeRoundP95)),
        idleN,
        activeN,
        rounds,
        activeRoundP95Ms: activeRoundP95,
      };
    }
    out.push(entry);
  }
  return out;
}

function buildCorrectness(raw) {
  let wrongDeletions = 0;
  let targetResidue = 0;
  let sharedMin = 100;
  for (const run of raw.runs) {
    if (run.warmup) continue;
    const checks = run.checks;
    wrongDeletions += checks.wrongDeletions;
    targetResidue += checks.targetResidue;
    sharedMin = Math.min(sharedMin, checks.sharedImageRetentionPct);
  }
  return {
    wrongDeletions,
    sharedImageRetentionPct: sharedMin,
    targetResidue,
    crashRecovery: raw.correctness?.crashRecovery ?? null,
    migration: raw.correctness?.migration ?? null,
  };
}

export function buildSummary(raw, history, { baseline } = {}) {
  if (!raw || raw.schemaVersion !== 1) throw new Error("unsupported raw report schema");
  const groups = validateFull(raw);
  requireReport(raw.comparison == null, "raw.comparison", "attach the original history report with --history");
  const comparison = buildComparison(raw, history);
  const { recipe, runs } = raw;
  const summary = {
    schemaVersion: 2,
    recipeId: recipe.id,
    measuredOn: raw.measuredOn,
    seed: recipe.seed,
    repeat: recipe.repeat,
    smallSamples: recipe.smallSamples,
    command: publicCommand(recipe, groups),
    target: projectTarget(raw.target),
    environment: projectEnvironment(raw.environment, true),
    cases: buildCases(runs),
    responseCases: buildResponseCases(runs),
    comparison,
    correctness: buildCorrectness(raw),
    baseline: null,
  };
  if (baseline !== undefined) summary.baseline = buildBaseline(summary, baseline);
  validateSummary(summary);
  return summary;
}

export function serializeSummary(summary) {
  const json = `${JSON.stringify(summary, null, 2)}\n`;
  const bytes = Buffer.byteLength(json, "utf8");
  requireReport(bytes < MAX_SUMMARY_BYTES, "summary",
    `must be smaller than ${MAX_SUMMARY_BYTES} UTF-8 bytes (got ${bytes})`);
  return { json, bytes };
}
