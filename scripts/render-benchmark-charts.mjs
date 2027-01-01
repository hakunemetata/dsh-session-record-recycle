#!/usr/bin/env node
// 由公开压测摘要生成六个确定性 SVG（三张图 × 浅色/深色）。
// 只使用 Node 内置模块；不引用外部字体、脚本或位图。
// 版式为 Console 仪器面板设计。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MIN_RESPONSE_ROUNDS, MIN_RESPONSE_SAMPLES } from "./lib/benchmark-report.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, "..");
const W = 860;
const SANS =
  "system-ui, -apple-system, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";
const MONO =
  "ui-monospace, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace";
export const MAX_SUMMARY_BYTES = 20000;
const DEFAULT_INPUT = path.join(ROOT_DIR, "assets", "benchmark", "summary.json");
const DEFAULT_OUT_DIR = path.join(ROOT_DIR, "assets", "benchmark");

const MIN_COMPARISON_ROUNDS = 3;
const LOW_SAMPLE_N = 3;

const RESPONSE_ROWS = [
  ["previewMs", "会话操作预览"],
  ["cleanupStatusMs", "清理进度查询"],
  ["stateMs", "回收站列表刷新"],
];

export const CHART_FILES = Object.freeze([
  "cleanup-timing.light.svg",
  "cleanup-timing.dark.svg",
  "responsiveness.light.svg",
  "responsiveness.dark.svg",
  "version-comparison.light.svg",
  "version-comparison.dark.svg",
]);

export const THEMES = Object.freeze({
  light: Object.freeze({
    paper: "#F5F6F4",
    panel: "#FFFFFF",
    panel2: "#ECEFEC",
    ink: "#1E242B",
    ink2: "#444E5A",
    muted: "#5E6A78",
    rule: "#D6DCE3",
    rule2: "#B7C1CC",
    axis: "#8B97A5",
    series1: "#2E6FB4",
    series2: "#A9661F",
    idle: "#65768A",
    interval: "#3C4A5A",
    connector: "#AEBAC7",
  }),
  dark: Object.freeze({
    paper: "#161B21",
    panel: "#1D242C",
    panel2: "#13181E",
    ink: "#F2F4F6",
    ink2: "#C8D0DA",
    muted: "#94A0AE",
    rule: "#333D49",
    rule2: "#4A5767",
    axis: "#5A6878",
    series1: "#7BB6F2",
    series2: "#F0B35C",
    idle: "#9BA8B8",
    interval: "#B5C1CE",
    connector: "#556477",
  }),
});

const CONSOLE = THEMES;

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

const VERSION_PATTERN = /^v?\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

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

/** 校验公开摘要中与图表有关的结构、数值与样本一致性。 */
export function validateSummary(summary) {
  if (!isRecord(summary)) fail("$", "必须是 JSON 对象");
  const schemaVersion = requireField(summary, "schemaVersion", "$");
  if (schemaVersion !== 1) fail("schemaVersion", "只支持版本 1");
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
function esc(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function text(x, y, str, options = {}) {
  const {
    size = 22,
    fill = "#000",
    weight = 400,
    anchor = "start",
    mono = false,
    ls = 0,
  } = options;
  let attrs = `x="${Math.round(x * 100) / 100}" y="${Math.round(y * 100) / 100}" font-family="${mono ? MONO : SANS}" font-size="${size}" fill="${fill}"`;
  if (weight !== 400) attrs += ` font-weight="${weight}"`;
  if (anchor !== "start") attrs += ` text-anchor="${anchor}"`;
  if (ls) attrs += ` letter-spacing="${ls}"`;
  return `<text ${attrs}>${esc(str)}</text>`;
}

function rect(x, y, w, h, attrs = {}) {
  const { fill = "none", stroke, sw, rx } = attrs;
  let s = `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"`;
  if (stroke) s += ` stroke="${stroke}" stroke-width="${sw ?? 1}"`;
  if (rx) s += ` rx="${rx}"`;
  return `${s}/>`;
}

function line(x1, y1, x2, y2, stroke, sw = 1, cap = "") {
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${sw}"${cap ? ` stroke-linecap="${cap}"` : ""}/>`;
}

function circle(cx, cy, r, attrs = {}) {
  const { fill = "none", stroke, sw } = attrs;
  let s = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"`;
  if (stroke) s += ` stroke="${stroke}" stroke-width="${sw ?? 1}"`;
  return `${s}/>`;
}

function diamond(cx, cy, r, attrs = {}) {
  const { fill = "none", stroke, sw } = attrs;
  let s = `<polygon points="${cx},${cy - r} ${cx + r},${cy} ${cx},${cy + r} ${cx - r},${cy}" fill="${fill}"`;
  if (stroke) s += ` stroke="${stroke}" stroke-width="${sw ?? 1}"`;
  return `${s}/>`;
}

function estWidth(str, size, mono = false) {
  let width = 0;
  for (const char of String(str)) {
    const code = char.codePointAt(0);
    if (mono) width += code > 0x2e7f ? size : size * 0.60;
    else if (char === " ") width += size * 0.28;
    else if (code > 0x2e7f) width += size;
    else width += size * 0.56;
  }
  return width;
}

function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const exp = Math.floor(Math.log10(raw));
  const fraction = raw / 10 ** exp;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * 10 ** exp;
}

function makeAxis(maxValue, targetTicks = 4) {
  const value = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 0;
  if (value === 0) return { max: 1, step: 1, ticks: [0, 1] };
  const step = niceStep(value / targetTicks);
  const decimals = step >= 1 ? 0 : Math.ceil(-Math.log10(step) + 1e-9);
  let max = Math.ceil(value / step - 1e-12) * step;
  if (max <= value) max += step;
  max = Number(max.toFixed(decimals + 2));
  const ticks = [];
  for (let i = 0; i <= Math.round(max / step); i += 1) {
    ticks.push(Number((i * step).toFixed(decimals + 2)));
  }
  return { max, step, ticks };
}

function tickLabel(value, step) {
  const decimals = step >= 1 ? 0 : Math.min(6, Math.ceil(-Math.log10(step) - 1e-9));
  return value.toFixed(decimals);
}

function bytesLabel(value) {
  if (!Number.isFinite(value)) return "";
  if (value >= 1_000_000_000) return `约 ${Math.round(value / 1_000_000_000)} GB`;
  if (value >= 1_000_000) return `约 ${Math.round(value / 1_000_000)} MB`;
  if (value >= 1_000) return `约 ${Math.round(value / 1_000)} KB`;
  return `${Math.round(value)} B`;
}

function versionLabel(v) {
  return String(v).startsWith("v") ? String(v) : `v${v}`;
}

function fmtMs(v) {
  if (!Number.isFinite(v)) return "";
  if (Number.isInteger(v)) return String(v);
  return (Math.round(v * 10) / 10).toString();
}

function fmtSec(ms) {
  return (ms / 1000).toFixed(1);
}

function fmtSecValue(seconds) {
  return Number(seconds).toFixed(1);
}

function valueLabel(x, y, str, glyph, color, options = {}) {
  const { size = 23, fill = "#000", anchor = "middle", weight = 500 } = options;
  const w = estWidth(str, size, true);
  const gw = glyph === "none" ? 0 : 12;
  const total = gw + w;
  let start = x;
  if (anchor === "middle") start = x - total / 2;
  else if (anchor === "end") start = x - total;
  let out = "";
  if (glyph === "dot") out += circle(start + 4, y - 6, 3.6, { fill: color });
  else if (glyph === "diamond") out += diamond(start + 4, y - 6, 4.2, { fill: color });
  else if (glyph === "ring") out += circle(start + 4, y - 6, 3.8, { fill: "none", stroke: color, sw: 1.8 });
  else if (glyph === "range") {
    out += line(start + 0.5, y - 6, start + 7.5, y - 6, color, 1.6);
    out += line(start + 0.5, y - 9, start + 0.5, y - 3, color, 1.6);
    out += line(start + 7.5, y - 9, start + 7.5, y - 3, color, 1.6);
  }
  out += text(start + gw, y, str, { size, fill, weight, mono: true });
  return out;
}

function svgDoc(title, desc, theme, body, height) {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" role="img" aria-labelledby="chart-title chart-desc" font-family="${SANS}">`,
    `<title id="chart-title">${esc(title)}</title>`,
    `<desc id="chart-desc">${esc(desc)}</desc>`,
    rect(0, 0, W, height, { fill: theme.paper }),
    ...body,
    "</svg>",
    "",
  ].join("\n");
}

/* ========================================================================== */
/* Direction B · Console (graphite / paper)                                   */
/* ========================================================================== */

function barPath(x0, y, len, h, r = 2) {
  const rr = Math.min(r, Math.max(0, len / 2));
  if (len <= 0.5) return "";
  if (rr <= 0) return `<path d="M${x0} ${y} H${x0 + len} V${y + h} H${x0} Z"/>`;
  const x1 = x0 + len;
  return `<path d="M${x0} ${y} H${x1 - rr} Q${x1} ${y} ${x1} ${y + rr} V${y + h - rr} Q${x1} ${y + h} ${x1 - rr} ${y + h} H${x0} Z"/>`;
}

function cPanel(theme, top, bottom) {
  return rect(36, top, 788, bottom - top, { fill: theme.panel, stroke: theme.rule, sw: 1, rx: 8 });
}

function cHeader(theme, title, deck, model) {
  return [
    text(36, 68, title, { size: 38, fill: theme.ink, weight: 600, ls: 0.5 }),
    text(36, 102, deck, { size: 21, fill: theme.ink2 }),
    text(804, 60, `版本 ${versionLabel(model.targetVersion ?? "")}`, { size: 16, fill: theme.muted, mono: true, anchor: "end" }),
    text(804, 84, `实测 ${model.measuredOn ?? ""}`, { size: 16, fill: theme.muted, mono: true, anchor: "end" }),
  ];
}

function cLegendItem(theme, x, y, kind, color, label) {
  let out = "";
  if (kind === "dot") out += circle(x + 5, y - 6, 4, { fill: color });
  else if (kind === "diamond") out += diamond(x + 5, y - 6, 4.4, { fill: color });
  else if (kind === "ring") out += circle(x + 5, y - 6, 4, { fill: "none", stroke: color, sw: 1.8 });
  else if (kind === "bar") out += rect(x, y - 15, 14, 9, { fill: color, rx: 2 });
  else if (kind === "range") {
    out += line(x, y - 6, x + 14, y - 6, color, 1.5);
    out += line(x, y - 9, x, y - 3, color, 1.5);
    out += line(x + 14, y - 9, x + 14, y - 3, color, 1.5);
  }
  out += text(x + 20, y, label, { size: 19, fill: theme.ink2 });
  return { svg: out, width: 20 + estWidth(label, 19) };
}

function cResponseEligible(metric, valueKey, nKey) {
  if (!metric) return null;
  const value = metric[valueKey];
  const n = metric[nKey];
  const rounds = metric.rounds;
  if (value === null || value === undefined || n === null || rounds === null) return null;
  // The report removes under-sampled pairs before producing these totals.
  if (rounds < MIN_RESPONSE_ROUNDS || n < MIN_RESPONSE_SAMPLES * rounds) return null;
  return value;
}

function consoleCleanup(model, theme) {
  const cases = model.cases;
  if (!cases.some((c) => c.visibleMs !== null || c.releaseMs !== null)) {
    throw new Error("没有可绘制的列表消失或空间释放数据");
  }
  const panelTop = 132;
  const bandH = 108;
  const bTop = 652;
  const bBottom = bTop + 204;
  const notesY = bBottom + 54;
  const panelBottom = notesY + 56;
  const H = panelBottom + 36;
  const out = [cPanel(theme, panelTop, panelBottom), ...cHeader(theme, "列表消失与空间释放", "确认后列表多久消失，后台清理完成后空间何时释放。", model)];

  // Header band
  out.push(rect(36, panelTop, 788, bandH, { fill: theme.panel2, rx: 8 }));
  out.push(rect(36, panelTop + bandH - 12, 788, 12, { fill: theme.panel2 }));
  out.push(line(36, panelTop + bandH, 824, panelTop + bandH, theme.rule, 1));

  const plotL = 120;
  const plotR = 802;
  const plotW = plotR - plotL;
  const centers = cases.map((_, i) => plotL + (plotW * (i + 0.5)) / cases.length);
  const colW = plotW / cases.length;
  for (let i = 0; i <= cases.length; i += 1) {
    const x = plotL + i * colW;
    out.push(line(x, panelTop, x, panelTop + bandH, theme.rule, 1));
    out.push(line(x, panelTop + bandH, x, bBottom, theme.rule, 1));
  }
  cases.forEach((c, i) => {
    const x = centers[i];
    out.push(text(x, panelTop + 40, String(c.sessions), { size: 31, fill: theme.ink, weight: 600, mono: true, anchor: "middle" }));
    out.push(text(x, panelTop + 62, "个会话", { size: 17, fill: theme.muted, anchor: "middle" }));
    out.push(text(x, panelTop + 86, bytesLabel(c.inputBytes), { size: 19, fill: theme.ink2, anchor: "middle" }));
    out.push(text(x, panelTop + 104, `n=${c.visibleMs?.n ?? c.releaseMs?.n ?? ""}`, { size: 16, fill: theme.muted, mono: true, anchor: "middle" }));
  });

  const axA = makeAxis(Math.max(...cases.map((c) => (c.visibleMs ? c.visibleMs.p95 : 0))), 4);
  const axB = makeAxis(Math.max(...cases.map((c) => (c.releaseMs ? c.releaseMs.max / 1000 : 0))), 4);
  const lowNs = [...new Set(cases.filter((c) => c.visibleMs && c.visibleMs.n === 3).map((c) => c.visibleMs.n))];

  // Panel A
  out.push(text(56, 282, "列表消失", { size: 26, fill: theme.ink, weight: 600 }));
  out.push(text(56 + estWidth("列表消失", 26) + 8, 282, "ms", { size: 18, fill: theme.muted, mono: true }));
  let item = cLegendItem(theme, 640, 282, "dot", theme.series1, "P50");
  out.push(item.svg);
  item = cLegendItem(theme, 640 + 92, 282, "diamond", theme.series2, "P95");
  out.push(item.svg);

  const aTop = 326;
  const aBottom = 540;
  const yA = (v) => aBottom - (v / axA.max) * (aBottom - aTop);
  for (const tick of axA.ticks) {
    if (tick > 0) out.push(line(plotL, yA(tick), plotR, yA(tick), theme.rule, 1));
    out.push(text(108, yA(tick) + 6, tickLabel(tick, axA.step), { size: 19, fill: theme.muted, mono: true, anchor: "end" }));
  }
  out.push(line(plotL, aBottom, plotR, aBottom, theme.axis, 1.2));
  cases.forEach((c, i) => {
    if (!c.visibleMs) return;
    const x = centers[i];
    const y50 = yA(c.visibleMs.p50);
    const y95 = yA(c.visibleMs.p95);
    if (Math.abs(y50 - y95) > 3) out.push(line(x, y95, x, y50, theme.connector, 1.5));
    out.push(diamond(x, y95, 8, { fill: theme.series2 }));
    out.push(circle(x, y50, 5.8, { fill: theme.series1 }));
    const dagger = c.visibleMs.n === LOW_SAMPLE_N ? "†" : "";
    out.push(valueLabel(x, y95 - 19, `${Math.round(c.visibleMs.p95)} ms${dagger}`, "diamond", theme.series2, {
      size: 22, fill: theme.series2, anchor: "middle", weight: 500,
    }));
    out.push(valueLabel(x, y50 + 30, `${Math.round(c.visibleMs.p50)} ms`, "dot", theme.series1, {
      size: 22, fill: theme.series1, anchor: "middle", weight: 500,
    }));
  });

  out.push(line(56, 574, 804, 574, theme.rule, 1));
  out.push(text(56, 610, "空间释放完成", { size: 26, fill: theme.ink, weight: 600 }));
  out.push(text(56 + estWidth("空间释放完成", 26) + 8, 610, "s", { size: 18, fill: theme.muted, mono: true }));
  item = cLegendItem(theme, 640, 610, "dot", theme.series1, "中位数");
  out.push(item.svg);
  item = cLegendItem(theme, 640 + 108, 610, "range", theme.interval, "范围");
  out.push(item.svg);

  const yB = (v) => bBottom - (v / axB.max) * (bBottom - bTop);
  for (const tick of axB.ticks) {
    if (tick > 0) out.push(line(plotL, yB(tick), plotR, yB(tick), theme.rule, 1));
    out.push(text(108, yB(tick) + 6, tickLabel(tick, axB.step), { size: 19, fill: theme.muted, mono: true, anchor: "end" }));
  }
  out.push(line(plotL, bBottom, plotR, bBottom, theme.axis, 1.2));
  cases.forEach((c, i) => {
    if (!c.releaseMs) return;
    const x = centers[i];
    const yMin = yB(c.releaseMs.min / 1000);
    const yMax = yB(c.releaseMs.max / 1000);
    const yMed = yB(c.releaseMs.median / 1000);
    out.push(line(x, yMax, x, yMin, theme.interval, 1.6));
    out.push(line(x - 6, yMin, x + 6, yMin, theme.interval, 1.6));
    out.push(line(x - 6, yMax, x + 6, yMax, theme.interval, 1.6));
    out.push(circle(x, yMed, 5.8, { fill: theme.series1 }));
    out.push(valueLabel(x, yMed - 17, `${fmtSec(c.releaseMs.median)} s`, "dot", theme.series1, {
      size: 22, fill: theme.series1, anchor: "middle", weight: 500,
    }));
    out.push(text(x, yMin + 30, `${fmtSec(c.releaseMs.min)}–${fmtSec(c.releaseMs.max)} s`, {
      size: 19, fill: theme.interval, mono: true, anchor: "middle",
    }));
  });

  const notes = [
    ...(lowNs.length > 0 ? [`† 大档 n=${lowNs.join("/")}，P95 为低样本描述值。`] : []),
    "列表消失毫秒值展示取整，判定按原始记录（0.01 ms）。",
  ];
  notes.forEach((lineText, i) => out.push(text(56, notesY + i * 23, lineText, { size: 17, fill: theme.muted })));

  return {
    svg: svgDoc(
      "列表消失与空间释放",
      "确认后条目从列表消失的 P50 与 P95，以及后台清理完成后空间释放的中位数与最短–最长范围。大档 n=3 时 P95 为低样本描述值。列表消失毫秒值展示取整，判定按原始记录（0.01 ms）。",
      theme, out, H,
    ),
    height: H,
  };
}

function consoleResponsiveness(model, theme) {
  const sections = model.responseCases.map((item) => ({
    sessions: item.sessions,
    background: item.background,
    rows: RESPONSE_ROWS.map(([key, label]) => {
      const metric = item[key];
      return {
        label,
        active: cResponseEligible(metric, "activeP95", "activeN"),
        idle: cResponseEligible(metric, "idleP95", "idleN"),
        rounds: metric ? metric.rounds : null,
      };
    }),
  })).filter((s) => s.rows.some((r) => r.active !== null || r.idle !== null));
  if (sections.length === 0) throw new Error("没有达到样本门槛的响应时间数据");
  const values = [];
  for (const s of sections) for (const r of s.rows) {
    if (r.active !== null) values.push(r.active);
    if (r.idle !== null) values.push(r.idle);
  }
  const ax = makeAxis(Math.max(0, ...values), 4);
  const panelTop = 162;
  const sectionsTop = panelTop + 64;
  const secPitch = 224;
  const lastTop = sectionsTop + (sections.length - 1) * secPitch;
  const bottomRuler = lastTop + 198;
  const notesY = bottomRuler + 58;
  const panelBottom = notesY + 58;
  const H = panelBottom + 36;
  const plotL = 282;
  const plotR = 804;
  const plotW = plotR - plotL;
  const xAt = (ms) => plotL + (ms / ax.max) * plotW;
  const connectorInset = 9;
  const out = [cPanel(theme, panelTop, panelBottom), ...cHeader(theme, "清理期间的响应", "高背景场景下，三路请求在清理期与空闲期的 P95（ms）。", model)];

  let item = cLegendItem(theme, 56, 146, "dot", theme.series1, "清理期间");
  out.push(item.svg);
  item = cLegendItem(theme, 56 + item.width + 34, 146, "ring", theme.idle, "空闲参考");
  out.push(item.svg);
  const rulerY = panelTop + 38;
  for (const tick of ax.ticks) {
    const x = xAt(tick);
    out.push(line(x, rulerY, x, bottomRuler, theme.rule, 1));
    out.push(text(x, panelTop + 26, tickLabel(tick, ax.step), { size: 18, fill: theme.muted, mono: true, anchor: "middle" }));
    out.push(text(x, bottomRuler + 24, tickLabel(tick, ax.step), { size: 18, fill: theme.muted, mono: true, anchor: "middle" }));
  }
  out.push(line(plotL, rulerY, plotR, rulerY, theme.rule2, 1.2));
  out.push(line(plotL, bottomRuler, plotR, bottomRuler, theme.rule2, 1.2));

  sections.forEach((s, si) => {
    const top = sectionsTop + si * secPitch;
    if (si > 0) out.push(line(56, top, 804, top, theme.rule, 1));
    out.push(text(56, top + 28, `${s.sessions} 个会话`, { size: 24, fill: theme.ink, weight: 600 }));
    const shown = s.rows.filter((r) => r.active !== null || r.idle !== null);
    const roundsSet = [...new Set(shown.map((r) => r.rounds).filter((v) => v !== null))];
    const meta = [];
    if (s.background === "high") meta.push("高背景");
    if (roundsSet.length === 1) meta.push(`${roundsSet[0]} 轮`);
    if (meta.length > 0) out.push(text(804, top + 28, meta.join(" / "), { size: 17, fill: theme.muted, anchor: "end" }));
    s.rows.forEach((row, ri) => {
      const cy = top + 68 + ri * 50;
      out.push(text(56, cy + 7, row.label, { size: 21, fill: theme.ink }));
      const xi = row.idle !== null ? xAt(row.idle) : null;
      const xa = row.active !== null ? xAt(row.active) : null;
      if (xi !== null && xa !== null) {
        const start = Math.min(xi, xa) + connectorInset;
        const end = Math.max(xi, xa) - connectorInset;
        if (start < end) out.push(line(start, cy, end, cy, theme.connector, 1.5));
      }
      if (xi !== null) out.push(circle(xi, cy, 6.8, { fill: "none", stroke: theme.idle, sw: 2 }));
      if (xa !== null) out.push(circle(xa, cy, 6, { fill: theme.series1 }));
      if (xi !== null) {
        out.push(valueLabel(xi - 12, cy + 6, `${fmtMs(row.idle)} ms`, "none", theme.idle, {
          size: 19, fill: theme.idle, anchor: "end", weight: 400,
        }));
      }
      if (xa !== null) {
        const label = `${fmtMs(row.active)} ms`;
        const w = estWidth(label, 20, true);
        const anchorEnd = xa + 12 + w > plotR - 2;
        out.push(valueLabel(anchorEnd ? xa - 12 : xa + 12, cy - 12, label, "none", theme.series1, {
          size: 20, fill: theme.series1, anchor: anchorEnd ? "end" : "start", weight: 600,
        }));
      }
    });
  });

  out.push(text(56, notesY, `仅绘制达到样本门槛的实测点（≥${MIN_RESPONSE_ROUNDS} 轮，每轮 ≥${MIN_RESPONSE_SAMPLES} 个样本）；`, { size: 17, fill: theme.muted }));
  out.push(text(56, notesY + 22, "缺测或样本不足的点不绘制。", { size: 17, fill: theme.muted }));

  return {
    svg: svgDoc(
      "清理期间的响应",
      "高背景场景下，清理期间与空闲参考在会话操作预览、清理进度查询、回收站列表刷新三路请求上的 P95 响应时间。仅绘制达到样本门槛的实测点。",
      theme, out, H,
    ),
    height: H,
  };
}

function consoleVersionComparison(model, theme) {
  const pairs = model.comparison.cases.filter(
    (c) => c.oldTotalMs && c.newTotalMs &&
      c.oldTotalMs.n >= MIN_COMPARISON_ROUNDS && c.newTotalMs.n >= MIN_COMPARISON_ROUNDS,
  );
  if (pairs.length === 0) throw new Error("没有两版均达到样本门槛的历史对照数据");
  const maxSec = Math.max(...pairs.flatMap((c) => [c.oldTotalMs.max / 1000, c.newTotalMs.max / 1000]));
  const ax = makeAxis(maxSec * 1.2, 6);
  const panelTop = 162;
  const rulerY = panelTop + 40;
  const blocksTop = 234;
  const blockPitch = 180;
  const lastBottom = blocksTop + (pairs.length - 1) * blockPitch + 150;
  const notesY = lastBottom + 42;
  const panelBottom = notesY + 56;
  const H = panelBottom + 36;
  const plotL = 276;
  const plotR = 804;
  const plotW = plotR - plotL;
  const xAt = (sec) => plotL + (sec / ax.max) * plotW;
  const out = [cPanel(theme, panelTop, panelBottom), ...cHeader(theme, "逐条删除与批量删除", "历史版本对照：从发起到全部清理完成的总耗时（s）。", model)];

  let item = cLegendItem(theme, 56, 146, "bar", theme.series2, `${versionLabel(model.comparison.oldVersion)} 逐条删除`);
  out.push(item.svg);
  item = cLegendItem(theme, 56 + item.width + 40, 146, "bar", theme.series1, `${versionLabel(model.comparison.newVersion)} 批量删除`);
  out.push(item.svg);

  for (const tick of ax.ticks) {
    const x = xAt(tick);
    out.push(line(x, rulerY, x, lastBottom, theme.rule, 1));
    out.push(text(x, panelTop + 26, tickLabel(tick, ax.step), { size: 18, fill: theme.muted, mono: true, anchor: "middle" }));
  }
  out.push(line(plotL, rulerY, plotR, rulerY, theme.rule2, 1.2));

  pairs.forEach((c, i) => {
    const top = blocksTop + i * blockPitch;
    if (i > 0) out.push(line(56, top, 804, top, theme.rule, 1));
    out.push(text(56, top + 28, `${c.sessions} 个会话`, { size: 24, fill: theme.ink, weight: 600 }));
    const meta = [];
    if (Number.isFinite(c.inputBytes)) meta.push(bytesLabel(c.inputBytes));
    meta.push(`n=${c.oldTotalMs.n}`);
    out.push(text(804, top + 28, meta.join(" / "), { size: 17, fill: theme.muted, mono: true, anchor: "end" }));

    const rows = [
      { stat: c.oldTotalMs, color: theme.series2, label: `${versionLabel(model.comparison.oldVersion)} 逐条删除`, cy: top + 72 },
      { stat: c.newTotalMs, color: theme.series1, label: `${versionLabel(model.comparison.newVersion)} 批量删除`, cy: top + 126 },
    ];
    for (const row of rows) {
      const cy = row.cy;
      const min = row.stat.min / 1000;
      const med = row.stat.median / 1000;
      const max = row.stat.max / 1000;
      out.push(text(56, cy - 2, row.label, { size: 20, fill: theme.ink }));
      out.push(text(56, cy + 20, `${fmtSecValue(min)}–${fmtSecValue(max)} s`, { size: 17, fill: theme.interval, mono: true }));

      out.push(line(xAt(min), cy - 15, xAt(max), cy - 15, theme.interval, 1.5));
      out.push(line(xAt(min), cy - 19, xAt(min), cy - 11, theme.interval, 1.5));
      out.push(line(xAt(max), cy - 19, xAt(max), cy - 11, theme.interval, 1.5));

      const xEnd = xAt(med);
      const len = Math.max(0, xEnd - plotL);
      if (len > 0.5) {
        out.push(`<path d="${barPath(plotL, cy - 9, len, 18, 2).match(/d="([^"]+)"/)?.[1] ?? ""}" fill="${row.color}"/>`);
      }

      const label = `${fmtSecValue(med)} s`;
      const lw = estWidth(label, 22, true);
      if (xEnd + 10 + lw <= 804) {
        out.push(text(xEnd + 10, cy + 7, label, { size: 22, fill: row.color, weight: 600, mono: true }));
      } else {
        out.push(text(xEnd, cy + 28, label, { size: 22, fill: row.color, weight: 600, mono: true, anchor: "end" }));
      }
    }
  });

  out.push(text(56, notesY, "仅绘制两版均达到样本门槛的实测档位；", { size: 17, fill: theme.muted }));
  out.push(text(56, notesY + 22, "两版共用同一合成配方。", { size: 17, fill: theme.muted }));

  return {
    svg: svgDoc(
      "逐条删除与批量删除",
      "历史版本对照：v2.1.2 逐条删除与 v3.0.2 批量删除在 200、1000、2000 个会话规模下，从发起到全部清理完成的总耗时中位数与最短–最长范围。仅绘制两版均达到样本门槛的实测档位。",
      theme, out, H,
    ),
    height: H,
  };
}

function buildConsole(model) {
  const files = {};
  for (const [themeName, theme] of Object.entries(CONSOLE)) {
    files[`cleanup-timing.${themeName}.svg`] = consoleCleanup(model, theme).svg;
    files[`responsiveness.${themeName}.svg`] = consoleResponsiveness(model, theme).svg;
    files[`version-comparison.${themeName}.svg`] = consoleVersionComparison(model, theme).svg;
  }
  return files;
}

/* -------------------------------------------------------------------------- */
/* 渲染、写入与 CLI                                                           */
/* -------------------------------------------------------------------------- */

export function renderCharts(summary) {
  const model = validateSummary(summary);
  const files = buildConsole(model);
  const ordered = {};
  for (const file of CHART_FILES) ordered[file] = files[file];
  return ordered;
}

export function writeCharts(summary, outDir = DEFAULT_OUT_DIR) {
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
  return CHART_FILES.map((file) => ({ file, bytes: Buffer.byteLength(files[file], "utf8") }));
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
  const raw = fs.readFileSync(filePath, "utf8").replace(/^﻿/, "");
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
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} 需要一个路径参数`);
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
    "  --input <file>    公开摘要 JSON 路径（默认 assets/benchmark/summary.json）",
    "  --out-dir <dir>   六张 SVG 的输出目录（默认 assets/benchmark）",
    "  --help, -h        显示本帮助",
    "",
    "输出：cleanup-timing.light.svg / cleanup-timing.dark.svg /",
    "      responsiveness.light.svg / responsiveness.dark.svg /",
    "      version-comparison.light.svg / version-comparison.dark.svg。",
    "只使用 Node 内置模块；确定性输出。",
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
    const inputPath = options.input === null ? DEFAULT_INPUT : path.resolve(options.input);
    const outDir = options.outDir === null ? DEFAULT_OUT_DIR : path.resolve(options.outDir);
    const summary = readSummaryFile(inputPath);
    const written = writeCharts(summary, outDir);
    process.stdout.write(`已生成 ${written.length} 个图表：\n`);
    for (const item of written) process.stdout.write(`${item.file}\t${item.bytes} 字节\n`);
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
