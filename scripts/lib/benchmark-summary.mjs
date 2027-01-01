import { isDeepStrictEqual } from "node:util";

export const MAX_SUMMARY_BYTES = 20000;
export const DEFAULT_SMALL_SAMPLES = 120;

export const RESPONSE_ROWS = [
  ["previewMs", "会话操作预览"],
  ["cleanupStatusMs", "清理进度查询"],
  ["stateMs", "回收站列表刷新"],
];

function fail(where, message) {
  throw new Error(`摘要格式错误：${where} ${message}`);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireField(object, key, where) {
  if (!Object.hasOwn(object, key)) fail(`${where}.${key}`, "缺少必需字段");
  return object[key];
}

function readNullableNumber(object, key, where, options = {}) {
  const { integer = false, min = 0 } = options;
  const label = `${where}.${key}`;
  const value = requireField(object, key, where);
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) fail(label, "必须是有限数值或 null");
  if (value < min) fail(label, `必须不小于 ${min}`);
  if (integer && !Number.isInteger(value)) fail(label, "必须是整数");
  return value;
}

function readNumber(object, key, where, options = {}) {
  const value = readNullableNumber(object, key, where, options);
  if (value === null) fail(`${where}.${key}`, "不能为空");
  return value;
}

function readOptionalNumber(object, key, where, options = {}) {
  if (!Object.hasOwn(object, key)) return null;
  return readNullableNumber(object, key, where, options);
}

function readOptionalBytes(object, where) {
  return readOptionalNumber(object, "inputBytes", where, { integer: true, min: 0 });
}

function readRoundArray(object, key, where, n) {
  if (!Object.hasOwn(object, key)) return null;
  const value = object[key];
  if (value === null) return null;
  if (!Array.isArray(value)) fail(`${where}.${key}`, "必须是数值数组或 null");
  if (value.length !== n) fail(`${where}.${key}`, `共 ${value.length} 个值，与 n=${n} 不一致`);
  value.forEach((item, index) => {
    if (typeof item !== "number" || !Number.isFinite(item) || item < 0) {
      fail(`${where}.${key}[${index}]`, "必须是非负有限数值");
    }
  });
  return value;
}

function normalizeVisibleMs(raw, where) {
  if (raw === null) return null;
  if (!isRecord(raw)) fail(where, "必须是对象或 null");
  const n = readNumber(raw, "n", where, { integer: true, min: 0 });
  const p50 = readNullableNumber(raw, "p50", where);
  const p95 = readNullableNumber(raw, "p95", where);
  const p99 = readOptionalNumber(raw, "p99", where);
  readRoundArray(raw, "visibleRoundMs", where, n);
  readRoundArray(raw, "roundMs", where, n);
  if (p50 !== null && p95 !== null && p50 > p95) fail(where, "分位次序必须满足 p50 <= p95");
  if (p95 !== null && p99 !== null && p95 > p99) fail(where, "分位次序必须满足 p95 <= p99");
  if (n > 0) {
    if (p50 === null) fail(`${where}.p50`, "n > 0 时不能为空");
    if (p95 === null) fail(`${where}.p95`, "n > 0 时不能为空");
    return { n, p50, p95, p99 };
  }
  return null;
}

function normalizeRangeMs(raw, where, roundKey) {
  if (raw === null) return null;
  if (!isRecord(raw)) fail(where, "必须是对象或 null");
  const n = readNumber(raw, "n", where, { integer: true, min: 0 });
  const median = readOptionalNumber(raw, "median", where);
  const min = readOptionalNumber(raw, "min", where);
  const max = readOptionalNumber(raw, "max", where);
  readRoundArray(raw, roundKey, where, n);
  if (roundKey !== "roundMs") readRoundArray(raw, "roundMs", where, n);
  if (min !== null && median !== null && min > median) fail(where, "范围次序必须满足 min <= median");
  if (median !== null && max !== null && median > max) fail(where, "范围次序必须满足 median <= max");
  if (n > 0) {
    if (median === null) fail(`${where}.median`, "n > 0 时不能为空");
    if (min === null) fail(`${where}.min`, "n > 0 时不能为空");
    if (max === null) fail(`${where}.max`, "n > 0 时不能为空");
    return { n, median, min, max };
  }
  return null;
}

function normalizeClearCase(raw, index) {
  const where = `cases[${index}]`;
  if (!isRecord(raw)) fail(where, "必须是对象");
  const sessions = readNumber(raw, "sessions", where, { integer: true, min: 1 });
  const inputBytes = readOptionalBytes(raw, where);
  const visibleRaw = requireField(raw, "visibleMs", where);
  const releaseRaw = requireField(raw, "releaseMs", where);
  const visibleMs = normalizeVisibleMs(visibleRaw, `${where}.visibleMs`);
  const releaseMs = normalizeRangeMs(releaseRaw, `${where}.releaseMs`, "releaseRoundMs");
  for (const [key, statRaw, statName] of [
    ["visibleRoundMs", visibleRaw, "visibleMs"],
    ["releaseRoundMs", releaseRaw, "releaseMs"],
  ]) {
    if (!Object.hasOwn(raw, key) || raw[key] === null) continue;
    if (!isRecord(statRaw)) fail(`${where}.${key}`, `缺少对应的 ${statName} 统计对象`);
    readRoundArray(raw, key, where, statRaw.n);
  }
  if (visibleMs !== null && releaseMs !== null && visibleMs.n !== releaseMs.n) {
    fail(where, `同一档的列表消失与空间释放样本数必须一致（列表消失 n=${visibleMs.n}，空间释放 n=${releaseMs.n}）`);
  }
  const pickRounds = (...candidates) => {
    for (const candidate of candidates) {
      if (Array.isArray(candidate)) return candidate;
    }
    return null;
  };
  const visibleRounds = pickRounds(
    isRecord(visibleRaw) ? visibleRaw.visibleRoundMs : null,
    isRecord(visibleRaw) ? visibleRaw.roundMs : null,
    raw.visibleRoundMs,
  );
  const releaseRounds = pickRounds(
    isRecord(releaseRaw) ? releaseRaw.releaseRoundMs : null,
    isRecord(releaseRaw) ? releaseRaw.roundMs : null,
    raw.releaseRoundMs,
  );
  if (visibleRounds !== null && releaseRounds !== null && visibleRounds.length !== releaseRounds.length) {
    fail(where, "同一档的列表消失与空间释放逐轮样本数必须一致");
  }
  return { index, sessions, inputBytes, visibleMs, releaseMs };
}

function normalizeResponseMetric(raw, where, projected) {
  if (raw === null) return null;
  if (!isRecord(raw)) fail(where, "必须是对象或 null");
  const idleP95 = readNullableNumber(raw, "idleP95", where);
  const activeP95 = readNullableNumber(raw, "activeP95", where);
  const idleN = readNullableNumber(raw, "idleN", where, { integer: true, min: 0 });
  const activeN = readNullableNumber(raw, "activeN", where, { integer: true, min: 0 });
  const rounds = readNullableNumber(raw, "rounds", where, { integer: true, min: 0 });
  if (projected) return { idleP95, activeP95, idleN, activeN, rounds };
  const roundRaw = requireField(raw, "activeRoundP95Ms", where);
  let activeRoundP95Ms = null;
  if (roundRaw !== null) {
    if (!Array.isArray(roundRaw)) fail(`${where}.activeRoundP95Ms`, "必须是数值数组或 null");
    roundRaw.forEach((item, index) => {
      if (typeof item !== "number" || !Number.isFinite(item) || item < 0) {
        fail(`${where}.activeRoundP95Ms[${index}]`, "必须是非负有限数值");
      }
    });
    activeRoundP95Ms = roundRaw;
  }
  if (rounds !== null) {
    if (activeRoundP95Ms === null) {
      if (rounds !== 0) fail(`${where}.activeRoundP95Ms`, `rounds=${rounds} 时不能为空`);
    } else if (activeRoundP95Ms.length !== rounds) {
      fail(`${where}.activeRoundP95Ms`, `共 ${activeRoundP95Ms.length} 个值，与 rounds=${rounds} 不一致`);
    }
  } else if (activeRoundP95Ms !== null && activeRoundP95Ms.length > 0) {
    fail(`${where}.rounds`, "存在逐轮 P95 数组时不能为空");
  }
  return { idleP95, activeP95, idleN, activeN, rounds, activeRoundP95Ms };
}

function normalizeResponseCase(raw, index, projected = false) {
  const where = `responseCases[${index}]`;
  if (!isRecord(raw)) fail(where, "必须是对象");
  const sessions = readNumber(raw, "sessions", where, { integer: true, min: 1 });
  let background = null;
  if (Object.hasOwn(raw, "background") && raw.background !== null) {
    if (typeof raw.background !== "string") fail(`${where}.background`, "必须是字符串或 null");
    background = raw.background;
  }
  const metrics = RESPONSE_ROWS.map(([key]) => [
    key, normalizeResponseMetric(requireField(raw, key, where), `${where}.${key}`, projected),
  ]);
  return { index, sessions, background, ...Object.fromEntries(metrics) };
}

const VERSION_PATTERN = /^v?\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function normalizeVersion(raw, where) {
  if (typeof raw !== "string" || raw.length === 0) fail(where, "必须是非空版本字符串");
  if (raw.length > 24 || !VERSION_PATTERN.test(raw)) fail(where, "版本格式不合法");
  return raw;
}

export function benchmarkArchivePath(version) {
  return `assets/benchmark/v${normalizeVersion(version, "target.version").replace(/^v/, "")}`;
}

function normalizeComparisonCase(raw, index) {
  const where = `comparison.cases[${index}]`;
  if (!isRecord(raw)) fail(where, "必须是对象");
  const sessions = readNumber(raw, "sessions", where, { integer: true, min: 1 });
  const inputBytes = readOptionalBytes(raw, where);
  const oldRaw = requireField(raw, "oldTotalMs", where);
  const newRaw = requireField(raw, "newTotalMs", where);
  const oldTotalMs = normalizeRangeMs(oldRaw, `${where}.oldTotalMs`, "roundMs");
  const newTotalMs = normalizeRangeMs(newRaw, `${where}.newTotalMs`, "roundMs");
  for (const [key, statRaw, statName] of [
    ["oldRoundMs", oldRaw, "oldTotalMs"],
    ["newRoundMs", newRaw, "newTotalMs"],
  ]) {
    if (!Object.hasOwn(raw, key) || raw[key] === null) continue;
    if (!isRecord(statRaw)) fail(`${where}.${key}`, `缺少对应的 ${statName} 统计对象`);
    readRoundArray(raw, key, where, statRaw.n);
  }
  if (oldTotalMs !== null && newTotalMs !== null && oldTotalMs.n !== newTotalMs.n) {
    fail(where, `同一档两版的每轮样本数必须一致（旧版 n=${oldTotalMs.n}，新版 n=${newTotalMs.n}）`);
  }
  return { index, sessions, inputBytes, oldTotalMs, newTotalMs };
}

function normalizeComparison(raw) {
  if (!isRecord(raw)) fail("comparison", "必须是对象");
  const oldRaw = requireField(raw, "old", "comparison");
  const newRaw = requireField(raw, "new", "comparison");
  if (!isRecord(oldRaw)) fail("comparison.old", "必须是对象");
  if (!isRecord(newRaw)) fail("comparison.new", "必须是对象");
  const oldVersion = normalizeVersion(requireField(oldRaw, "version", "comparison.old"), "comparison.old.version");
  const newVersion = normalizeVersion(requireField(newRaw, "version", "comparison.new"), "comparison.new.version");
  const casesRaw = requireField(raw, "cases", "comparison");
  if (!Array.isArray(casesRaw)) fail("comparison.cases", "必须是数组");
  if (casesRaw.length === 0) fail("comparison.cases", "至少需要一个档位");
  const cases = casesRaw
    .map((item, index) => normalizeComparisonCase(item, index))
    .sort((a, b) => a.sessions - b.sessions || a.index - b.index);
  return { oldVersion, newVersion, cases };
}

function normalizeCases(rawCases) {
  if (!Array.isArray(rawCases)) fail("cases", "必须是数组");
  if (rawCases.length === 0) fail("cases", "至少需要一个档位");
  return rawCases
    .map((item, index) => normalizeClearCase(item, index))
    .sort((a, b) => a.sessions - b.sessions || a.index - b.index);
}

function normalizeResponseCases(rawCases) {
  if (!Array.isArray(rawCases)) fail("responseCases", "必须是数组");
  if (rawCases.length === 0) fail("responseCases", "至少需要一个档位");
  return rawCases
    .map((item, index) => normalizeResponseCase(item, index))
    .sort((a, b) => a.sessions - b.sessions || a.index - b.index);
}

function validateV1(summary) {
  const cases = normalizeCases(requireField(summary, "cases", "$"));
  const responseCases = normalizeResponseCases(requireField(summary, "responseCases", "$"));
  const comparison = normalizeComparison(requireField(summary, "comparison", "$"));
  let targetVersion = null;
  if (isRecord(summary.target) && typeof summary.target.version === "string" && summary.target.version.length > 0) {
    targetVersion = summary.target.version;
  }
  const measuredOn = typeof summary.measuredOn === "string" && summary.measuredOn.length > 0 ? summary.measuredOn : null;
  return { cases, responseCases, comparison, targetVersion, measuredOn };
}

export function publicEnvironment(environment, legacy = false) {
  const darwin = /^(Darwin|macOS) (\d+(?:\.\d+)+) (\w+)$/.exec(environment?.os);
  if (!darwin) return environment;
  const [, name, release, arch] = darwin;
  if (name === "Darwin" && environment.kernelRelease !== undefined && environment.kernelRelease !== release) {
    fail("environment.kernelRelease", "与 Darwin 内核版本冲突");
  }
  if (environment.kernelRelease === undefined && (name === "Darwin" || legacy)) {
    return { ...environment, os: `Darwin ${release} ${arch}`, kernelRelease: release };
  }
  return environment;
}

export function validDate(value) {
  const timestamp = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

export function projectEnvironment(raw, legacy = false) {
  if (!isRecord(raw)) fail("environment", "必须是对象");
  for (const key of ["os", "cpu", "disk", "node"]) {
    if (typeof raw[key] !== "string" || raw[key].trim() === "") fail(`environment.${key}`, "必须是非空字符串");
  }
  const { os, kernelRelease, cpu, disk, node, zstd } = publicEnvironment(raw, legacy);
  const system = /^(\w+) (\S+) (\w+)$/.exec(os);
  if (!system || typeof kernelRelease !== "string" || !/^\S+$/.test(kernelRelease)) {
    fail("environment.os/kernelRelease", "需要系统、架构和内核版本");
  }
  if (!isRecord(zstd) || !(zstd.library === null || (typeof zstd.library === "string" && zstd.library.trim())) ||
    typeof zstd.streamApi !== "boolean" || typeof zstd.multiFrameStream !== "boolean" ||
    !["native", "fallback"].includes(zstd.pluginPath)) {
    fail("environment.zstd", "需要版本、流式能力与解压路径");
  }
  return { os, kernelRelease, cpu, disk, node,
    zstd: { library: zstd.library, streamApi: zstd.streamApi, multiFrameStream: zstd.multiFrameStream,
      pluginPath: zstd.pluginPath } };
}

export function projectTarget(raw) {
  if (!isRecord(raw)) fail("target", "必须是对象");
  const { sha, dirty, dirtyDigest } = raw;
  const version = normalizeVersion(raw.version, "target.version");
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) fail("target.sha", "需要完整提交 SHA");
  if (dirty !== undefined && typeof dirty !== "boolean") fail("target.dirty", "必须是布尔值");
  if (dirty === true && (typeof dirtyDigest !== "string" || !/^[a-f0-9]{64}$/.test(dirtyDigest))) {
    fail("target.dirtyDigest", "工作树实测需要 SHA-256 指纹");
  }
  if (dirty !== true && dirtyDigest !== undefined) fail("target.dirtyDigest", "仅用于工作树实测");
  return { version, sha, ...(dirty === undefined ? {} : { dirty }), ...(dirty ? { dirtyDigest } : {}) };
}

function projectCases(items, kind, project) {
  if (!Array.isArray(items)) fail(kind, "必须是数组");
  const ids = new Set();
  return items.map((entry, index) => {
    const row = project(entry, index);
    const key = kind === "cases" ? `clear-${row.sessions}` : `response-${row.sessions}-high`;
    if (entry.id !== key || ids.has(key)) fail(`${kind}[${index}].id`, "档位 ID 不合法或重复");
    ids.add(key);
    return { id: key, ...row };
  }).sort((a, b) => a.sessions - b.sessions);
}

function validatePublishedDurations(where, values) {
  for (const [key, ms] of Object.entries(values)) {
    if (ms == null) continue;
    const hundredths = Math.round(ms * 100);
    if (!Number.isSafeInteger(hundredths) || hundredths / 100 !== ms) {
      fail(`${where}.${key}`, "需要可表示为百分之一毫秒的数值");
    }
  }
}

function projectMeasurement(summary, { legacy = false, projected = false } = {}) {
  const { recipeId, measuredOn } = summary;
  if (typeof recipeId !== "string" || !/^[a-z0-9-]{1,32}$/.test(recipeId)) fail("recipeId", "配方 ID 不合法");
  if (!validDate(measuredOn)) fail("measuredOn", "需要有效的 YYYY-MM-DD 日期");
  const repeat = readNumber(summary, "repeat", "$", { integer: true, min: 1 });
  const seed = readNumber(summary, "seed", "$", { integer: true });
  // v1 omitted the default and only wrote overrides to its generated command.
  const legacySmallSamples = typeof summary.command === "string"
    ? /(?:^| )--small-samples (\d+)(?: |$)/.exec(summary.command)?.[1] : undefined;
  const smallSamples = legacy ? Number(legacySmallSamples ?? DEFAULT_SMALL_SAMPLES)
    : readNumber(summary, "smallSamples", "$", { integer: true, min: 1 });
  if (!Number.isSafeInteger(smallSamples) || smallSamples < 1) fail("smallSamples", "需要正整数");

  const cases = projectCases(summary.cases, "cases", (entry, index) => {
    const { sessions, visibleMs, releaseMs } = normalizeClearCase(entry, index);
    const where = `cases[${index}]`;
    const inputBytes = readNullableNumber(entry, "inputBytes", where, { integer: true, min: 1 });
    const { n, p50, p95 } = visibleMs ?? {};
    const rounds = sessions === 20 ? smallSamples : repeat;
    if ([visibleMs, releaseMs].some((stat) => stat?.n > rounds)) fail(`${where}.n`, "超过正式轮数");
    validatePublishedDurations(`${where}.visibleMs`, { p50, p95, p99: visibleMs?.p99 });
    validatePublishedDurations(`${where}.releaseMs`, { median: releaseMs?.median, min: releaseMs?.min, max: releaseMs?.max });
    return { sessions, inputBytes, visibleMs: visibleMs && { n, p50, p95 }, releaseMs };
  });
  const clearBySize = new Map(cases.map((entry) => [entry.sessions, entry]));
  const responseCases = projectCases(summary.responseCases, "responseCases", (entry, index) => {
    const { index: _, ...row } = normalizeResponseCase(entry, index, projected);
    const { sessions, background } = row;
    const where = `responseCases[${index}]`;
    if (!legacy) requireField(entry, "background", where);
    if (background !== null && !/^[a-z0-9-]{1,24}$/.test(background)) fail(`${where}.background`, "背景标识不合法");
    // p3-v1 builds identical target logs for the same seed/size in both scenarios.
    const legacyBytes = legacy && !Object.hasOwn(entry, "inputBytes");
    const inputBytes = legacyBytes
      ? (recipeId === "p3-v1" && background === "high" ? clearBySize.get(sessions)?.inputBytes ?? null : null)
      : readNullableNumber(entry, "inputBytes", where, { integer: true, min: 1 });
    for (const [key] of RESPONSE_ROWS) {
      if (!row[key]) continue;
      const { activeRoundP95Ms, ...metric } = row[key];
      if (metric.rounds > repeat) fail(`${where}.${key}.rounds`, "超过正式轮数");
      validatePublishedDurations(`${where}.${key}`, { idleP95: metric.idleP95, activeP95: metric.activeP95 });
      row[key] = metric;
    }
    return { ...row, inputBytes };
  });
  return { target: projectTarget(summary.target), measuredOn, recipeId, seed, repeat, smallSamples,
    environment: projectEnvironment(summary.environment, legacy), cases, responseCases };
}

function validateCorrectness(raw) {
  if (!isRecord(raw) || raw.wrongDeletions !== 0 || raw.targetResidue !== 0 || raw.sharedImageRetentionPct !== 100 ||
    ![null, true].includes(raw.crashRecovery) || ![null, true].includes(raw.migration)) {
    fail("correctness", "正确性检查未通过或字段缺失");
  }
}

function comparableEnvironment({ os, ...environment }) {
  const [name, version, arch] = os.split(" ");
  const system = name === "macOS" ? "Darwin" : name;
  return { system, arch, product: name === "macOS" ? version : null, ...environment };
}

function compatibility(current, baseline) {
  const reasons = ["recipeId", "seed", "repeat", "smallSamples"].filter((key) => current[key] !== baseline[key]);
  const before = comparableEnvironment(baseline.environment);
  const after = comparableEnvironment(current.environment);
  for (const key of ["system", "arch", "kernelRelease", "cpu", "disk", "node", "zstd"]) {
    if (!isDeepStrictEqual(before[key], after[key])) reasons.push(`environment.${key}`);
  }
  if (before.product && after.product && before.product !== after.product) reasons.push("environment.product");
  const caseIssues = {};
  for (const kind of ["cases", "responseCases"]) {
    const previous = new Map(baseline[kind].map((entry) => [entry.id, entry]));
    for (const entry of current[kind]) {
      const old = previous.get(entry.id);
      if (!old) continue;
      const issues = [];
      if (entry.inputBytes === null || old.inputBytes !== entry.inputBytes) issues.push("inputBytes");
      if (kind === "responseCases" && (entry.background === null || old.background !== entry.background)) {
        issues.push("background");
      }
      if (issues.length) caseIssues[entry.id] = issues;
    }
  }
  if (isDeepStrictEqual(current, baseline)) fail("baseline", "与当前摘要为同一份实测");
  return { status: reasons.length ? "incompatible" : "comparable", reasons, caseIssues };
}

/** Import the published measurement itself, without carrying over its older comparison. */
export function buildBaseline(current, summary) {
  if (!isRecord(summary) || ![1, 2].includes(summary.schemaVersion)) fail("baseline.schemaVersion", "只支持版本 1 或 2");
  validateCorrectness(summary.correctness);
  const baseline = projectMeasurement(summary, { legacy: summary.schemaVersion === 1 });
  return { source: { type: "published-summary", schemaVersion: summary.schemaVersion },
    ...baseline, ...compatibility(projectMeasurement(current), baseline) };
}

function validateV2(summary) {
  validateCorrectness(summary.correctness);
  const current = projectMeasurement(summary);
  const raw = requireField(summary, "baseline", "$");
  if (raw === null) return { schemaVersion: 2, current, baseline: null };
  if (!isRecord(raw) || raw.source?.type !== "published-summary" || ![1, 2].includes(raw.source.schemaVersion)) {
    fail("baseline.source", "需要已发布摘要的来源和 schemaVersion");
  }
  const baseline = projectMeasurement(raw, { projected: true });
  const state = compatibility(current, baseline);
  for (const [key, value] of Object.entries(state)) {
    if (!isDeepStrictEqual(raw[key], value)) fail(`baseline.${key}`, "与摘要内容不符");
  }
  return { schemaVersion: 2, current, baseline: { ...baseline, ...state } };
}

/** Validate chart inputs while preserving the original v1 rendering model. */
export function validateSummary(summary) {
  if (!isRecord(summary)) fail("$", "必须是 JSON 对象");
  const schemaVersion = requireField(summary, "schemaVersion", "$");
  if (schemaVersion === 1) return validateV1(summary);
  if (schemaVersion === 2) return validateV2(summary);
  fail("schemaVersion", "只支持版本 1 或 2");
}

/** Calculate a signed percent and its display text from published milliseconds. */
export function benchmarkDelta(baseline, current) {
  if (baseline == null || current == null || baseline === 0) return null;
  const oldTicks = Math.round(baseline * 100);
  const newTicks = Math.round(current * 100);
  const hundredths = Number.isSafeInteger(oldTicks) && Number.isSafeInteger(newTicks) &&
    oldTicks / 100 === baseline && newTicks / 100 === current;
  const ratio = hundredths ? (newTicks - oldTicks) / oldTicks : (current - baseline) / baseline;
  const percent = ratio * 100;
  if (percent === 0) return { percent, label: "0.0%" };
  const tenths = hundredths ? Math.abs(newTicks - oldTicks) * 1000 / oldTicks : Math.abs(ratio) * 1000;
  const rounded = Math.round(tenths);
  const sign = percent < 0 ? "−" : "+";
  const label = rounded === 0 ? `${percent < 0 ? "减少" : "增加"} <0.1%` : `${sign}${(rounded / 10).toFixed(1)}%`;
  return { percent, label };
}
