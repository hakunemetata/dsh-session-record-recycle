// Aggregation helpers: raw.json -> public summary.json.
// Values are rounded for publication; comparisons in tests should use raw
// precision from the raw report.

export const RELEASE_TAGS = {
  old: { version: "2.1.2", sha: "ba94160f3da0a77e27692624911fbd4272ddfa05" },
  new: { version: "3.0.2", sha: "0799b5a68defce31bc9763877b635c9ee26c3e14" },
};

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
    if (run.status !== "passed") continue;
    const sessions = run.workload?.sessions;
    if (!Number.isInteger(sessions)) continue;
    const key = `${sessions}:${run.workload?.inputBytes ?? 0}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        id: `clear-${sessions}`,
        sessions,
        inputBytes: run.workload?.inputBytes ?? 0,
        visible: [],
        release: [],
        extraPeakRss: [],
      };
      groups.set(key, group);
    }
    if (Number.isFinite(run.stagesMs?.visible)) group.visible.push(run.stagesMs.visible);
    if (Number.isFinite(run.stagesMs?.drain)) group.release.push(run.stagesMs.drain);
    if (Number.isFinite(run.memory?.extraPeakRssBytes)) group.extraPeakRss.push(run.memory.extraPeakRssBytes);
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
    if (run.status !== "passed") continue;
    const sessions = run.workload?.sessions;
    if (!Number.isInteger(sessions)) continue;
    const key = `${sessions}:${run.workload?.inputBytes ?? 0}`;
    let group = groups.get(key);
    if (!group) {
      group = { id: `response-${sessions}-high`, sessions, inputBytes: run.workload?.inputBytes ?? 0, rounds: [] };
      groups.set(key, group);
    }
    group.rounds.push(run);
  }
  const out = [];
  for (const group of [...groups.values()].sort((a, b) => a.sessions - b.sessions)) {
    const entry = {
      id: group.id,
      sessions: group.sessions,
      background: "high",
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
        const active = (probe.activeMs ?? []).filter(Number.isFinite).sort((a, b) => a - b);
        const idle = (probe.idleMs ?? []).filter(Number.isFinite).sort((a, b) => a - b);
        if (active.length === 0 || idle.length === 0) continue;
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

function buildComparison(raw) {
  const source = raw.comparison;
  const oldInfo = source?.old ?? RELEASE_TAGS.old;
  const newInfo = source?.new ?? RELEASE_TAGS.new;
  const cases = [];
  for (const entry of source?.cases ?? []) {
    const oldTotal = entry.oldTotalMs;
    const newTotal = entry.newTotalMs;
    if (!oldTotal || !newTotal) continue;
    if (![oldTotal.median, oldTotal.min, oldTotal.max, newTotal.median, newTotal.min, newTotal.max].every(Number.isFinite)) continue;
    cases.push({
      sessions: entry.sessions,
      inputBytes: entry.inputBytes,
      oldTotalMs: {
        n: oldTotal.n,
        median: round2(oldTotal.median),
        min: round2(oldTotal.min),
        max: round2(oldTotal.max),
      },
      newTotalMs: {
        n: newTotal.n,
        median: round2(newTotal.median),
        min: round2(newTotal.min),
        max: round2(newTotal.max),
      },
    });
  }
  return { old: oldInfo, new: newInfo, cases };
}

function buildCorrectness(raw) {
  const runs = raw.runs.filter((run) => run.status === "passed" && !run.warmup);
  let wrongDeletions = 0;
  let targetResidue = 0;
  let sharedMin = null;
  let haveChecks = false;
  for (const run of runs) {
    const checks = run.checks;
    if (!checks) continue;
    haveChecks = true;
    if (Number.isFinite(checks.wrongDeletions)) wrongDeletions += checks.wrongDeletions;
    if (Number.isFinite(checks.targetResidue)) targetResidue += checks.targetResidue;
    if (Number.isFinite(checks.sharedImageRetentionPct)) {
      sharedMin = sharedMin === null ? checks.sharedImageRetentionPct : Math.min(sharedMin, checks.sharedImageRetentionPct);
    }
  }
  return {
    wrongDeletions: haveChecks ? wrongDeletions : null,
    sharedImageRetentionPct: sharedMin,
    targetResidue: haveChecks ? targetResidue : null,
    crashRecovery: raw.correctness?.crashRecovery ?? null,
    migration: raw.correctness?.migration ?? null,
  };
}

export function buildSummary(raw) {
  if (!raw || raw.schemaVersion !== 1) throw new Error("unsupported raw report schema");
  const runs = Array.isArray(raw.runs) ? raw.runs : [];
  return {
    schemaVersion: 1,
    recipeId: raw.recipe?.id ?? "p3-v1",
    measuredOn: raw.measuredOn,
    seed: raw.recipe?.seed,
    repeat: raw.recipe?.repeat,
    command: raw.command,
    target: raw.target,
    environment: raw.environment,
    cases: buildCases(runs),
    responseCases: buildResponseCases(runs),
    comparison: buildComparison(raw),
    correctness: buildCorrectness(raw),
  };
}
