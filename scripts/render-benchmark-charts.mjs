#!/usr/bin/env node
// 由公开压测摘要生成六个确定性 SVG（三张图 × 浅色/深色）。
// 只使用 Node 内置模块；不引用外部字体、脚本或位图。
// 版式为 Console 仪器面板设计。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MIN_RESPONSE_ROUNDS, MIN_RESPONSE_SAMPLES } from "./lib/benchmark-report.mjs";

import {
  benchmarkArchivePath, benchmarkDelta, DEFAULT_SMALL_SAMPLES, MAX_SUMMARY_BYTES, RESPONSE_ROWS, validateSummary,
} from "./lib/benchmark-summary.mjs";

export { MAX_SUMMARY_BYTES, validateSummary };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, "..");
const W = 860;
const SANS =
  "system-ui, -apple-system, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif";
const MONO =
  "ui-monospace, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace";
function packageBenchmarkDir() {
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
  return path.join(ROOT_DIR, benchmarkArchivePath(version));
}

const MIN_COMPARISON_ROUNDS = 3;
const LOW_SAMPLE_N = 3;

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

const PAIRED_THEMES = {
  light: { baseline: "#925719", current: "#255F9E" },
  dark: { baseline: "#F0B35C", current: "#7BB6F2" },
};
const PLOT_LEFT = 298;
const PLOT_RIGHT = 445;
const COMPARE_SIZES = [200, 1000];
const DISAPPEAR_LABEL = "从列表消失";
const FILES_DELETED_LABEL = "后台删完文件";
const RESPONSE_LABELS = {
  previewMs: "打开移入回收站确认框",
  cleanupStatusMs: "查看后台清理进度",
  stateMs: "刷新回收站列表",
};
const RESPONSE_PHASES = [["idle", "没在清理时"], ["active", "正在清理时"]];
const LAST_TIME_ZERO = "上个压测版本为 0";
const DELTA_NOTE = "百分比按四舍五入前的用时计算。上个压测版本用时为 0 时无法算百分比。";
const REASON_LABELS = {
  recipeId: "配方", seed: "seed", repeat: "正式轮数", smallSamples: "小档样本数",
  "environment.system": "操作系统", "environment.arch": "架构", "environment.kernelRelease": "内核",
  "environment.product": "系统版本", "environment.cpu": "CPU", "environment.disk": "磁盘",
  "environment.node": "Node", "environment.zstd": "zstd",
  inputBytes: "目标数据量", background: "背景负载",
};
const countLabel = (value) => value == null ? "—" : value.toLocaleString("en-US");

function pairText(x, y, label, fill, { size = 16, anchor = "start", weight, mono = false } = {}) {
  return `<text x="${x}" y="${y}" fill="${fill}"` + (size === 16 ? "" : ` font-size="${size}"`) +
    (weight ? ` font-weight="${weight}"` : "") + (mono ? ' font-family="monospace"' : "") +
    (anchor === "start" ? "" : ` text-anchor="${anchor}"`) + `>${esc(label)}</text>`;
}

function pairMarker(x, y, side, theme) {
  return side === "baseline"
    ? rect(x - 3.5, y - 3.5, 7, 7, { fill: theme.panel, stroke: theme.baseline, sw: 1.7 })
    : circle(x, y, 4, { fill: theme.current });
}

function measurementLabel(entry) {
  const { target, measuredOn } = entry;
  return `${versionLabel(target.version)}${target.dirty ? "（工作树）" : ""} @ ${target.sha.slice(0, 7)} · ${measuredOn}`;
}

function pairHeader(model, theme, title, subtitle) {
  const { baseline, current } = model;
  const body = [
    pairText(36, 65, title, theme.ink, { size: 38, weight: 600 }),
    pairText(36, 99, subtitle, theme.ink2, { size: 20 }),
    pairText(54, 130, baseline ? `上个压测版本 ${measurementLabel(baseline)}` : "暂无上个压测版本数据", theme.ink2),
    pairMarker(41, 153, "current", theme),
    pairText(54, 159, `当前版本 ${measurementLabel(current)}`, theme.ink2),
  ];
  if (baseline) body.push(pairMarker(41, 124, "baseline", theme));
  return body;
}

function reasonText(reasons) {
  return `${reasons.map((reason) => REASON_LABELS[reason]).join("、")}不同，无法比较`;
}

function finishPairChart(title, description, theme, body, y, notes, model) {
  const reasons = model.baseline?.reasons ?? [];
  if (notes.length && (reasons.length || Object.keys(model.baseline?.caseIssues ?? {}).length)) {
    notes = [...notes, "无法比较时，上个压测版本用时仅供参考。"];
  }
  if (reasons.length) notes = [reasonText(reasons), ...notes];
  for (const note of notes) {
    // Keep the environment/recipe reason legible when several fields differ.
    const parts = note.split("、");
    let label = "";
    for (const part of parts) {
      const next = label ? `${label}、${part}` : part;
      if (estWidth(next, 16) > 768 && label) {
        body.push(pairText(37, y, `${label}、`, theme.muted));
        y += 24;
        label = part;
      } else label = next;
    }
    body.push(pairText(37, y, label, theme.muted));
    y += 24;
  }
  return svgDoc(title, description, theme, ['<g font-size="16">', ...body, "</g>"], y + 10);
}

function pairCases(model, key) {
  const baseline = new Map((model.baseline?.[key] ?? []).map((entry) => [entry.id, entry]));
  const current = new Map(model.current[key].map((entry) => [entry.id, entry]));
  return [...new Set([...current.keys(), ...baseline.keys()])].map((id) => {
    const old = baseline.get(id);
    const now = current.get(id);
    const issues = model.baseline?.caseIssues[id] ?? [];
    return { old, now, sessions: (now ?? old).sessions, background: (now ?? old).background, issues,
      incompatible: model.baseline?.status === "incompatible" || issues.length > 0 };
  }).sort((a, b) => a.sessions - b.sessions);
}

function clearPoint(entry, key, field) {
  const stats = entry?.[key];
  if (!stats) return { status: "缺测", n: null };
  const { n } = stats;
  const minimum = entry.sessions === 20 ? DEFAULT_SMALL_SAMPLES : LOW_SAMPLE_N;
  if (n < minimum) return { status: "样本不足", n };
  return { value: stats[field], n, low: field === "p95" && n === LOW_SAMPLE_N,
    range: key === "releaseMs" ? [stats.min, stats.max] : null };
}

function responsePoint(metric, phase) {
  const n = metric?.[`${phase}N`] ?? null;
  if (metric?.[`${phase}P95`] == null || metric.idleN === null || metric.activeN === null || metric.rounds === null) {
    return { status: "缺测", n };
  }
  if (metric.rounds < MIN_RESPONSE_ROUNDS ||
    Math.min(metric.idleN, metric.activeN) < MIN_RESPONSE_SAMPLES * metric.rounds) {
    return { status: "样本不足", n };
  }
  return { value: metric[`${phase}P95`], n };
}

function pairResult(old, now, tier, format) {
  return { old, now, format, incompatible: tier.incompatible,
    delta: tier.incompatible ? null : benchmarkDelta(old.value, now.value) };
}

function samplePair(old, now, paired) {
  return `${countLabel(old)}${paired && old != null && now != null ? " → " : " / "}${countLabel(now)}`;
}

function axisValues(pair) {
  // Keep an incompatible baseline off the current measurement's scale.
  const values = (point) => point.range ?? [point.value ?? 0];
  return [...values(pair.now), ...(pair.incompatible ? [] : values(pair.old))];
}

function pairAxis(axis, y, bottom, theme, unit) {
  const grid = [];
  const labels = [];
  for (const tick of axis.ticks) {
    const x = pairX(tick, axis);
    grid.push(`M${x} ${y + 6}V${bottom}`);
    labels.push(pairText(x, y, tickLabel(tick, axis.step), theme.muted, { anchor: "middle", mono: true }));
  }
  return [
    `<path d="${grid.join("")}" fill="none" stroke="${theme.rule}"/>`,
    ...labels,
    pairText(PLOT_RIGHT + 22, y, unit, theme.muted, { mono: true }),
  ];
}

function pairX(value, axis) {
  return Math.round((PLOT_LEFT + (value / axis.max) * (PLOT_RIGHT - PLOT_LEFT)) * 10) / 10;
}

function whisker(low, high, y, color) {
  return `<path d="M${low} ${y - 3}v6m0 -3H${high}m0 -3v6" fill="none" stroke="${color}" stroke-width="1.5"/>`;
}

function pairPlot(pair, y, axis, theme, divisor) {
  const marks = [];
  const oldX = pair.old.value === undefined || pair.incompatible ? null : pairX(pair.old.value / divisor, axis);
  const nowX = pair.now.value === undefined ? null : pairX(pair.now.value / divisor, axis);
  if (pair.delta) marks.push(line(oldX, y - 5, nowX, y + 5, theme.connector));
  for (const [point, x, track, side] of [
    [pair.old, oldX, y - 5, "baseline"], [pair.now, nowX, y + 5, "current"],
  ]) {
    if (x === null) continue;
    if (point.range) marks.push(whisker(...point.range.map((value) => pairX(value / divisor, axis)), track, theme[side]));
    marks.push(pairMarker(x, track, side, theme));
  }
  return marks;
}

function pairStatus(pair) {
  if (pair.incompatible) return "无法比较";
  if (pair.old.value === 0 && pair.now.value !== undefined) return LAST_TIME_ZERO;
  return "";
}

function pairedReadings(pair, y, theme, columns = [556, 573, 685, 804]) {
  const [oldX, arrowX, nowX, deltaX] = columns;
  const status = pairStatus(pair);
  const currentX = deltaX && status === LAST_TIME_ZERO
    ? Math.min(nowX, Math.floor(deltaX - estWidth(status, 16) - 10))
    : nowX;
  const options = { size: 20, anchor: "end", mono: true };
  const body = [];
  for (const [point, x, side] of [[pair.old, oldX, "baseline"], [pair.now, currentX, "current"]]) {
    if (point.value === undefined) body.push(pairText(x, y, point.status, theme.muted, { anchor: "end" }));
    else body.push(pairText(x, y, `${pair.format(point.value)}${point.low ? "†" : ""}`, theme[side], options));
  }
  if (pair.delta) body.push(pairText(arrowX, y, "→", theme.muted, { anchor: "middle" }));
  if (deltaX && (pair.delta || status)) {
    const label = pair.delta?.label ?? status;
    body.push(pairText(deltaX, y, label, theme.ink2, {
      size: pair.delta && label.length < 10 && !label.includes("<") ? 20 : 16, anchor: "end",
    }));
  }
  return body;
}

function tierHeading(theme, y, tier, detail) {
  return [
    rect(37, y + 1, 786, 38, { fill: theme.panel2, rx: 7 }),
    pairText(54, y + 27, `${tier.sessions} 个会话`, theme.ink, { size: 23, weight: 600 }),
    pairText(241, y + 26, bytesLabel((tier.now ?? tier.old).inputBytes), theme.ink2),
    pairText(804, y + 26, tier.issues.length ? reasonText(tier.issues) : detail, theme.muted, { anchor: "end" }),
  ];
}

const listMs = (value) => `${Math.round(value)} ms`;
const responseMs = (value) => `${Math.round(Math.round(value * 100) / 10) / 10} ms`;
const secondsValue = (value) => (Math.round(value / 100) / 10).toFixed(1);
const releaseSeconds = (value) => `${secondsValue(value)} s`;

function clearPair(tier, key, field, format) {
  return pairResult(clearPoint(tier.old, key, field), clearPoint(tier.now, key, field), tier, format);
}

function pairedCleanup(model, theme) {
  const title = "删除后多久消失、多久清完";
  const body = pairHeader(model, theme, title, "点“彻底删除”后，多久从回收站列表消失？后台多久删完文件并完成清理？");
  const tiers = pairCases(model, "cases").map((tier) => ({
    ...tier, visible: ["p50", "p95"].map((p) => clearPair(tier, "visibleMs", p, listMs)),
    release: clearPair(tier, "releaseMs", "median", releaseSeconds),
  }));
  const visibleAxis = makeAxis(Math.max(0, ...tiers.flatMap((tier) => tier.visible.flatMap(axisValues))), 3);
  const releaseAxis = makeAxis(Math.max(0, ...tiers.flatMap((tier) => axisValues(tier.release))) / 1000, 3);
  let y = 180;
  if (tiers.length === 0) {
    body.push(cPanel(theme, y, y + 68), pairText(54, y + 42, "暂无清空场景数据", theme.muted, { size: 20 }));
    y += 80;
  }
  for (const tier of tiers) {
    const { visible, release, incompatible } = tier;
    const sharedSamples = visible[0].old.n === release.old.n && visible[0].now.n === release.now.n;
    const samples = (pair) => `n=${samplePair(pair.old.n, pair.now.n, !incompatible)}`;
    body.push(cPanel(theme, y, y + 216), ...tierHeading(theme, y, tier,
      sharedSamples && !tier.issues.length ? samples(release) : ""));
    body.push(...pairAxis(visibleAxis, y + 60, y + 118, theme, "ms"));
    body.push(...pairAxis(releaseAxis, y + 149, y + 185, theme, "s"));
    body.push(line(54, y + 127, 804, y + 127, theme.rule));
    for (const [pair, label, row, axis, divisor] of [
      [visible[0], `${DISAPPEAR_LABEL} · 常见 P50`, y + 83, visibleAxis, 1],
      [visible[1], `${DISAPPEAR_LABEL} · 较慢 P95`, y + 113, visibleAxis, 1],
      [release, `${FILES_DELETED_LABEL} · 中位数`, y + 177, releaseAxis, 1000],
    ]) {
      body.push(pairText(54, row, label, theme.ink, { size: 20 }), ...pairPlot(pair, row - 6, axis, theme, divisor),
        ...pairedReadings(pair, row, theme));
    }
    if (!sharedSamples || tier.issues.length) {
      body.push(pairText(54, y + 60, samples(visible[0]), theme.muted));
      body.push(pairText(54, y + 149, samples(release), theme.muted));
    }
    if (release.old.range || release.now.range) body.push(pairText(54, y + 200, "最快到最慢", theme.muted));
    for (const [point, x, side] of [[release.old, 556, "baseline"], [release.now, 685, "current"]]) {
      if (point.range) body.push(pairText(x, y + 200, `${point.range.map(secondsValue).join("–")} s`, theme[side],
        { mono: true, anchor: "end" }));
    }
    y += 228;
  }
  return finishPairChart(title, "对比彻底删除后条目从回收站列表消失，以及后台删完文件的用时。", theme, body, y + 16, [
    "P50（中位数）＝一半测量比它快；P95＝95% 的测量比它快。",
    "n 是测量次数。† 只测 3 次时，P95 就是最慢那次。",
    "后台删完文件指插件删完文件并完成记账，不含系统回收磁盘空间的时间。",
    "变化按中位数计算；百分比与回归判定按原始记录精度计算，上个压测版本为 0 时无法算百分比。",
  ], model);
}

function responsePair(tier, key, phase) {
  return pairResult(responsePoint(tier.old?.[key], phase), responsePoint(tier.now?.[key], phase), tier, responseMs);
}

function pairedResponsiveness(model, theme) {
  const title = "后台清理时，操作要等多久";
  const body = pairHeader(model, theme, title, "对比没在清理和正在清理时的较慢等待（P95），越短越跟手。");
  const tiers = pairCases(model, "responseCases").map((tier) => ({
    ...tier, rows: RESPONSE_ROWS.map(([key]) => ({
      label: RESPONSE_LABELS[key],
      rounds: samplePair(tier.old?.[key]?.rounds, tier.now?.[key]?.rounds, !tier.incompatible),
      pairs: RESPONSE_PHASES.map(([phase, label]) => ({ label, pair: responsePair(tier, key, phase) })),
    })),
  }));
  const values = tiers.flatMap((tier) => tier.rows.flatMap((row) => row.pairs.flatMap(({ pair }) => axisValues(pair))));
  const axis = makeAxis(Math.max(0, ...values), 3);
  let y = 180;
  if (tiers.length === 0) {
    body.push(cPanel(theme, y, y + 68), pairText(54, y + 42, "暂无响应场景数据", theme.muted, { size: 20 }));
    y += 80;
  }
  for (const tier of tiers) {
    const backgroundNote = tier.background === "high" ? "背景：1 万会话 + 2,000 存储记录" : "";
    body.push(cPanel(theme, y, y + 425), ...tierHeading(theme, y, tier, backgroundNote));
    body.push(...pairAxis(axis, y + 63, y + 396, theme, "ms"));
    tier.rows.forEach(({ label, rounds, pairs }, index) => {
      const top = y + 86 + index * 118;
      body.push(pairText(54, top, label, theme.ink, { size: 20, weight: 600 }));
      body.push(pairText(804, top, `合格轮数 ${rounds}`, theme.muted, { anchor: "end" }));
      pairs.forEach(({ label, pair }, phase) => {
        const row = top + 26 + phase * 42;
        body.push(pairText(54, row, label, theme.ink, { size: 20 }));
        body.push(pairText(54, row + 19, `n=${samplePair(pair.old.n, pair.now.n, !tier.incompatible)}`, theme.muted));
        body.push(...pairPlot(pair, row - 6, axis, theme, 1), ...pairedReadings(pair, row, theme));
      });
      if (index < tier.rows.length - 1) body.push(line(54, top + 94, 804, top + 94, theme.rule));
    });
    y += 437;
  }
  return finishPairChart(title, "对比没在清理和正在清理时打开确认框、查看进度、刷新列表的用时。", theme, body, y + 16, [
    "每轮先算 P95（95% 请求不慢于此），再取各轮中位数。",
    "每项操作每版至少 3 轮合格，每轮两个时段各至少 20 次有效请求。",
    "n 是有效请求数；清理越快，正在清理时的样本可能越少。",
    DELTA_NOTE,
  ], model);
}

function pairedOverview(model, theme) {
  const title = "比上个压测版本快还是慢";
  const body = pairHeader(model, theme, title, "用时越短越好。条向左是比上个压测版本快，向右是比它慢。");
  const clear = pairCases(model, "cases");
  const response = pairCases(model, "responseCases");
  const tiers = COMPARE_SIZES.map((size) => {
    const cleanup = clear.find((tier) => tier.sessions === size) ?? {};
    const probes = response.find((tier) => tier.sessions === size) ?? {};
    return [
      [`${DISAPPEAR_LABEL}（常见）`, clearPair(cleanup, "visibleMs", "p50", listMs)],
      [`${FILES_DELETED_LABEL}（常见）`, clearPair(cleanup, "releaseMs", "median", releaseSeconds)],
      ...RESPONSE_ROWS.map(([key]) => [RESPONSE_LABELS[key], responsePair(probes, key, "active")]),
    ];
  });
  const pairs = tiers.flatMap((rows) => rows.map(([, pair]) => pair));
  const changes = pairs.filter((pair) => pair.delta);
  if (changes.length === 0) {
    body.push(cPanel(theme, 180, 276),
      pairText(54, 216, model.baseline ? "暂无可比较的主要指标" : "暂无上个压测版本数据", theme.ink, { size: 23 }));
    if (model.baseline && !model.baseline.reasons.length) {
      const issues = [...new Set(Object.values(model.baseline.caseIssues).flat())];
      const detail = [
        ...(issues.length ? [reasonText(issues)] : []),
        ...(pairs.some((pair) => pairStatus(pair) === LAST_TIME_ZERO) ? ["上个压测版本用时为 0，无法计算变化"] : []),
        ...(pairs.some((pair) => pair.old.status || pair.now.status) ? ["缺测或样本不足"] : []),
      ];
      body.push(pairText(54, 249, detail.join(" · "), theme.muted));
    }
    return finishPairChart(title, "目前没有可比较的两次实测用时。", theme, body, 302, [], model);
  }
  const axis = makeAxis(Math.max(0, ...changes.map((pair) => Math.abs(pair.delta.percent))), 2);
  tiers.forEach((rows, index) => {
    const x = 36 + index * 400;
    const mid = x + 194;
    const extent = 174;
    body.push(rect(x, 180, 388, 529, { fill: theme.panel, stroke: theme.rule, rx: 8 }),
      pairText(x + 18, 211, `${COMPARE_SIZES[index]} 个会话`, theme.ink, { size: 23, weight: 600 }));
    for (const [position, label] of [[mid - extent, `−${axis.max}%`], [mid, "0%"], [mid + extent, `+${axis.max}%`]]) {
      body.push(pairText(position, 239, label, theme.muted,
        { anchor: position === mid ? "middle" : position < mid ? "start" : "end", mono: true }));
    }
    rows.forEach(([label, pair], row) => {
      const y = 275 + row * 85;
      body.push(pairText(x + 18, y, label, theme.ink, { size: 20, weight: 600 }));
      const status = pair.delta?.label ?? (pairStatus(pair) || (pair.old.status ?? pair.now.status));
      body.push(pairText(x + 368, y, status, theme.ink2, { size: 17, anchor: "end" }));
      body.push(line(mid - extent, y + 13, mid + extent, y + 13, theme.rule),
        line(mid, y + 4, mid, y + 22, theme.rule2));
      if (pair.delta?.percent) {
        const dx = Math.round(pair.delta.percent / axis.max * extent * 10) / 10;
        const x2 = Math.round((mid + dx) * 10) / 10;
        body.push(line(mid, y + 13, x2, y + 13, theme.ink2, 7));
      }
      const before = x + 143;
      const after = x + 318;
      body.push(...pairedReadings(pair, y + 47, theme, [before, mid, after, null]));
      for (const [point, valueX, side] of [[pair.old, before, "baseline"], [pair.now, after, "current"]]) {
        if (point.value === undefined) continue;
        const width = estWidth(pair.format(point.value), 20, true);
        body.push(pairMarker(valueX - width - 13, y + 41, side, theme));
      }
    });
  });
  return finishPairChart(title, "删除 200 或 1000 个会话时的五项用时变化，向左是更快，向右是更慢。",
    theme, body, 738, ["后三项操作只看正在清理时的较慢用时（P95）。完整指标见图①②。", DELTA_NOTE], model);
}

function buildConsole(model) {
  const files = {};
  for (const [themeName, theme] of Object.entries(CONSOLE)) {
    if (model.schemaVersion === 2) {
      const palette = { ...theme, ...PAIRED_THEMES[themeName] };
      files[`cleanup-timing.${themeName}.svg`] = pairedCleanup(model, palette);
      files[`responsiveness.${themeName}.svg`] = pairedResponsiveness(model, palette);
      files[`version-comparison.${themeName}.svg`] = pairedOverview(model, palette);
    } else {
      files[`cleanup-timing.${themeName}.svg`] = consoleCleanup(model, theme).svg;
      files[`responsiveness.${themeName}.svg`] = consoleResponsiveness(model, theme).svg;
      files[`version-comparison.${themeName}.svg`] = consoleVersionComparison(model, theme).svg;
    }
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

export function writeCharts(summary, outDir) {
  const files = renderCharts(summary);
  const targetDir = outDir !== undefined ? path.resolve(outDir)
    : summary.target?.version ? path.join(ROOT_DIR, benchmarkArchivePath(summary.target.version))
    : packageBenchmarkDir();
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
    "  --input <file>    公开摘要 JSON 路径（默认 assets/benchmark/v<package.version>/summary.json）",
    "  --out-dir <dir>   六张 SVG 的输出目录（默认与输入摘要同目录）",
    "  --help, -h        显示本帮助",
    "示例：node scripts/render-benchmark-charts.mjs --input assets/benchmark/v3.0.2/summary.json",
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
    const inputPath = options.input === null ? path.join(packageBenchmarkDir(), "summary.json") : path.resolve(options.input);
    const outDir = options.outDir ?? path.dirname(inputPath);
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
