#!/usr/bin/env node
// 从公开的性能实测摘要生成六张确定性 SVG 图表。
// 只使用 Node 内置模块；导入本模块不会执行命令行，也不会写文件。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIDTH = 860;
const FONT_STACK =
  "system-ui, -apple-system, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";
const DEFAULT_INPUT_RELATIVE = "assets/benchmark/summary.json";
const DEFAULT_OUT_DIR_RELATIVE = "assets/benchmark";

export const MAX_SUMMARY_BYTES = 20000;
const MIN_RESPONSE_ROUNDS = 3;
const MIN_RESPONSE_SAMPLES_PER_ROUND = 20;
const MIN_COMPARISON_ROUNDS = 3;

export const THEMES = Object.freeze({
  light: Object.freeze({
    bg: "#FFFFFF",
    text: "#17212F",
    muted: "#475569",
    grid: "#CBD5E1",
    series1: "#195FA8",
    series2: "#A44300",
    idle: "#526174",
    interval: "#334155",
  }),
  dark: Object.freeze({
    bg: "#111827",
    text: "#F3F4F6",
    muted: "#CBD5E1",
    grid: "#475569",
    series1: "#73B9FF",
    series2: "#FFB36B",
    idle: "#AAB8C8",
    interval: "#B5C3D2",
  }),
});

export const CHART_FILES = Object.freeze([
  "cleanup-timing.light.svg",
  "cleanup-timing.dark.svg",
  "responsiveness.light.svg",
  "responsiveness.dark.svg",
  "version-comparison.light.svg",
  "version-comparison.dark.svg",
]);

const VERSION_PATTERN = /^v?\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/* -------------------------------------------------------------------------- */
/* 校验与归一化                                                               */
/* -------------------------------------------------------------------------- */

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
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(label, "必须是有限数值或 null");
  }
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
  if (value.length !== n) {
    fail(`${where}.${key}`, `共 ${value.length} 个值，与 n=${n} 不一致`);
  }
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

  if (p50 !== null && p95 !== null && p50 > p95) {
    fail(where, "分位次序必须满足 p50 <= p95");
  }
  if (p95 !== null && p99 !== null && p95 > p99) {
    fail(where, "分位次序必须满足 p95 <= p99");
  }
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

  if (min !== null && median !== null && min > median) {
    fail(where, "范围次序必须满足 min <= median");
  }
  if (median !== null && max !== null && median > max) {
    fail(where, "范围次序必须满足 median <= max");
  }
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

function normalizeResponseMetric(raw, where) {
  if (raw === null) return null;
  if (!isRecord(raw)) fail(where, "必须是对象或 null");
  const idleP95 = readNullableNumber(raw, "idleP95", where);
  const activeP95 = readNullableNumber(raw, "activeP95", where);
  const idleN = readNullableNumber(raw, "idleN", where, { integer: true, min: 0 });
  const activeN = readNullableNumber(raw, "activeN", where, { integer: true, min: 0 });
  const rounds = readNullableNumber(raw, "rounds", where, { integer: true, min: 0 });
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

function normalizeResponseCase(raw, index) {
  const where = `responseCases[${index}]`;
  if (!isRecord(raw)) fail(where, "必须是对象");
  const sessions = readNumber(raw, "sessions", where, { integer: true, min: 1 });
  let background = null;
  if (Object.hasOwn(raw, "background") && raw.background !== null) {
    if (typeof raw.background !== "string") fail(`${where}.background`, "必须是字符串或 null");
    background = raw.background;
  }
  const previewMs = normalizeResponseMetric(requireField(raw, "previewMs", where), `${where}.previewMs`);
  const cleanupStatusMs = normalizeResponseMetric(
    requireField(raw, "cleanupStatusMs", where),
    `${where}.cleanupStatusMs`,
  );
  const stateMs = normalizeResponseMetric(requireField(raw, "stateMs", where), `${where}.stateMs`);
  return { index, sessions, background, previewMs, cleanupStatusMs, stateMs };
}

function normalizeVersion(raw, where) {
  if (typeof raw !== "string" || raw.length === 0) fail(where, "必须是非空版本字符串");
  if (raw.length > 24 || !VERSION_PATTERN.test(raw)) fail(where, "版本格式不合法");
  return raw;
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

/**
 * 校验公开摘要中与图表有关的结构、数值与样本一致性。
 * 非法输入抛出带字段路径的 Error；不修改传入对象，不写文件。
 */
export function validateSummary(summary) {
  if (!isRecord(summary)) fail("$", "必须是 JSON 对象");
  const schemaVersion = requireField(summary, "schemaVersion", "$");
  if (schemaVersion !== 1) fail("schemaVersion", "只支持版本 1");
  const cases = normalizeCases(requireField(summary, "cases", "$"));
  const responseCases = normalizeResponseCases(requireField(summary, "responseCases", "$"));
  const comparison = normalizeComparison(requireField(summary, "comparison", "$"));
  return { cases, responseCases, comparison };
}

/* -------------------------------------------------------------------------- */
/* 格式化与绘图基础                                                           */
/* -------------------------------------------------------------------------- */

function esc(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function coord(value) {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function intMs(value) {
  const rounded = Math.round(value);
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function sec(value) {
  return (value / 1000).toFixed(1);
}

function formatTick(value, step) {
  const decimals = step >= 1 ? 0 : Math.min(10, Math.ceil(-Math.log10(step) - 1e-9));
  const fixed = value.toFixed(decimals);
  return /^-0(?:\.0+)?$/.test(fixed) ? (0).toFixed(decimals) : fixed;
}

function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const exponent = Math.floor(Math.log10(raw));
  const fraction = raw / 10 ** exponent;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * 10 ** exponent;
}

function makeAxis(maxValue, options = {}) {
  const { targetTicks = 4, integerTicks = false } = options;
  const value = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 0;
  if (value === 0) {
    return { max: 1, step: 1, ticks: [0, 1] };
  }
  let step = niceStep(value / targetTicks);
  if (integerTicks && step < 1) step = 1;
  const decimals = step >= 1 ? 0 : Math.ceil(-Math.log10(step) + 1e-9);
  let max = Math.ceil(value / step - 1e-12) * step;
  if (max <= value) max += step;
  max = Number(max.toFixed(decimals + 2));
  const ticks = [];
  const count = Math.round(max / step);
  for (let index = 0; index <= count; index += 1) {
    ticks.push(Number((index * step).toFixed(decimals + 2)));
  }
  return { max, step, ticks };
}

function estWidth(text, size) {
  let width = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    if (char === " ") width += size * 0.28;
    else if (code > 0x2e7f) width += size;
    else width += size * 0.56;
  }
  return width;
}

function bytesLabel(value) {
  if (value >= 1_000_000_000) return `${Math.round(value / 1_000_000_000)} GB`;
  if (value >= 1_000_000) return `${Math.round(value / 1_000_000)} MB`;
  if (value >= 1_000) return `${Math.round(value / 1_000)} KB`;
  return `${Math.round(value)} B`;
}

function versionLabel(version) {
  return version.startsWith("v") ? version : `v${version}`;
}

function svgDoc(title, desc, theme, body, height) {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-labelledby="chart-title chart-desc">`,
    `<title id="chart-title">${esc(title)}</title>`,
    `<desc id="chart-desc">${esc(desc)}</desc>`,
    `<rect width="${WIDTH}" height="${height}" fill="${theme.bg}"/>`,
    body,
    "</svg>",
    "",
  ].join("\n");
}

function txt(x, y, text, options) {
  const { size = 36, fill, weight = 400, anchor = "start" } = options;
  return `<text x="${coord(x)}" y="${coord(y)}" font-family="${FONT_STACK}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(text)}</text>`;
}

function hLine(x1, x2, y, stroke, width) {
  return `<line x1="${coord(x1)}" y1="${coord(y)}" x2="${coord(x2)}" y2="${coord(y)}" stroke="${stroke}" stroke-width="${width}"/>`;
}

function vLine(x, y1, y2, stroke, width) {
  return `<line x1="${coord(x)}" y1="${coord(y1)}" x2="${coord(x)}" y2="${coord(y2)}" stroke="${stroke}" stroke-width="${width}"/>`;
}

function circle(cx, cy, r, fill) {
  return `<circle cx="${coord(cx)}" cy="${coord(cy)}" r="${r}" fill="${fill}"/>`;
}

function diamond(cx, cy, r, fill) {
  return `<polygon points="${coord(cx)},${coord(cy - r)} ${coord(cx + r)},${coord(cy)} ${coord(cx)},${coord(cy + r)} ${coord(cx - r)},${coord(cy)}" fill="${fill}"/>`;
}

function roundedRect(x, y, width, height, radius, extra) {
  return `<rect x="${coord(x)}" y="${coord(y)}" width="${coord(width)}" height="${coord(height)}" rx="${radius}" ${extra}/>`;
}

/* -------------------------------------------------------------------------- */
/* 图一：列表消失与空间释放                                                   */
/* -------------------------------------------------------------------------- */

function chartCleanupTiming(model, theme) {
  const cases = model.cases.filter((item) => item.visibleMs !== null || item.releaseMs !== null);
  if (cases.length === 0) throw new Error("没有可绘制的列表消失或空间释放数据");

  const height = 1130;
  const left = 120;
  const right = 812;
  const plotWidth = right - left;
  const xAt = (index) => left + (plotWidth * (index + 0.5)) / cases.length;

  const visibleMax = Math.max(0, ...cases.map((item) => (item.visibleMs ? item.visibleMs.p95 : 0)));
  const releaseMaxSeconds = Math.max(0, ...cases.map((item) => (item.releaseMs ? item.releaseMs.max / 1000 : 0)));
  const visibleAxis = makeAxis(visibleMax, { targetTicks: 4, integerTicks: true });
  const releaseAxis = makeAxis(releaseMaxSeconds, { targetTicks: 4 });

  const panel1 = { top: 230, bottom: 500 };
  const panel2 = { top: 666, bottom: 900 };
  const yVisible = (value) => panel1.bottom - (value / visibleAxis.max) * (panel1.bottom - panel1.top);
  const yRelease = (seconds) => panel2.bottom - (seconds / releaseAxis.max) * (panel2.bottom - panel2.top);

  const out = [];
  out.push(txt(48, 64, "列表消失与空间释放", { size: 48, fill: theme.text, weight: 700 }));

  out.push(circle(58, 106, 10, theme.series1));
  out.push(txt(80, 118, "P50", { size: 36, fill: theme.text }));
  out.push(diamond(196, 106, 12, theme.series2));
  out.push(txt(220, 118, "P95", { size: 36, fill: theme.text }));

  out.push(txt(48, 174, "列表消失（ms）", { size: 38, fill: theme.text, weight: 700 }));
  for (const tick of visibleAxis.ticks) {
    const y = yVisible(tick);
    out.push(hLine(left, right, y, theme.grid, 2));
    out.push(
      txt(left - 12, y + 12, formatTick(tick, visibleAxis.step), {
        size: 36,
        fill: theme.muted,
        anchor: "end",
      }),
    );
  }
  for (const [index, item] of cases.entries()) {
    if (item.visibleMs === null) continue;
    const x = xAt(index);
    const y50 = yVisible(item.visibleMs.p50);
    const y95 = yVisible(item.visibleMs.p95);
    out.push(
      txt(x, y95 - 18, `${intMs(item.visibleMs.p95)} ms`, {
        size: 36,
        fill: theme.series2,
        weight: 600,
        anchor: "middle",
      }),
    );
    out.push(diamond(x, y95, 12, theme.series2));
    out.push(circle(x, y50, 10, theme.series1));
    out.push(
      txt(x, y50 + 44, `${intMs(item.visibleMs.p50)} ms`, {
        size: 36,
        fill: theme.series1,
        weight: 600,
        anchor: "middle",
      }),
    );
  }

  out.push(txt(48, 612, "空间释放完成（s）", { size: 38, fill: theme.text, weight: 700 }));
  out.push(circle(510, 600, 10, theme.series1));
  out.push(txt(532, 612, "中位数", { size: 36, fill: theme.text }));
  out.push(hLine(660, 704, 600, theme.interval, 5));
  out.push(vLine(660, 590, 610, theme.interval, 5));
  out.push(vLine(704, 590, 610, theme.interval, 5));
  out.push(txt(718, 612, "范围", { size: 36, fill: theme.text }));

  for (const tick of releaseAxis.ticks) {
    const y = yRelease(tick);
    out.push(hLine(left, right, y, theme.grid, 2));
    out.push(
      txt(left - 12, y + 12, formatTick(tick, releaseAxis.step), {
        size: 36,
        fill: theme.muted,
        anchor: "end",
      }),
    );
  }
  for (const [index, item] of cases.entries()) {
    if (item.releaseMs === null) continue;
    const x = xAt(index);
    const yMin = yRelease(item.releaseMs.min / 1000);
    const yMax = yRelease(item.releaseMs.max / 1000);
    const yMedian = yRelease(item.releaseMs.median / 1000);
    out.push(vLine(x, yMax, yMin, theme.interval, 5));
    out.push(`<line x1="${coord(x - 10)}" y1="${coord(yMin)}" x2="${coord(x + 10)}" y2="${coord(yMin)}" stroke="${theme.interval}" stroke-width="5"/>`);
    out.push(`<line x1="${coord(x - 10)}" y1="${coord(yMax)}" x2="${coord(x + 10)}" y2="${coord(yMax)}" stroke="${theme.interval}" stroke-width="5"/>`);
    out.push(circle(x, yMedian, 10, theme.series1));
    out.push(
      txt(x, yMedian - 18, `${sec(item.releaseMs.median)} s`, {
        size: 36,
        fill: theme.series1,
        weight: 600,
        anchor: "middle",
      }),
    );
    const stagger = cases.length > 4 && index % 2 === 1 ? 32 : 0;
    out.push(
      txt(x, yMin + 44 + stagger, `${sec(item.releaseMs.min)}–${sec(item.releaseMs.max)} s`, {
        size: 36,
        fill: theme.muted,
        anchor: "middle",
      }),
    );
  }

  for (const [index, item] of cases.entries()) {
    const x = xAt(index);
    out.push(txt(x, 1005, String(item.sessions), { size: 36, fill: theme.text, anchor: "middle" }));
    const n = item.visibleMs !== null ? item.visibleMs.n : item.releaseMs.n;
    out.push(txt(x, 1044, `n=${n}`, { size: 32, fill: theme.muted, anchor: "middle" }));
  }

  const hasLowSample = cases.some((item) => item.visibleMs !== null && item.visibleMs.n === 3);
  const footer = `${hasLowSample ? "大档 n=3，P95 为低样本描述值；" : ""}展示取整，判定用原始精度`;
  out.push(txt(48, 1098, footer, { size: 28, fill: theme.muted }));

  return svgDoc(
    "列表消失与空间释放",
    "不同会话规模下，确认删除后条目从列表消失的 P50 与 P95 时间，以及后台清理完成后空间释放的中位数与最短–最长范围；展示取整，判定使用原始精度。",
    theme,
    out.join("\n"),
    height,
  );
}

/* -------------------------------------------------------------------------- */
/* 图二：清理期间的响应                                                       */
/* -------------------------------------------------------------------------- */

const RESPONSE_ROWS = [
  ["previewMs", "会话操作预览"],
  ["cleanupStatusMs", "清理进度查询"],
  ["stateMs", "回收站列表刷新"],
];

function responsePointValue(metric, valueKey, nKey) {
  if (metric === null) return null;
  const value = metric[valueKey];
  const n = metric[nKey];
  const rounds = metric.rounds;
  if (value === null || n === null || rounds === null) return null;
  if (rounds < MIN_RESPONSE_ROUNDS) return null;
  if (n < MIN_RESPONSE_SAMPLES_PER_ROUND * rounds) return null;
  return value;
}

function chartResponsiveness(model, theme) {
  const sections = model.responseCases
    .map((item) => {
      const rows = RESPONSE_ROWS.map(([key, label]) => {
        const metric = item[key];
        return {
          label,
          active: responsePointValue(metric, "activeP95", "activeN"),
          idle: responsePointValue(metric, "idleP95", "idleN"),
        };
      });
      return { sessions: item.sessions, background: item.background, rows };
    })
    .filter((section) => section.rows.some((row) => row.active !== null || row.idle !== null));
  if (sections.length === 0) throw new Error("没有达到样本门槛的响应时间数据");

  const values = [];
  for (const section of sections) {
    for (const row of section.rows) {
      if (row.active !== null) values.push(row.active);
      if (row.idle !== null) values.push(row.idle);
    }
  }
  const axis = makeAxis(Math.max(0, ...values), { targetTicks: 4 });
  const plotLeft = 320;
  const plotRight = 800;
  const plotWidth = plotRight - plotLeft;
  const labelLimit = WIDTH - 8;
  const xAt = (ms) => plotLeft + (ms / axis.max) * plotWidth;
  const topAxisY = 238;
  const sectionTop0 = 274;
  const sectionGap = 368;
  const rowPitch = 100;
  const bottomAxisY = sectionTop0 + (sections.length - 1) * sectionGap + 70 + 2 * rowPitch + 44 + 40;
  const height = bottomAxisY + 112;
  const allHigh = sections.every((section) => section.background === "high");

  const out = [];
  out.push(txt(48, 64, "清理期间的响应", { size: 48, fill: theme.text, weight: 700 }));
  out.push(circle(58, 113, 9, theme.series1));
  out.push(txt(80, 125, "清理期间 P95", { size: 36, fill: theme.text }));
  out.push(roundedRect(330, 102, 16, 22, 4, `fill="${theme.bg}" stroke="${theme.idle}" stroke-width="4"`));
  out.push(txt(358, 125, "空闲参考 P95", { size: 36, fill: theme.text }));
  out.push(
    txt(48, 178, `${allHigh ? "高背景场景 · " : ""}响应时间 P95（ms）`, {
      size: 30,
      fill: theme.muted,
    }),
  );

  for (const tick of axis.ticks) {
    const x = xAt(tick);
    out.push(vLine(x, topAxisY, bottomAxisY, theme.grid, 2));
    out.push(vLine(x, topAxisY - 10, topAxisY + 10, theme.interval, 2));
    out.push(vLine(x, bottomAxisY - 10, bottomAxisY + 10, theme.interval, 2));
    const anchor = tick === axis.max ? "end" : "middle";
    out.push(txt(x, topAxisY - 18, formatTick(tick, axis.step), { size: 36, fill: theme.muted, anchor }));
    out.push(txt(x, bottomAxisY + 44, formatTick(tick, axis.step), { size: 36, fill: theme.muted, anchor }));
  }
  out.push(hLine(plotLeft, plotRight, topAxisY, theme.interval, 2));
  out.push(hLine(plotLeft, plotRight, bottomAxisY, theme.interval, 2));

  for (const [sectionIndex, section] of sections.entries()) {
    const sectionTop = sectionTop0 + sectionIndex * sectionGap;
    out.push(txt(48, sectionTop, `${section.sessions} 个会话`, { size: 40, fill: theme.text, weight: 700 }));
    for (const [rowIndex, row] of section.rows.entries()) {
      const cy = sectionTop + 70 + rowIndex * rowPitch;
      out.push(txt(48, cy + 13, row.label, { size: 36, fill: theme.text }));

      if (row.idle !== null) {
        const ix = xAt(row.idle);
        out.push(roundedRect(ix - 9, cy - 13, 18, 26, 5, `fill="${theme.bg}" stroke="${theme.idle}" stroke-width="4"`));
        const label = `${intMs(row.idle)} ms`;
        const anchorEnd = ix + 16 + estWidth(label, 36) > labelLimit;
        out.push(
          txt(anchorEnd ? ix - 16 : ix + 16, cy + 44, label, {
            size: 36,
            fill: theme.idle,
            anchor: anchorEnd ? "end" : "start",
          }),
        );
      }

      if (row.active !== null) {
        const ax = xAt(row.active);
        out.push(circle(ax, cy, 10, theme.series1));
        const label = `${intMs(row.active)} ms`;
        const anchorEnd = ax + 16 + estWidth(label, 36) > labelLimit;
        out.push(
          txt(anchorEnd ? ax - 16 : ax + 16, cy - 16, label, {
            size: 36,
            fill: theme.series1,
            weight: 600,
            anchor: anchorEnd ? "end" : "start",
          }),
        );
      }
    }
  }

  out.push(
    txt(48, height - 22, "仅绘制达到样本门槛的实测点；缺测或样本不足的点不绘制", {
      size: 28,
      fill: theme.muted,
    }),
  );

  return svgDoc(
    "清理期间的响应",
    `${allHigh ? "高背景场景下，" : ""}清理期间与空闲时，会话操作预览、清理进度查询、回收站列表刷新三路请求的 P95 响应时间。仅绘制达到样本门槛的实测点。`,
    theme,
    out.join("\n"),
    height,
  );
}

/* -------------------------------------------------------------------------- */
/* 图三：逐条删除与批量删除                                                   */
/* -------------------------------------------------------------------------- */

function chartVersionComparison(model, theme) {
  const { oldVersion, newVersion } = model.comparison;
  const pairs = model.comparison.cases.filter(
    (item) =>
      item.oldTotalMs !== null &&
      item.newTotalMs !== null &&
      item.oldTotalMs.n >= MIN_COMPARISON_ROUNDS &&
      item.newTotalMs.n >= MIN_COMPARISON_ROUNDS,
  );
  if (pairs.length === 0) throw new Error("没有两版均达到样本门槛的历史对照数据");

  const oldLegend = `${versionLabel(oldVersion)} 逐条删除`;
  const newLegend = `${versionLabel(newVersion)} 批量删除`;
  const oldRow = `${versionLabel(oldVersion)} 逐条`;
  const newRow = `${versionLabel(newVersion)} 批量`;

  let maxSeconds = 0;
  for (const item of pairs) {
    for (const stat of [item.oldTotalMs, item.newTotalMs]) {
      maxSeconds = Math.max(maxSeconds, stat.max / 1000, stat.median / 1000);
    }
  }
  const axis = makeAxis(maxSeconds, { targetTicks: 4 });

  const plotLeft = 250;
  const plotRight = 812;
  const plotWidth = plotRight - plotLeft;
  const xAt = (seconds) => plotLeft + (seconds / axis.max) * plotWidth;

  let secondLegendX = 86 + estWidth(oldLegend, 36) + 44;
  let secondLegendY = 172;
  let legendShift = 0;
  if (secondLegendX + 38 + estWidth(newLegend, 36) > 812) {
    secondLegendX = 48;
    secondLegendY = 214;
    legendShift = 48;
  }

  const topAxisY = 244 + legendShift;
  const blockTop0 = 282 + legendShift;
  const blockPitch = 238;
  const gridBottom = blockTop0 + pairs.length * blockPitch - 4;
  const height = blockTop0 + pairs.length * blockPitch + 56;

  const out = [];
  out.push(txt(48, 64, "逐条删除与批量删除", { size: 48, fill: theme.text, weight: 700 }));
  out.push(
    txt(48, 116, "历史版本对照 · 条形为中位数，细线为最短–最长（s）", {
      size: 30,
      fill: theme.muted,
    }),
  );

  out.push(roundedRect(48, 154, 26, 18, 4, `fill="${theme.series2}"`));
  out.push(txt(86, 172, oldLegend, { size: 36, fill: theme.text }));
  out.push(roundedRect(secondLegendX, secondLegendY - 18, 26, 18, 4, `fill="${theme.series1}"`));
  out.push(txt(secondLegendX + 38, secondLegendY, newLegend, { size: 36, fill: theme.text }));

  for (const tick of axis.ticks) {
    const x = xAt(tick);
    out.push(vLine(x, topAxisY, gridBottom, theme.grid, 2));
    out.push(vLine(x, topAxisY - 10, topAxisY + 10, theme.interval, 2));
    out.push(
      txt(x, topAxisY - 18, formatTick(tick, axis.step), {
        size: 36,
        fill: theme.muted,
        anchor: tick === axis.max ? "end" : "middle",
      }),
    );
  }
  out.push(hLine(plotLeft, plotRight, topAxisY, theme.interval, 2));

  for (const [index, item] of pairs.entries()) {
    const blockTop = blockTop0 + index * blockPitch;
    const headerParts = [`${item.sessions} 个会话`];
    if (item.inputBytes !== null) headerParts.push(`约 ${bytesLabel(item.inputBytes)}`);
    headerParts.push(`n=${item.oldTotalMs.n}`);
    out.push(roundedRect(40, blockTop + 2, WIDTH - 80, 46, 0, `fill="${theme.bg}"`));
    out.push(txt(48, blockTop + 40, headerParts.join(" · "), { size: 38, fill: theme.text, weight: 700 }));

    const rows = [
      { stat: item.oldTotalMs, label: oldRow, color: theme.series2, cy: blockTop + 104 },
      { stat: item.newTotalMs, label: newRow, color: theme.series1, cy: blockTop + 186 },
    ];
    for (const row of rows) {
      const minSeconds = row.stat.min / 1000;
      const maxSecondsValue = row.stat.max / 1000;
      const medianSeconds = row.stat.median / 1000;
      const xMin = xAt(minSeconds);
      const xMaxValue = xAt(maxSecondsValue);
      const xMedian = xAt(medianSeconds);
      const rangeY = row.cy - 34;

      out.push(txt(48, row.cy + 12, row.label, { size: 36, fill: row.color, weight: 600 }));
      out.push(hLine(xMin, xMaxValue, rangeY, theme.interval, 4));
      out.push(vLine(xMin, rangeY - 9, rangeY + 9, theme.interval, 4));
      out.push(vLine(xMaxValue, rangeY - 9, rangeY + 9, theme.interval, 4));

      const barWidth = Math.max(0, xMedian - plotLeft);
      if (barWidth > 0.5) {
        out.push(roundedRect(plotLeft, row.cy - 17, barWidth, 34, 6, `fill="${row.color}"`));
      } else {
        out.push(circle(plotLeft, row.cy, 6, row.color));
      }

      const label = `${sec(row.stat.median)} s`;
      const labelWidth = estWidth(label, 36);
      let labelX = xMedian + 12;
      let labelAnchor = "start";
      let labelFill = row.color;
      if (labelX + labelWidth > WIDTH - 8) {
        if (barWidth >= labelWidth + 24) {
          labelX = xMedian - 12;
          labelAnchor = "end";
          labelFill = theme.bg;
        } else {
          labelX = WIDTH - 8 - labelWidth;
        }
      }
      out.push(
        txt(labelX, row.cy + 12, label, {
          size: 36,
          fill: labelFill,
          weight: 600,
          anchor: labelAnchor,
        }),
      );
    }
  }

  out.push(
    txt(48, height - 22, "仅绘制两版均达到样本门槛的实测档位；两版共用同一合成配方", {
      size: 28,
      fill: theme.muted,
    }),
  );

  const scales = pairs.map((item) => `${item.sessions} 个会话`).join("、");
  return svgDoc(
    "逐条删除与批量删除",
    `历史版本对照：${oldLegend}与 ${newLegend}在 ${scales} 规模下，从发起到全部清理完成的总耗时中位数与最短–最长范围。仅绘制两版均达到样本门槛的实测档位。`,
    theme,
    out.join("\n"),
    height,
  );
}

/* -------------------------------------------------------------------------- */
/* 渲染、写入与 CLI                                                           */
/* -------------------------------------------------------------------------- */

const CHART_BUILDERS = [
  ["cleanup-timing", chartCleanupTiming],
  ["responsiveness", chartResponsiveness],
  ["version-comparison", chartVersionComparison],
];

/**
 * 由已校验的摘要生成六个 SVG 字符串，键为固定文件名。
 * 纯函数：不访问文件系统，不包含时间、随机数或本机路径。
 */
export function renderCharts(summary) {
  const model = validateSummary(summary);
  const files = {};
  for (const [name, build] of CHART_BUILDERS) {
    for (const themeName of ["light", "dark"]) {
      files[`${name}.${themeName}.svg`] = build(model, THEMES[themeName]);
    }
  }
  const ordered = {};
  for (const file of CHART_FILES) ordered[file] = files[file];
  return ordered;
}

/**
 * 先校验并渲染全部图表，再写入输出目录。
 * 输入非法时不会创建目录或改动已有文件；文件通过临时文件与 rename 原子替换。
 */
export function writeCharts(summary, outDir = path.join(ROOT_DIR, DEFAULT_OUT_DIR_RELATIVE)) {
  const files = renderCharts(summary);
  const targetDir = path.resolve(outDir);
  fs.mkdirSync(targetDir, { recursive: true });

  const staged = [];
  try {
    for (const file of CHART_FILES) {
      const tempPath = path.join(targetDir, `.${file}.${process.pid}.tmp`);
      const item = { tempPath, finalPath: path.join(targetDir, file), file };
      staged.push(item);
      fs.writeFileSync(tempPath, files[file], "utf8");
    }
    for (const item of staged) {
      fs.renameSync(item.tempPath, item.finalPath);
    }
  } finally {
    for (const item of staged) {
      try {
        fs.rmSync(item.tempPath, { force: true });
      } catch {
        // 清理临时文件失败不应掩盖原始错误。
      }
    }
  }

  return CHART_FILES.map((file) => {
    const content = files[file];
    return { file, bytes: Buffer.byteLength(content, "utf8") };
  });
}

function readSummaryFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new Error(`无法读取输入摘要：${filePath}`);
  }
  if (!stat.isFile()) throw new Error(`输入摘要不是文件：${filePath}`);
  if (stat.size >= MAX_SUMMARY_BYTES) {
    throw new Error(`输入摘要必须小于 ${MAX_SUMMARY_BYTES} 字节，实际为 ${stat.size} 字节`);
  }
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`输入摘要不是合法 JSON：${error.message}`);
  }
}

function parseCliArgs(argv) {
  const options = { input: null, outDir: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--input" || arg === "--out-dir") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} 需要一个路径参数`);
      }
      if (arg === "--input") {
        if (options.input !== null) throw new Error("--input 只能指定一次");
        options.input = value;
      } else {
        if (options.outDir !== null) throw new Error("--out-dir 只能指定一次");
        options.outDir = value;
      }
      index += 1;
      continue;
    }
    if (arg.startsWith("--input=") || arg.startsWith("--out-dir=")) {
      const separator = arg.indexOf("=");
      const name = arg.slice(0, separator);
      const value = arg.slice(separator + 1);
      if (value.length === 0) throw new Error(`${name} 需要一个路径参数`);
      if (name === "--input") {
        if (options.input !== null) throw new Error("--input 只能指定一次");
        options.input = value;
      } else {
        if (options.outDir !== null) throw new Error("--out-dir 只能指定一次");
        options.outDir = value;
      }
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`未知选项：${arg}`);
    throw new Error(`不接受位置参数：${arg}`);
  }
  return options;
}

function helpText() {
  return [
    "用法：",
    "  node scripts/render-benchmark-charts.mjs [--input <file>] [--out-dir <dir>]",
    "",
    "选项：",
    `  --input <file>    公开摘要 JSON 路径（默认 ${DEFAULT_INPUT_RELATIVE}）`,
    `  --out-dir <dir>   六个 SVG 的输出目录（默认 ${DEFAULT_OUT_DIR_RELATIVE}）`,
    "  --help, -h        显示本帮助",
    "",
    "输出：",
    "  cleanup-timing.light.svg / cleanup-timing.dark.svg",
    "  responsiveness.light.svg / responsiveness.dark.svg",
    "  version-comparison.light.svg / version-comparison.dark.svg",
    "",
    "只使用 Node 内置模块；输入非法时不写入任何文件。",
    "",
  ].join("\n");
}

function runCli(argv) {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`错误：${error.message}\n\n${helpText()}`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(helpText());
    return;
  }

  try {
    const inputPath =
      options.input === null ? path.join(ROOT_DIR, DEFAULT_INPUT_RELATIVE) : path.resolve(options.input);
    const outDir =
      options.outDir === null ? path.join(ROOT_DIR, DEFAULT_OUT_DIR_RELATIVE) : path.resolve(options.outDir);
    const summary = readSummaryFile(inputPath);
    const written = writeCharts(summary, outDir);
    process.stdout.write(`已生成 ${written.length} 个图表：\n`);
    for (const item of written) {
      process.stdout.write(`${item.file}\t${item.bytes} 字节\n`);
    }
  } catch (error) {
    process.stderr.write(`错误：${error.message}\n`);
    process.exitCode = 1;
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  runCli(process.argv.slice(2));
}
