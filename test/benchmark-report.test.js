import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildSummary, RELEASE_TAGS } from "../scripts/lib/benchmark-report.mjs";
import { auditDirectory, auditEntries, auditExists } from "../scripts/lib/stress-fixtures.mjs";
import {
  CHART_FILES,
  MAX_SUMMARY_BYTES,
  THEMES,
  renderCharts,
  validateSummary,
  writeCharts,
} from "../scripts/render-benchmark-charts.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(TEST_DIR, "..");
const SCRIPT_PATH = path.join(ROOT_DIR, "scripts", "render-benchmark-charts.mjs");
const REPORT_SCRIPT_PATH = path.join(ROOT_DIR, "scripts", "stress-recycle.mjs");
const REAL_BENCHMARK_DIR = path.join(ROOT_DIR, "assets", "benchmark");
const REAL_SUMMARY_PATH = path.join(REAL_BENCHMARK_DIR, "summary.json");
const README_PATH = path.join(ROOT_DIR, "README.md");

const FORBIDDEN_TERMS = ["manifest", "journal", "worker", "epoch", "subagent", "清理组数", "图片数量"];
const ABSOLUTE_PATH_PATTERNS = [/\/(?:Users|home|private|tmp|var|etc|opt)\//, /[A-Za-z]:\\/, /file:\/\//];

const EXPECTED_THEMES = {
  light: {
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
  },
  dark: {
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
  },
};

const CHART_TITLES = {
  "cleanup-timing": "列表消失与空间释放",
  responsiveness: "清理期间的响应",
  "version-comparison": "逐条删除与批量删除",
};

function makeSummary() {
  return {
    schemaVersion: 1,
    recipeId: "p3-test",
    measuredOn: "2027-01-01",
    target: { version: "3.0.2", sha: "a".repeat(40) },
    cases: [
      {
        id: "clear-2000",
        sessions: 2000,
        inputBytes: 10_000_000_000,
        visibleMs: { n: 3, p50: 2950, p95: 3860, p99: null },
        releaseMs: { n: 3, median: 30800, min: 28300, max: 33600 },
        visibleRoundMs: [2900, 2950, 3000],
        releaseRoundMs: [28300, 30800, 33600],
      },
      {
        id: "clear-200",
        sessions: 200,
        inputBytes: 1_000_000_000,
        visibleMs: { n: 3, p50: 240, p95: 320, p99: null, visibleRoundMs: [220, 240, 250] },
        releaseMs: { n: 3, median: 1850, min: 1680, max: 2040, releaseRoundMs: [1680, 1850, 2040] },
      },
      {
        id: "clear-20",
        sessions: 20,
        inputBytes: 100_000_000,
        visibleMs: { n: 120, p50: 28, p95: 46, p99: 65 },
        releaseMs: { n: 120, median: 165, min: 120, max: 340 },
      },
      {
        id: "clear-1000",
        sessions: 1000,
        inputBytes: 5_000_000_000,
        visibleMs: { n: 3, p50: 1350, p95: 1820, p99: null },
        releaseMs: { n: 3, median: 14200, min: 13100, max: 15400 },
      },
    ],
    responseCases: [
      {
        id: "response-200-high",
        sessions: 200,
        background: "high",
        previewMs: {
          idleP95: 6.2,
          activeP95: 48,
          idleN: 120,
          activeN: 120,
          rounds: 3,
          activeRoundP95Ms: [44, 48, 52],
        },
        cleanupStatusMs: {
          idleP95: 4.8,
          activeP95: 34,
          idleN: 120,
          activeN: 120,
          rounds: 3,
          activeRoundP95Ms: [31, 34, 37],
        },
        stateMs: {
          idleP95: 7.5,
          activeP95: 56,
          idleN: 120,
          activeN: 120,
          rounds: 3,
          activeRoundP95Ms: [51, 56, 61],
        },
      },
      {
        id: "response-1000-high",
        sessions: 1000,
        background: "high",
        previewMs: {
          idleP95: 8.1,
          activeP95: 96,
          idleN: 120,
          activeN: 120,
          rounds: 3,
          activeRoundP95Ms: [88, 96, 105],
        },
        cleanupStatusMs: null,
        stateMs: {
          idleP95: null,
          activeP95: 122,
          idleN: 120,
          activeN: 120,
          rounds: 3,
          activeRoundP95Ms: [112, 122, 131],
        },
      },
      {
        id: "response-2000-high",
        sessions: 2000,
        background: "high",
        previewMs: {
          idleP95: 11,
          activeP95: 171,
          idleN: 120,
          activeN: 40,
          rounds: 3,
          activeRoundP95Ms: [160, 171, 188],
        },
        cleanupStatusMs: {
          idleP95: 7.4,
          activeP95: 108,
          idleN: 30,
          activeN: 60,
          rounds: 3,
          activeRoundP95Ms: [99, 108, 119],
        },
        stateMs: {
          idleP95: 14.3,
          activeP95: 236,
          idleN: 120,
          activeN: 120,
          rounds: 2,
          activeRoundP95Ms: [220, 236],
        },
      },
    ],
    comparison: {
      old: { version: "2.1.2", sha: "b".repeat(40) },
      new: { version: "3.0.2", sha: "c".repeat(40) },
      cases: [
        {
          sessions: 1000,
          inputBytes: 5_000_000_000,
          oldTotalMs: { n: 3, median: 48700, min: 45200, max: 52400, roundMs: [45200, 48700, 52400] },
          newTotalMs: { n: 3, median: 16800, min: 15600, max: 18200, roundMs: [15600, 16800, 18200] },
        },
        {
          sessions: 200,
          inputBytes: 1_000_000_000,
          oldTotalMs: { n: 3, median: 9200, min: 8600, max: 10100, roundMs: [8600, 9200, 10100] },
          newTotalMs: { n: 3, median: 3120, min: 2870, max: 3410, roundMs: [2870, 3120, 3410] },
        },
        {
          sessions: 2000,
          inputBytes: 10_000_000_000,
          oldTotalMs: { n: 3, median: 104000, min: 97000, max: 112000, roundMs: [97000, 104000, 112000] },
          newTotalMs: null,
        },
        {
          sessions: 500,
          inputBytes: 2_500_000_000,
          oldRoundMs: [19000, 20000, 21000],
          oldTotalMs: { n: 3, median: 20000, min: 19000, max: 21000 },
          newTotalMs: { n: 3, median: 8000, min: 7500, max: 8500, roundMs: [7500, 8000, 8500] },
        },
        {
          sessions: 3000,
          inputBytes: 15_000_000_000,
          oldTotalMs: { n: 2, median: 180000, min: 175000, max: 185000 },
          newTotalMs: { n: 2, median: 60000, min: 58000, max: 62000 },
        },
      ],
    },
    correctness: {
      wrongDeletions: 0,
      sharedImageRetentionPct: 100,
      targetResidue: 0,
      crashRecovery: true,
      migration: true,
    },
  };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-benchmark-charts-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function svgAttributes(markup) {
  const attrs = {};
  for (const attr of markup.matchAll(/([a-zA-Z][\w-]*)="([^"]*)"/g)) attrs[attr[1]] = attr[2];
  return attrs;
}

function textEntries(svg) {
  return [...svg.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)]
    .map((match) => ({ attrs: svgAttributes(match[1]), text: match[2] }));
}

function shapes(svg, tag) {
  return [...svg.matchAll(new RegExp(`<${tag}\\b([^>]*)/>`, "g"))]
    .map((match) => svgAttributes(match[1]));
}

function onlyMatch(entries, predicate, label) {
  const matches = entries.filter(predicate);
  assert.equal(matches.length, 1, label);
  return matches[0];
}

function assertMarkerColor(entry, marker, attr, theme) {
  assert.ok(marker[attr], `${entry.text} 的标记缺少 ${attr}`);
  assert.equal(entry.attrs.fill, marker[attr], `${entry.text} 的文字色应与对应标记的 ${attr} 一致`);
  assert.ok(![theme.ink, theme.ink2, theme.muted].includes(entry.attrs.fill), `${entry.text} 使用了中性色`);
}

function textContents(svg) {
  return textEntries(svg).map((entry) => entry.text);
}

function chartNameOf(file) {
  return file.replace(/\.(?:light|dark)\.svg$/, "");
}

function stripColors(svg, theme) {
  let result = svg;
  for (const color of Object.values(theme)) result = result.replaceAll(color, "#000000");
  return result;
}

function hexColors(svg) {
  return [...svg.matchAll(/#[0-9A-Fa-f]{6}/g)].map((match) => match[0].toUpperCase());
}

function uniqueThemeColors(theme) {
  return [...new Set(Object.values(theme).map((color) => color.toUpperCase()))].sort();
}

function relativeLuminance(hex) {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = channels.map((value) =>
    value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(foreground, background) {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  const high = Math.max(first, second);
  const low = Math.min(first, second);
  return (high + 0.05) / (low + 0.05);
}

function assertPublicWording(svg) {
  const lower = svg.toLowerCase();
  for (const term of FORBIDDEN_TERMS) {
    assert.ok(!lower.includes(term.toLowerCase()), `SVG 出现禁用词：${term}`);
  }
  for (const pattern of ABSOLUTE_PATH_PATTERNS) {
    assert.ok(!pattern.test(svg), `SVG 出现绝对路径样式：${pattern}`);
  }
  assert.ok(!svg.includes("示例数据"), "正式图表不应带示例数据水印");
  assert.ok(!/<script\b/i.test(svg), "SVG 不应包含脚本");
  assert.ok(!/\bhref\s*=/.test(svg), "SVG 不应引用外部资源");
  assert.ok(!/<image\b/i.test(svg), "SVG 不应包含位图");
  assert.ok(!/<foreignObject\b/i.test(svg), "SVG 不应包含外部对象");
  assert.ok(!/<style\b/i.test(svg), "SVG 不应依赖样式表");
  assert.ok(!/url\s*\(/i.test(svg), "SVG 不应使用 url() 引用");
  assert.ok(!/Gradient\b/i.test(svg), "SVG 不应包含渐变装饰");
}

test("主题令牌与导出常量符合方案色值表", () => {
  assert.deepEqual(THEMES.light, EXPECTED_THEMES.light);
  assert.deepEqual(THEMES.dark, EXPECTED_THEMES.dark);
  assert.equal(MAX_SUMMARY_BYTES, 20000);
  assert.deepEqual([...CHART_FILES].sort(), [
    "cleanup-timing.dark.svg",
    "cleanup-timing.light.svg",
    "responsiveness.dark.svg",
    "responsiveness.light.svg",
    "version-comparison.dark.svg",
    "version-comparison.light.svg",
  ]);
});

test("合成摘要生成六个确定且合规的 SVG", () => {
  const summary = makeSummary();
  const snapshot = structuredClone(summary);
  const files = renderCharts(summary);

  assert.deepEqual(Object.keys(files), [...CHART_FILES]);
  assert.deepEqual(summary, snapshot, "渲染不应修改传入的摘要对象");

  const model = validateSummary(summary);
  assert.deepEqual(
    model.cases.map((item) => item.sessions),
    [20, 200, 1000, 2000],
  );
  assert.deepEqual(
    model.responseCases.map((item) => item.sessions),
    [200, 1000, 2000],
  );
  assert.deepEqual(
    model.comparison.cases.map((item) => item.sessions),
    [200, 500, 1000, 2000, 3000],
  );

  for (const file of CHART_FILES) {
    const svg = files[file];
    const bytes = Buffer.byteLength(svg, "utf8");
    // 合成夹具的数据点较少，体积下限只用于防止空图；真实资产的 8–20 KB
    // 门槛由下方「真实资产」用例单独校验。
    assert.ok(bytes >= 4096, `${file} 字节数 ${bytes} 低于合成夹具体积下限`);
    assert.ok(bytes <= 20480, `${file} 字节数 ${bytes} 超过 20 KB 上限`);
    assert.ok(!svg.includes("\r"), `${file} 必须使用 LF 换行`);
    assert.ok(svg.endsWith("</svg>\n"), `${file} 应以 </svg> 与换行结束`);

    assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="860" height="'));
    assert.match(svg, /viewBox="0 0 860 \d+" role="img" aria-labelledby="chart-title chart-desc"/);
    const height = Number(svg.match(/ height="(\d+)"/)[1]);
    assert.ok(height >= 600 && height <= 4000, `${file} 高度 ${height} 不自然`);

    const name = chartNameOf(file);
    const title = svg.match(/<title id="chart-title">([^<]+)<\/title>/);
    const desc = svg.match(/<desc id="chart-desc">([^<]+)<\/desc>/);
    assert.ok(title, `${file} 缺少 title`);
    assert.ok(desc, `${file} 缺少 desc`);
    assert.equal(title[1], CHART_TITLES[name]);
    assert.ok(desc[1].length >= 20, `${file} desc 过短`);
    assert.match(desc[1], /[\u4e00-\u9fff]/, `${file} desc 应使用中文`);

    assertPublicWording(svg);
    assert.ok(svg.includes("font-family=\"system-ui, -apple-system, 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif\""));
    assert.ok(!/https?:\/\//.test(svg.replace('xmlns="http://www.w3.org/2000/svg"', "")));

    const sizes = textEntries(svg).map((entry) => Number(entry.attrs["font-size"]));
    assert.ok(sizes.every((size) => Number.isFinite(size) && size >= 16), `${file} 存在小于 16 的字号`);
    assert.ok(sizes.some((size) => size >= 32), `${file} 缺少主数据或标题的强层级`);
    assert.ok(sizes.some((size) => size < 32), `${file} 应保留说明文字层级`);
  }
});

test("图一：共享表头、数值直标、样本数与低样本说明", () => {
  const files = renderCharts(makeSummary());
  const svg = files["cleanup-timing.light.svg"];
  const entries = textEntries(svg);
  const texts = entries.map((entry) => entry.text);

  assert.deepEqual(
    entries.filter((entry) => entry.attrs["font-size"] === "31").map((entry) => entry.text),
    ["20", "200", "1000", "2000"],
  );
  assert.equal(texts.filter((text) => text === "个会话").length, 4);
  for (const label of ["约 100 MB", "约 1 GB", "约 5 GB", "约 10 GB"]) {
    assert.ok(texts.includes(label), `图一缺少数据量 ${label}`);
  }
  assert.deepEqual(
    texts.filter((text) => text.startsWith("n=")),
    ["n=120", "n=3", "n=3", "n=3"],
  );

  for (const label of ["46 ms", "320 ms†", "1820 ms†", "3860 ms†", "28 ms", "240 ms", "1350 ms", "2950 ms"]) {
    assert.ok(texts.includes(label), `图一缺少列表消失直标 ${label}`);
  }
  for (const label of ["0.2 s", "1.9 s", "14.2 s", "30.8 s", "0.1–0.3 s", "1.7–2.0 s", "13.1–15.4 s", "28.3–33.6 s"]) {
    assert.ok(texts.includes(label), `图一缺少空间释放直标 ${label}`);
  }
  assert.ok(!texts.some((text) => /p99/i.test(text)), "图一不应显示 P99");
  assert.ok(!texts.includes("65 ms"), "图一不应把 P99 数值作为可见标签");
  assert.equal(
    texts.filter((text) => text === "† 大档 n=3，P95 为低样本描述值。").length,
    1,
  );
  assert.ok(texts.includes("列表消失毫秒值展示取整，判定按原始记录（0.01 ms）。"));
  assert.equal(texts.filter((text) => text === "0").length, 2, "上下两个面板应各有零起点刻度");
});

test("图二：分区三行、缺测与样本不足点不编造", () => {
  const files = renderCharts(makeSummary());
  const svg = files["responsiveness.light.svg"];
  const texts = textContents(svg);

  assert.deepEqual(
    texts.filter((text) => text.endsWith("个会话")),
    ["200 个会话", "1000 个会话", "2000 个会话"],
  );
  for (const label of ["会话操作预览", "清理进度查询", "回收站列表刷新"]) {
    assert.equal(texts.filter((text) => text === label).length, 3, `每区应有三行 ${label}`);
  }
  assert.ok(texts.includes("清理期间"));
  assert.ok(texts.includes("空闲参考"));
  assert.ok(texts.includes("高背景场景下，三路请求在清理期与空闲期的 P95（ms）。"));
  assert.equal(texts.filter((text) => text === "高背景 / 3 轮").length, 3);
  assert.ok(texts.includes("仅绘制达到样本门槛的实测点（≥3 轮，每轮 ≥20 个样本）；"));
  assert.ok(texts.includes("缺测或样本不足的点不绘制。"));

  for (const label of ["48 ms", "6.2 ms", "34 ms", "4.8 ms", "56 ms", "7.5 ms", "96 ms", "8.1 ms", "122 ms", "11 ms", "108 ms"]) {
    assert.ok(texts.includes(label), `图二缺少有效直标 ${label}`);
  }
  // 1000 档清理进度查询整体缺测；2000 档活动侧样本不足、空闲侧不足、仅两轮。
  for (const label of ["64 ms", "171 ms", "7 ms", "236 ms", "14 ms", "10 ms"]) {
    assert.ok(!texts.includes(label), `图二不应绘制缺测或样本不足的值 ${label}`);
  }
  assert.ok(!texts.includes("0 ms"), "图二不应为缺测点补零");
  assert.equal(texts.filter((text) => text === "122 ms").length, 1);
});

test("图三：版本标签、配对筛选、中位数与范围", () => {
  const files = renderCharts(makeSummary());
  const svg = files["version-comparison.light.svg"];
  const texts = textContents(svg);

  assert.ok(texts.includes("v2.1.2 逐条删除"));
  assert.ok(texts.includes("v3.0.2 批量删除"));
  assert.equal(texts.filter((text) => text === "v2.1.2 逐条删除").length, 4);
  assert.equal(texts.filter((text) => text === "v3.0.2 批量删除").length, 4);

  const headers = texts.filter((text) => /^\d+ 个会话$/.test(text));
  assert.deepEqual(headers, [
    "200 个会话",
    "500 个会话",
    "1000 个会话",
  ]);
  assert.deepEqual(
    texts.filter((text) => text.includes("/ n=3")),
    ["约 1 GB / n=3", "约 3 GB / n=3", "约 5 GB / n=3"],
  );
  assert.equal(texts.filter((text) => text.includes("/ n=3")).length, 3);
  assert.ok(!texts.includes("2000 个会话"), "新版缺测档不应绘制");
  assert.ok(!texts.some((text) => text.startsWith("3000 个会话")), "仅两轮的档位不应绘制");

  for (const label of ["9.2 s", "3.1 s", "20.0 s", "8.0 s", "48.7 s", "16.8 s"]) {
    assert.ok(texts.includes(label), `图三缺少中位数直标 ${label}`);
  }
  for (const label of ["8.6–10.1 s", "2.9–3.4 s", "19.0–21.0 s", "7.5–8.5 s", "45.2–52.4 s", "15.6–18.2 s"]) {
    assert.ok(texts.includes(label), `图三缺少区间直标 ${label}`);
  }
  assert.equal(texts.filter((text) => /^\d+\.\d s$/.test(text)).length, 6);
  assert.ok(!texts.some((text) => /预测/.test(text)), "图三不应包含预测点");
  assert.ok(!texts.some((text) => /p99/i.test(text)), "图三不应显示 P99");
});

test("图一：浅深主题的每档数值与圆点、菱形及范围线同色，保留同值标签", () => {
  const summary = makeSummary();
  summary.cases.find((entry) => entry.sessions === 20).visibleMs.p95 = 28;
  const files = renderCharts(summary);

  for (const [name, theme] of Object.entries(EXPECTED_THEMES)) {
    const svg = files[`cleanup-timing.${name}.svg`];
    const labels = textEntries(svg);
    const dots = shapes(svg, "circle").filter((circle) => Number(circle.r) === 5.8);
    const diamonds = shapes(svg, "polygon").map((polygon) => {
      const [top, right, bottom] = polygon.points.split(" ").map((point) => point.split(",").map(Number));
      return { x: top[0], y: right[1], size: bottom[1] - top[1], fill: polygon.fill };
    }).filter((diamond) => Math.abs(diamond.size - 16) < 0.01);
    const ranges = shapes(svg, "line").filter((line) => line["stroke-width"] === "1.6");
    const stems = ranges.filter((line) => line.x1 === line.x2);

    assert.equal(dots.length, 8);
    assert.equal(diamonds.length, 4);
    assert.equal(stems.length, 4);
    assert.equal(labels.filter((label) => label.text === "28 ms").length, 2);
    const columnLabel = (pattern, x, y) => onlyMatch(labels,
      ({ attrs, text }) => pattern.test(text) && Math.abs(Number(attrs.x) - x) < 70 && Math.abs(Number(attrs.y) - y) < 0.01,
      `图一 ${name} 在 ${x},${y} 的数值标签`);
    for (const dot of dots) {
      const y = Number(dot.cy);
      const visible = y < 574;
      const label = columnLabel(visible ? / ms$/ : /^\d+\.\d s$/, Number(dot.cx), y + (visible ? 30 : -17));
      assertMarkerColor(label, dot, "fill", theme);
    }
    for (const diamond of diamonds) {
      const label = columnLabel(/ ms†?$/, diamond.x, diamond.y - 19);
      assertMarkerColor(label, diamond, "fill", theme);
    }
    for (const stem of stems) {
      const label = columnLabel(/–.* s$/, Number(stem.x1), Number(stem.y2) + 30);
      assertMarkerColor(label, stem, "stroke", theme);
      for (const y of [stem.y1, stem.y2]) {
        const cap = onlyMatch(ranges, (line) => line.y1 === y && line.y2 === y &&
          Number(line.x1) < Number(stem.x1) && Number(line.x2) > Number(stem.x1), "图一范围线端点");
        assertMarkerColor(label, cap, "stroke", theme);
      }
    }
  }
});

test("图一：空间释放的中位数标签与图例留有垂直间距", () => {
  const summary = makeSummary();
  const largest = summary.cases.find((entry) => entry.sessions === 2000);
  Object.assign(largest.releaseMs, { median: 76_500, min: 75_000, max: 77_500 });
  largest.releaseRoundMs = [75_000, 76_500, 77_500];
  const files = renderCharts(summary);
  for (const name of Object.keys(EXPECTED_THEMES)) {
    const labels = textEntries(files[`cleanup-timing.${name}.svg`]);
    const legend = onlyMatch(labels, ({ text }) => text === "中位数", `图一 ${name} 中位数图例`);
    const value = onlyMatch(labels, ({ text }) => text === "76.5 s", `图一 ${name} 中位数标签`);
    const labelTop = Number(value.attrs.y) - Number(value.attrs["font-size"]);
    assert.ok(labelTop - Number(legend.attrs.y) >= 8, `图一 ${name} 中位数标签距图例不足 8 px`);
  }
});

test("图二：近距离点省略连接线，其余连接线从左到右避开圆点与圆环", () => {
  const summary = makeSummary();
  const { previewMs } = summary.responseCases[0];
  previewMs.activeP95 = 10.2;
  previewMs.activeRoundP95Ms = [10.2, 10.2, 10.2];
  const files = renderCharts(summary);
  for (const [name, theme] of Object.entries(EXPECTED_THEMES)) {
    const svg = files[`responsiveness.${name}.svg`];
    const markers = shapes(svg, "circle").filter(({ r }) => r === "6" || r === "6.8");
    const connectors = shapes(svg, "line").filter(({ stroke }) => stroke === theme.connector);
    for (const { x1, y1, x2, y2 } of connectors) {
      assert.ok(Number(x1) < Number(x2), `图二 ${name} 连接线在 y=${y1} 反向或长度为零`);
      assert.equal(y1, y2);
      const pair = markers.filter(({ cy }) => cy === y1).sort((a, b) => Number(a.cx) - Number(b.cx));
      assert.equal(pair.length, 2, `图二 ${name} 在 y=${y1} 的连接线应有两个标记`);
      const [left, right] = pair;
      assert.ok(Number(x1) > Number(left.cx) + Number(left.r) + Number(left["stroke-width"] ?? 0) / 2);
      assert.ok(Number(x2) < Number(right.cx) - Number(right.r) - Number(right["stroke-width"] ?? 0) / 2);
    }
    assert.equal(connectors.length, 3, `图二 ${name} 只应连接间距足够的三组点`);
  }
});

test("图二：浅深主题的实心点和空心环分别与同一行的数值同色", () => {
  const summary = makeSummary();
  for (const route of ["previewMs", "cleanupStatusMs"]) {
    const metric = summary.responseCases[0][route];
    Object.assign(metric, { activeP95: 6.2, idleP95: 6.2, activeRoundP95Ms: [6.2, 6.2, 6.2] });
  }
  const files = renderCharts(summary);
  for (const [name, theme] of Object.entries(EXPECTED_THEMES)) {
    const svg = files[`responsiveness.${name}.svg`];
    const labels = textEntries(svg).filter((entry) => entry.text.endsWith(" ms"));
    const circles = shapes(svg, "circle");
    const dots = circles.filter((circle) => Number(circle.r) === 6);
    const rings = circles.filter((circle) => Number(circle.r) === 6.8);

    assert.equal(dots.length, 6);
    assert.equal(rings.length, 5);
    assert.equal(labels.length, dots.length + rings.length);
    assert.equal(labels.filter((label) => label.text === "6.2 ms").length, 4);
    for (const marker of [...dots, ...rings]) {
      const idle = Number(marker.r) === 6.8;
      if (idle) assert.equal(marker.fill, "none");
      const y = Number(marker.cy) + (idle ? 6 : -12);
      const label = onlyMatch(labels, ({ attrs, text }) => {
        if (Number(attrs.y) !== y) return false;
        const left = Number(attrs.x);
        const right = left + text.length * Number(attrs["font-size"]) * 0.60;
        const x = Number(marker.cx);
        return Math.abs(right - (x - 12)) < 0.01 || (!idle && Math.abs(left - (x + 12)) < 0.01);
      }, `图二 ${name} 在 ${marker.cx},${marker.cy} 的数值标签`);
      assertMarkerColor(label, marker, idle ? "stroke" : "fill", theme);
    }
  }
});

function assertComparisonLabels(svg, theme, expectedFallbacks) {
  const labels = textEntries(svg);
  const bars = shapes(svg, "path");
  const lines = shapes(svg, "line");
  let fallbackCount = 0;
  assert.equal(bars.length, 6);
  for (const bar of bars) {
    const coordinates = /^M([\d.]+) ([\d.]+) H[\d.]+ Q([\d.]+) /.exec(bar.d);
    assert.ok(coordinates, "应存在从零轴绘制的中位数条形");
    const [left, top, right] = coordinates.slice(1).map(Number);
    const cy = top + 9;
    const label = onlyMatch(labels, ({ attrs, text }) => /^\d+\.\d s$/.test(text) &&
      [cy + 7, cy + 28].includes(Number(attrs.y)), "图三每版每档的中位数标签");
    assertMarkerColor(label, bar, "fill", theme);

    const width = label.text.length * Number(label.attrs["font-size"]) * 0.60;
    if (Number(label.attrs.y) === cy + 28) {
      fallbackCount += 1;
      assert.equal(label.text, "99.9 s");
      assert.equal(label.attrs["text-anchor"], "end");
      assert.ok(Math.abs(Number(label.attrs.x) - right) < 0.01, "备用标签应与条形右端对齐");
      assert.ok(right - width >= left && right <= 804, "备用标签应完整落在条形横向范围");
    } else {
      assert.ok(Math.abs(Number(label.attrs.x) - (right + 10)) < 0.01, "常规标签应位于条形右侧");
      assert.ok(Number(label.attrs.x) + width <= 804, "右侧标签应完整落在绘图区");
    }

    const interval = onlyMatch(labels, ({ attrs, text }) => /–.* s$/.test(text) && Number(attrs.y) === cy + 20,
      "图三每版每档的范围标签");
    const whisker = onlyMatch(lines, (line) => Number(line.y1) === cy - 15 && line.y1 === line.y2, "图三水平范围线");
    assertMarkerColor(interval, whisker, "stroke", theme);
    for (const x of [whisker.x1, whisker.x2]) {
      const cap = onlyMatch(lines, (line) => line.x1 === x && line.x2 === x &&
        Number(line.y1) === cy - 19 && Number(line.y2) === cy - 11, "图三范围线端点");
      assertMarkerColor(interval, cap, "stroke", theme);
    }
  }
  assert.equal(fallbackCount, expectedFallbacks);
}

test("图三：浅深主题的范围线和条形同色直标，窄空间下同值标签分别在条形下方右对齐", () => {
  const summary = makeSummary();
  const regular = renderCharts(summary);
  const pair = summary.comparison.cases.find((entry) => entry.sessions === 1000);
  // Keep the axis on its 120 s tick. At a 100 s maximum the axis adds another tick.
  pair.oldTotalMs = { n: 3, median: 99_900, min: 98_900, max: 99_950 };
  pair.newTotalMs = { n: 3, median: 99_900, min: 98_800, max: 99_950 };
  const fallback = renderCharts(summary);
  for (const [name, theme] of Object.entries(EXPECTED_THEMES)) {
    assertComparisonLabels(regular[`version-comparison.${name}.svg`], theme, 0);
    assertComparisonLabels(fallback[`version-comparison.${name}.svg`], theme, 2);
  }
});

test("字节确定性：重复渲染、输入乱序与重复写入一致", (t) => {
  const first = renderCharts(makeSummary());
  const second = renderCharts(makeSummary());
  assert.deepEqual(first, second);

  const shuffled = makeSummary();
  shuffled.cases.reverse();
  shuffled.responseCases.reverse();
  shuffled.comparison.cases.reverse();
  assert.deepEqual(renderCharts(shuffled), first, "输入顺序变化不应改变输出");

  const dir = tempDir(t);
  const outDir = path.join(dir, "out");
  const writtenFirst = writeCharts(makeSummary(), outDir);
  assert.deepEqual(
    writtenFirst.map((item) => item.file),
    [...CHART_FILES],
  );
  const diskFirst = new Map(CHART_FILES.map((file) => [file, fs.readFileSync(path.join(outDir, file), "utf8")]));
  for (const item of writtenFirst) {
    const content = diskFirst.get(item.file);
    assert.equal(item.bytes, Buffer.byteLength(content, "utf8"));
    assert.equal(content, first[item.file]);
  }

  writeCharts(makeSummary(), outDir);
  for (const file of CHART_FILES) {
    assert.equal(fs.readFileSync(path.join(outDir, file), "utf8"), first[file]);
  }
  assert.deepEqual(fs.readdirSync(outDir).sort(), [...CHART_FILES].sort(), "输出目录不应残留临时文件");
});

test("浅色与深色共享几何和文本，仅令牌颜色不同", () => {
  const files = renderCharts(makeSummary());
  for (const name of Object.keys(CHART_TITLES)) {
    const light = files[`${name}.light.svg`];
    const dark = files[`${name}.dark.svg`];
    assert.notEqual(light, dark);
    assert.equal(
      stripColors(light, EXPECTED_THEMES.light),
      stripColors(dark, EXPECTED_THEMES.dark),
      `${name} 的主题差异不应包含几何、文本或结构变化`,
    );
    const lightColors = new Set(hexColors(light));
    const darkColors = new Set(hexColors(dark));
    for (const color of lightColors) assert.ok(Object.values(EXPECTED_THEMES.light).includes(color), `${name} 浅色出现非令牌色 ${color}`);
    for (const color of darkColors) assert.ok(Object.values(EXPECTED_THEMES.dark).includes(color), `${name} 深色出现非令牌色 ${color}`);
  }

  for (const themeName of ["light", "dark"]) {
    const used = new Set();
    for (const name of Object.keys(CHART_TITLES)) {
      for (const color of hexColors(files[`${name}.${themeName}.svg`])) used.add(color);
    }
    assert.deepEqual([...used].sort(), uniqueThemeColors(EXPECTED_THEMES[themeName]));
  }
});

test("文本与数据标记对比度达到门槛", () => {
  for (const theme of Object.values(EXPECTED_THEMES)) {
    for (const bg of ["paper", "panel"]) {
      assert.ok(contrastRatio(theme.ink, theme[bg]) >= 4.5, `主要文本在 ${bg} 上对比度不足 4.5:1`);
      assert.ok(contrastRatio(theme.ink2, theme[bg]) >= 4.5, `次要文本在 ${bg} 上对比度不足 4.5:1`);
      assert.ok(contrastRatio(theme.muted, theme[bg]) >= 4.5, `说明文本在 ${bg} 上对比度不足 4.5:1`);
      for (const token of ["series1", "series2", "idle", "interval"]) {
        assert.ok(contrastRatio(theme[token], theme[bg]) >= 3, `${token} 相对 ${bg} 不足 3:1`);
      }
    }
  }
});

test("缺测与样本不足：缺失的点省略而不补零，并跳过整档缺测", () => {
  const summary = makeSummary();
  summary.cases = [
    {
      id: "clear-missing-visible",
      sessions: 100,
      inputBytes: 500_000_000,
      visibleMs: null,
      releaseMs: { n: 3, median: 2500, min: 2300, max: 2700 },
    },
  ];
  summary.responseCases = [
    {
      id: "response-missing",
      sessions: 100,
      background: "high",
      previewMs: null,
      cleanupStatusMs: {
        idleP95: 777,
        activeP95: 888,
        idleN: 10,
        activeN: 10,
        rounds: 3,
        activeRoundP95Ms: [800, 888, 900],
      },
      stateMs: {
        idleP95: 999,
        activeP95: 123,
        idleN: 120,
        activeN: 120,
        rounds: 3,
        activeRoundP95Ms: [111, 123, 130],
      },
    },
    {
      id: "response-all-missing",
      sessions: 200,
      background: "high",
      previewMs: null,
      cleanupStatusMs: null,
      stateMs: null,
    },
  ];
  summary.comparison.cases = [
    {
      sessions: 100,
      inputBytes: 500_000_000,
      oldTotalMs: { n: 3, median: 9000, min: 8500, max: 9500 },
      newTotalMs: { n: 3, median: 3000, min: 2800, max: 3200 },
    },
    {
      sessions: 200,
      inputBytes: 1_000_000_000,
      oldTotalMs: { n: 2, median: 9000, min: 8500, max: 9500 },
      newTotalMs: { n: 2, median: 3000, min: 2800, max: 3200 },
    },
    {
      sessions: 300,
      inputBytes: 1_500_000_000,
      oldTotalMs: null,
      newTotalMs: { n: 3, median: 3000, min: 2800, max: 3200 },
    },
  ];

  const files = renderCharts(summary);

  const cleanupTexts = textContents(files["cleanup-timing.light.svg"]);
  assert.ok(!cleanupTexts.some((text) => /\d ms†?$/.test(text)), "列表消失缺测时不应出现毫秒直标");
  assert.ok(cleanupTexts.includes("2.5 s"));
  assert.ok(cleanupTexts.includes("2.3–2.7 s"));
  assert.ok(cleanupTexts.includes("n=3"));

  const responseTexts = textContents(files["responsiveness.light.svg"]);
  assert.ok(!responseTexts.includes("777 ms"));
  assert.ok(!responseTexts.includes("888 ms"));
  assert.ok(!responseTexts.includes("0 ms"));
  assert.ok(responseTexts.includes("123 ms"));
  assert.ok(responseTexts.includes("999 ms"));
  assert.deepEqual(
    responseTexts.filter((text) => text.endsWith("个会话")),
    ["100 个会话"],
    "整档缺测的分区应省略",
  );

  const comparisonTexts = textContents(files["version-comparison.light.svg"]);
  assert.deepEqual(
    comparisonTexts.filter((text) => /^\d+ 个会话$/.test(text)),
    ["100 个会话"],
  );
  assert.ok(comparisonTexts.includes("约 500 MB / n=3"));
  assert.ok(!comparisonTexts.includes("200 个会话"));
  assert.ok(!comparisonTexts.includes("300 个会话"));
  assert.ok(comparisonTexts.includes("9.0 s"));
  assert.ok(comparisonTexts.includes("3.0 s"));
});

test("非法输入被拒绝，且不创建或改动输出目录", (t) => {
  assert.throws(() => validateSummary(null), /摘要格式错误/);
  assert.throws(() => validateSummary([]), /摘要格式错误/);
  assert.throws(() => validateSummary({}), /schemaVersion/);

  const invalidMutations = [
    ["schemaVersion 不等于 1", (s) => { s.schemaVersion = 2; }],
    ["schemaVersion 为字符串", (s) => { s.schemaVersion = "1"; }],
    ["缺少 schemaVersion", (s) => { delete s.schemaVersion; }],
    ["cases 不是数组", (s) => { s.cases = {}; }],
    ["cases 为空", (s) => { s.cases = []; }],
    ["缺少 cases", (s) => { delete s.cases; }],
    ["sessions 为零", (s) => { s.cases[0].sessions = 0; }],
    ["sessions 为小数", (s) => { s.cases[0].sessions = 1.5; }],
    ["inputBytes 为负", (s) => { s.cases[0].inputBytes = -1; }],
    ["inputBytes 非整数", (s) => { s.cases[0].inputBytes = 1.5; }],
    ["p50 > p95", (s) => { s.cases[2].visibleMs.p50 = 100; }],
    ["p95 > p99", (s) => { s.cases[2].visibleMs.p99 = 40; }],
    ["p50 为负", (s) => { s.cases[2].visibleMs.p50 = -1; }],
    ["p95 为 NaN", (s) => { s.cases[2].visibleMs.p95 = Number.NaN; }],
    ["p95 为 Infinity", (s) => { s.cases[2].visibleMs.p95 = Number.POSITIVE_INFINITY; }],
    ["p95 为字符串", (s) => { s.cases[2].visibleMs.p95 = "46"; }],
    ["n 大于 0 但 p95 为空", (s) => { s.cases[2].visibleMs.p95 = null; }],
    ["档位级 visibleRoundMs 长度与 n 不一致", (s) => { s.cases[3].visibleRoundMs = [1, 2]; }],
    ["统计对象内 visibleRoundMs 长度与 n 不一致", (s) => { s.cases[3].visibleMs.visibleRoundMs = [1, 2]; }],
    ["releaseRoundMs 含负数", (s) => { s.cases[3].releaseRoundMs = [1, -2, 3]; }],
    ["档位级逐轮数组缺少统计对象", (s) => { s.cases[3].visibleMs = null; s.cases[3].visibleRoundMs = [1, 2, 3]; }],
    ["release min > median", (s) => { s.cases[0].releaseMs.min = 40000; }],
    ["release median > max", (s) => { s.cases[0].releaseMs.max = 1000; }],
    ["release n > 0 但 max 为空", (s) => { s.cases[0].releaseMs.max = null; }],
    [
      "同档两路逐轮样本数不一致（统计对象内）",
      (s) => {
        s.cases[1].visibleMs.n = 2;
        s.cases[1].visibleMs.visibleRoundMs = [1, 2];
      },
    ],
    [
      "同档两路逐轮样本数不一致（档位级）",
      (s) => {
        s.cases[0].visibleMs.n = 2;
        s.cases[0].visibleRoundMs = [1, 2];
      },
    ],
    ["responseCases 为空", (s) => { s.responseCases = []; }],
    ["缺少 responseCases", (s) => { delete s.responseCases; }],
    ["response 指标不是对象", (s) => { s.responseCases[0].previewMs = 5; }],
    ["缺少 response 指标字段", (s) => { delete s.responseCases[0].previewMs.idleP95; }],
    ["activeP95 为负", (s) => { s.responseCases[0].previewMs.activeP95 = -1; }],
    ["rounds 与逐轮数组长度不一致", (s) => { s.responseCases[0].previewMs.rounds = 4; }],
    ["逐轮 P95 含负数", (s) => { s.responseCases[0].previewMs.activeRoundP95Ms = [1, -2, 3]; }],
    ["rounds 为空但保留逐轮数组", (s) => { s.responseCases[0].previewMs.rounds = null; }],
    ["rounds 非整数", (s) => { s.responseCases[0].previewMs.rounds = 2.5; }],
    ["idleN 为负", (s) => { s.responseCases[0].previewMs.idleN = -1; }],
    ["缺少 comparison", (s) => { delete s.comparison; }],
    ["缺少旧版版本", (s) => { delete s.comparison.old.version; }],
    ["版本含路径样式", (s) => { s.comparison.new.version = "3.0.2/../../tmp"; }],
    ["版本为空", (s) => { s.comparison.old.version = ""; }],
    ["comparison.cases 为空", (s) => { s.comparison.cases = []; }],
    ["缺少 newTotalMs", (s) => { delete s.comparison.cases[1].newTotalMs; }],
    ["旧版 median < min", (s) => { s.comparison.cases[1].oldTotalMs.median = 8000; }],
    ["新版 n 与旧版不一致", (s) => {
      s.comparison.cases[1].newTotalMs.n = 4;
      s.comparison.cases[1].newTotalMs.roundMs = [2870, 3120, 3410, 3500];
    }],
    ["历史对照 roundMs 长度与 n 不一致", (s) => { s.comparison.cases[1].oldTotalMs.roundMs = [1, 2]; }],
    ["历史对照 median 为负", (s) => { s.comparison.cases[3].newTotalMs.median = -5; }],
  ];

  for (const [label, mutate] of invalidMutations) {
    const summary = makeSummary();
    mutate(summary);
    assert.throws(() => validateSummary(summary), /摘要格式错误/, label);
  }

  // 输入非法时，writeCharts 不应创建目录或写入任何文件。
  const dir = tempDir(t);
  const untouchedDir = path.join(dir, "not-created");
  const invalid = makeSummary();
  invalid.cases[0].visibleMs.p50 = 999999;
  assert.throws(() => writeCharts(invalid, untouchedDir), /摘要格式错误/);
  assert.equal(fs.existsSync(untouchedDir), false, "非法输入不应创建输出目录");

  // 已有正式产物时，非法输入不应改动旧文件。
  const outDir = path.join(dir, "out");
  writeCharts(makeSummary(), outDir);
  const before = new Map(CHART_FILES.map((file) => [file, fs.readFileSync(path.join(outDir, file), "utf8")]));
  assert.throws(() => writeCharts(invalid, outDir), /摘要格式错误/);
  for (const file of CHART_FILES) {
    assert.equal(fs.readFileSync(path.join(outDir, file), "utf8"), before.get(file));
  }
  assert.deepEqual(fs.readdirSync(outDir).sort(), [...CHART_FILES].sort());

  // 校验通过但所有数据点都不可绘制时，渲染阶段应明确报错，且仍不落盘。
  const emptyCleanup = makeSummary();
  for (const item of emptyCleanup.cases) {
    item.visibleMs = null;
    item.releaseMs = null;
    delete item.visibleRoundMs;
    delete item.releaseRoundMs;
  }
  validateSummary(emptyCleanup);
  assert.throws(() => writeCharts(emptyCleanup, path.join(dir, "empty-cleanup")), /没有可绘制/);
  assert.equal(fs.existsSync(path.join(dir, "empty-cleanup")), false);

  const emptyResponse = makeSummary();
  for (const item of emptyResponse.responseCases) {
    item.previewMs = null;
    item.cleanupStatusMs = null;
    item.stateMs = null;
  }
  validateSummary(emptyResponse);
  assert.throws(() => renderCharts(emptyResponse), /没有达到样本门槛/);

  const emptyComparison = makeSummary();
  emptyComparison.comparison.cases = emptyComparison.comparison.cases.map((item) => {
    const next = { ...item, oldTotalMs: null, newTotalMs: null };
    delete next.oldRoundMs;
    delete next.newRoundMs;
    return next;
  });
  validateSummary(emptyComparison);
  assert.throws(() => renderCharts(emptyComparison), /没有两版均达到样本门槛/);
});

test("对外用词、无外部资源与禁用词守卫", () => {
  for (const svg of Object.values(renderCharts(makeSummary()))) {
    assertPublicWording(svg);
  }
});

test("CLI：帮助、参数校验、直接运行落盘与导入无副作用", (t) => {
  const dir = tempDir(t);
  const inputPath = path.join(dir, "summary.json");
  fs.writeFileSync(inputPath, `${JSON.stringify(makeSummary(), null, 2)}\n`, "utf8");

  const help = spawnSync(process.execPath, [SCRIPT_PATH, "--help"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--input/);
  assert.match(help.stdout, /--out-dir/);
  assert.match(help.stdout, /cleanup-timing\.light\.svg/);
  assert.equal(help.stderr, "");

  const badOption = spawnSync(process.execPath, [SCRIPT_PATH, "--bogus"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(badOption.status, 1);
  assert.match(badOption.stderr, /未知选项/);

  const outDir = path.join(dir, "out");
  const rendered = spawnSync(
    process.execPath,
    [SCRIPT_PATH, "--input", inputPath, "--out-dir", outDir],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /已生成 6 个图表/);
  assert.deepEqual(fs.readdirSync(outDir).sort(), [...CHART_FILES].sort());
  const expected = renderCharts(makeSummary());
  for (const file of CHART_FILES) {
    assert.equal(fs.readFileSync(path.join(outDir, file), "utf8"), expected[file]);
  }

  const invalidInput = path.join(dir, "invalid.json");
  fs.writeFileSync(invalidInput, "{", "utf8");
  const invalidDir = path.join(dir, "invalid-out");
  const badInput = spawnSync(
    process.execPath,
    [SCRIPT_PATH, "--input", invalidInput, "--out-dir", invalidDir],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(badInput.status, 1);
  assert.match(badInput.stderr, /不是合法 JSON/);
  assert.equal(fs.existsSync(invalidDir), false);

  const oversizedInput = path.join(dir, "oversized.json");
  const oversized = { ...makeSummary(), padding: "x".repeat(MAX_SUMMARY_BYTES + 10) };
  fs.writeFileSync(oversizedInput, JSON.stringify(oversized), "utf8");
  const tooLarge = spawnSync(
    process.execPath,
    [SCRIPT_PATH, "--input", oversizedInput, "--out-dir", path.join(dir, "oversized-out")],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(tooLarge.status, 1);
  assert.match(tooLarge.stderr, /必须小于 20000 字节/);

  // 仅导入纯函数不应触发 CLI 或写入文件。
  const importDir = path.join(dir, "import");
  fs.mkdirSync(importDir);
  const probePath = path.join(importDir, "probe.mjs");
  const scriptUrl = pathToFileURL(SCRIPT_PATH).href;
  fs.writeFileSync(
    probePath,
    [
      `import * as charts from ${JSON.stringify(scriptUrl)};`,
      'if (typeof charts.renderCharts !== "function") throw new Error("missing export");',
      'if (typeof charts.writeCharts !== "function") throw new Error("missing export");',
      'if (typeof charts.validateSummary !== "function") throw new Error("missing export");',
      "// 导入本身不调用 renderCharts/writeCharts，也不应产生任何文件。",
      "",
    ].join("\n"),
    "utf8",
  );
  const imported = spawnSync(process.execPath, [probePath], { cwd: importDir, encoding: "utf8", timeout: 30_000 });
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual(fs.readdirSync(importDir), ["probe.mjs"]);
});

test("真实资产：重新渲染与已提交六图逐字节一致", (t) => {
  const stat = fs.statSync(REAL_SUMMARY_PATH);
  assert.ok(stat.isFile());
  assert.ok(stat.size < MAX_SUMMARY_BYTES, `summary.json 为 ${stat.size} 字节，应小于 20000 字节`);

  const summary = JSON.parse(fs.readFileSync(REAL_SUMMARY_PATH, "utf8"));
  const expected = renderCharts(summary);

  const dir = tempDir(t);
  writeCharts(summary, dir);
  for (const file of CHART_FILES) {
    const committedPath = path.join(REAL_BENCHMARK_DIR, file);
    assert.ok(fs.existsSync(committedPath), `缺少已提交图表 ${file}`);
    const committed = fs.readFileSync(committedPath, "utf8");
    const committedBytes = Buffer.byteLength(committed, "utf8");
    assert.ok(committedBytes >= 8192, `${file} 为 ${committedBytes} 字节，低于 8 KB`);
    assert.ok(committedBytes <= 20480, `${file} 为 ${committedBytes} 字节，超过 20 KB`);
    assert.equal(committed, expected[file], `${file} 与由真实摘要重新渲染的字节不一致`);
    assert.equal(fs.readFileSync(path.join(dir, file), "utf8"), committed);
    assertPublicWording(committed);
  }
});

test("README：性能实测段含三张双主题图、复现来源且无禁用词", () => {
  const readme = fs.readFileSync(README_PATH, "utf8");
  const heading = /^## 性能实测\s*$/m.exec(readme);
  assert.ok(heading, "README 缺少「性能实测」段");

  const start = heading.index;
  const rest = readme.slice(start + heading[0].length);
  const next = /^## /m.exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;
  const intro = section.trimStart().split("\n")[0];
  assert.match(intro, /主基线.*v3\.0\.2.*a44608f/);
  assert.match(intro, /图 3.*v2\.1\.2.*v3\.0\.2/);
  assert.match(section, /git archive "\$harness_sha" scripts\/stress-recycle\.mjs scripts\/lib/);
  assert.match(section, /full --repeat 3 --seed 20261231 --target-ref HEAD/);
  assert.match(section, /target_sha=.*a44608f5eeecc223ffe9e81420f889416f1fbb89/);
  assert.match(section, /harness_sha=.*git rev-parse/);

  const pictures = [...section.matchAll(/<picture>([\s\S]*?)<\/picture>/g)].map((match) => match[1]);
  for (const name of Object.keys(CHART_TITLES)) {
    const light = `assets/benchmark/${name}.light.svg`;
    const dark = `assets/benchmark/${name}.dark.svg`;
    const picture = pictures.find((candidate) => candidate.includes(light) && candidate.includes(dark));
    assert.ok(picture, `性能实测段缺少 ${name} 的双主题 <picture> 引用`);
    assert.ok(picture.includes("prefers-color-scheme: dark"), `${name} 缺少暗色媒体查询`);
    assert.match(picture, /<img\b[^>]*alt="[^"]+"/, `${name} 缺少带描述的 <img>`);
  }

  const lower = section.toLowerCase();
  for (const term of FORBIDDEN_TERMS) {
    assert.ok(!lower.includes(term.toLowerCase()), `性能实测段出现禁用词：${term}`);
  }
  for (const pattern of ABSOLUTE_PATH_PATTERNS) {
    assert.ok(!pattern.test(section), `性能实测段出现绝对路径样式：${pattern}`);
  }
});

test("README：性能实测段位于其他产品截图之后，且不再包含单独的到期自动清理截图", () => {
  const readme = fs.readFileSync(README_PATH, "utf8");
  assert.ok(!readme.includes("assets/screenshot-retention.png"), "README 不应再包含到期自动清理单独截图");

  const perfHeading = readme.indexOf("## 性能实测");
  const trashImage = readme.indexOf("assets/screenshot-trash.png");
  const deleteDialogImage = readme.indexOf("assets/screenshot-delete-dialog.png");
  assert.ok(perfHeading >= 0 && trashImage >= 0 && deleteDialogImage >= 0, "README 缺少预期章节或产品截图");
  const lastProductImage = Math.max(trashImage, deleteDialogImage);
  assert.ok(perfHeading > lastProductImage, "性能实测段应位于其他产品图片之后");
  assert.ok(
    readme.indexOf("assets/benchmark/cleanup-timing.light.svg") > lastProductImage,
    "压测图片应位于其他产品图片之后",
  );
});

test("npm 打包保留发布文档和七个基准资产，排除内部材料", (t) => {
  const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
  const npmCli = process.env.npm_execpath;
  const viaNode = npmCli && path.basename(npmCli) === "npm-cli.js";
  const pack = spawnSync(viaNode ? process.execPath : "npm", viaNode ? [npmCli, ...args] : args, {
    cwd: ROOT_DIR,
    env: { ...process.env, npm_config_cache: tempDir(t) },
    encoding: "utf8",
    shell: !viaNode && process.platform === "win32",
    timeout: 30_000,
  });
  assert.equal(pack.status, 0, pack.error?.message ?? pack.stderr);
  const [archive] = JSON.parse(pack.stdout);
  const files = archive.files.map((file) => file.path);
  const expected = ["summary.json", ...CHART_FILES].map((file) => `assets/benchmark/${file}`).sort();
  assert.deepEqual(files.filter((file) => file.startsWith("assets/benchmark/")).sort(), expected);
  for (const doc of ["docs/DETAIL.md", "docs/BENCHMARK.md"]) assert.ok(files.includes(doc), `打包缺少 ${doc}`);
  assert.deepEqual(files.filter((file) => /^(?:docs\/design|\.benchmark|scripts|test)(?:\/|$)/.test(file)), []);
});

function makeReportInputs() {
  const seed = 20261231;
  const environment = {
    os: "macOS 27.3.0 arm64",
    cpu: "Fixture CPU",
    disk: "Fixture SSD · 4096 B 块",
    node: "v24.22.3",
    zstd: { library: "1.5.7", streamApi: true, multiFrameStream: true, pluginPath: "native" },
  };
  const sizes = [200, 1000, 2000];
  const raw = {
    schemaVersion: 1,
    mode: "full",
    measuredOn: "2027-01-01",
    command: "node scripts/stress-recycle.mjs full --out /private/tmp/local-results --target-ref local/branch",
    recipe: { id: "p3-v1", seed, repeat: 3, probePeriodMs: 50, smallSamples: 2, clearSizes: [20, ...sizes], responseSizes: sizes },
    target: { version: "3.0.2", sha: "a".repeat(40) },
    environment,
    runs: [],
  };
  const history = {
    schemaVersion: 1,
    mode: "history",
    recipe: { id: "p3-history-v1", seed, repeat: 3, probePeriodMs: 100, sizes: [...sizes], warmup: true },
    environment: structuredClone(environment),
    runs: [],
    comparison: { ...structuredClone(RELEASE_TAGS), cases: [] },
  };
  const workload = (size, high = false) => ({
    items: size, sessions: size, inputBytes: size * 5_000_000, driver: "http",
    backgroundSessions: high ? 10_000 : 100, backgroundStorages: high ? 2_000 : 100,
  });
  const passing = (index) => ({
    index, warmup: index === 0, seed, status: "passed",
    checks: { wrongDeletions: 0, targetResidue: 0, sharedImageRetentionPct: 100 },
  });
  for (const scenario of ["clear", "response"]) {
    const response = scenario === "response";
    for (const size of response ? sizes : raw.recipe.clearSizes) {
      for (let index = 0; index <= (size === 20 ? 2 : 3); index += 1) {
        const probes = {};
        if (response) {
          for (const name of ["preview", "cleanupStatus", "state"]) {
            probes[name] = { activeMs: Array(20).fill(13), idleMs: Array(20).fill(6) };
          }
        }
        raw.runs.push({
          ...passing(index), scenario, caseId: response ? `response-${size}-high` : `clear-${size}`,
          workload: workload(size, response), stagesMs: { visible: 10 + index, drain: 100 + index },
          memory: { extraPeakRssBytes: 4096 }, probes,
        });
      }
    }
  }
  for (const size of sizes) {
    for (let index = 0; index <= 3; index += 1) {
      const order = index === 2 ? ["new", "old"] : ["old", "new"];
      for (const side of order) {
        const old = side === "old";
        history.runs.push({
          ...passing(index), ...RELEASE_TAGS[side], caseId: `compare-${size}`, scenario: "compare",
          mode: old ? "per-item" : "batch", side, workload: workload(size),
          stagesMs: { total: (old ? 1_000 : 500) + index, pollPeriodMs: 100 },
        });
      }
    }
    history.comparison.cases.push({
      sessions: size, inputBytes: workload(size).inputBytes,
      oldTotalMs: { n: 3, median: 1002, min: 1001, max: 1003 },
      newTotalMs: { n: 3, median: 502, min: 501, max: 503 },
    });
  }
  return { raw, history };
}

test("公开摘要拒绝失败、缺轮、重复、未测或正确性不通过的 full", () => {
  for (const [change, error] of [
    [(raw) => { raw.mode = "quick"; }, /raw.mode/],
    [(raw) => { raw.runs[0].status = "failed"; }, /clear-20 round 0.*did not pass/],
    [(raw) => { raw.runs.pop(); }, /response-2000-high.*missing rounds/],
    [(raw) => { raw.runs.shift(); }, /clear-20.*missing rounds/],
    [(raw) => { raw.runs[2].index = 1; }, /clear-20 round 1.*duplicate round/],
    [(raw) => { raw.runs[1].stagesMs.visible = null; }, /clear-20 round 1.*stagesMs.visible/],
    [(raw) => { delete raw.runs[1].memory; }, /clear-20 round 1.*memory.extraPeakRssBytes/],
    [(raw) => { raw.runs[1].checks.wrongDeletions = 1; }, /clear-20 round 1.*checks.wrongDeletions/],
    [(raw) => { delete raw.runs[1].checks.sharedImageRetentionPct; }, /clear-20 round 1.*checks.sharedImageRetentionPct/],
    [(raw) => { raw.runs[1].checks.targetResidue = 1; }, /clear-20 round 1.*checks.targetResidue/],
    [(raw) => { raw.runs[1].checks.exclusiveImagesRemaining = 1; }, /clear-20 round 1.*checks.exclusiveImagesRemaining/],
    [(raw) => { raw.runs[1].checks.sentinelsMissing = ["workspace"]; }, /clear-20 round 1.*checks.sentinelsMissing/],
    [(raw) => { raw.correctness = { migration: false }; }, /raw.correctness.migration/],
    [(raw) => { raw.comparison = {}; }, /raw.comparison.*--history/],
  ]) {
    const { raw } = makeReportInputs();
    change(raw);
    assert.throws(() => buildSummary(raw), error);
  }
});

test("仅凭 full 原件生成摘要时仍校验实测日期与环境结构", () => {
  for (const measuredOn of [undefined, 20270101, "2027-1-01", "2027-02-29", "2027-04-31", "2027-13-01"]) {
    const { raw } = makeReportInputs();
    raw.measuredOn = measuredOn;
    assert.throws(() => buildSummary(raw), /raw\.measuredOn.*valid YYYY-MM-DD/);
  }
  for (const [key, invalid] of [
    ["os", undefined], ["cpu", " "], ["disk", 4096], ["node", ""], ["kernelRelease", null],
  ]) {
    const { raw } = makeReportInputs();
    raw.environment[key] = invalid;
    assert.throws(() => buildSummary(raw), new RegExp(`raw\\.environment\\.${key}`));
  }
  for (const [key, invalid] of [
    ["library", undefined], ["library", ""], ["streamApi", "true"],
    ["multiFrameStream", 1], ["pluginPath", "unknown"],
  ]) {
    const { raw } = makeReportInputs();
    raw.environment.zstd[key] = invalid;
    assert.throws(() => buildSummary(raw), /raw\.environment\.zstd/);
  }
  const { raw } = makeReportInputs();
  assert.throws(() => buildSummary({ ...raw, environment: undefined }), /raw\.environment/);
  assert.throws(() => buildSummary({ ...raw, environment: { ...raw.environment, zstd: [] } }), /raw\.environment\.zstd/);

  raw.measuredOn = "2028-02-29";
  raw.environment.zstd = { library: null, streamApi: false, multiFrameStream: false, pluginPath: "fallback" };
  const summary = buildSummary(raw);
  assert.equal(summary.measuredOn, "2028-02-29");
  assert.deepEqual(summary.environment.zstd, raw.environment.zstd);
  assert.deepEqual(summary.comparison.cases, []);
});

test("历史轮次分别校验新旧哨兵字段，允许缺失或空数组", () => {
  const { raw, history } = makeReportInputs();
  assert.deepEqual(buildSummary(raw, history).comparison, history.comparison);

  const { checks } = history.runs[2];
  for (const [key, otherKey] of [["sentinelMissing", "sentinelsMissing"], ["sentinelsMissing", "sentinelMissing"]]) {
    checks[key] = ["workspace"];
    const error = new RegExp(`old, round 1.*checks\\.${key}.*expected no missing sentinels`);
    assert.throws(() => buildSummary(raw, history), error);
    checks[otherKey] = [];
    assert.throws(() => buildSummary(raw, history), error);
    checks[key] = [];
    assert.deepEqual(buildSummary(raw, history).comparison, history.comparison);
    delete checks[key];
    delete checks[otherKey];
  }
});

test("历史对照校验版本、配方、顺序、环境、正确性与配对统计", () => {
  const valid = makeReportInputs();
  assert.deepEqual(buildSummary(valid.raw, valid.history).comparison, valid.history.comparison);
  for (const [change, error] of [
    [(history) => { history.mode = "full"; }, /history.*history-mode/],
    [(history) => { history.comparison.old.version = "2.1.1"; }, /history.comparison.old.*v2.1.2/],
    [(history) => { history.comparison.new.sha = "a".repeat(40); }, /history.comparison.new.*v3.0.2/],
    [(history) => { history.recipe.id = "p3-v1"; }, /history.recipe.id/],
    [(history) => { history.recipe.seed++; }, /history.recipe.seed/],
    [(history) => { history.recipe.sizes[2] = 3000; }, /history.recipe.sizes/],
    [(history) => { history.recipe.repeat = 2; }, /history.recipe.repeat/],
    [(history) => { history.recipe.warmup = false; }, /history.recipe.*warmup/],
    [(history) => { history.recipe.probePeriodMs = 50; }, /history.recipe.probePeriodMs/],
    [(history) => { history.environment.os = "other"; }, /history.environment.os/],
    [(history) => { history.environment.disk = "other"; }, /history.environment.disk/],
    [(history) => { history.environment.node = "v22.15.0"; }, /history.environment.node/],
    [(history) => { history.environment.kernelRelease = "other"; }, /history.environment.kernelRelease/],
    [(history) => { history.environment.zstd.pluginPath = "fallback"; }, /history.environment.zstd/],
    [(history) => { history.runs.pop(); }, /history.runs.*24 paired rounds/],
    [(history) => { [history.runs[4], history.runs[5]] = [history.runs[5], history.runs[4]]; }, /round 2.*out-of-order/],
    [(history) => { history.runs[2].sha = "a".repeat(40); }, /old, round 1.*v2.1.2/],
    [(history) => { history.runs[3].seed++; }, /new, round 1.*seed/],
    [(history) => { history.runs[2].status = "failed"; }, /old, round 1.*did not pass/],
    [(history) => { history.runs[2].checks.targetResidue = 1; }, /old, round 1.*targetResidue/],
    [(history) => { history.runs[3].workload.inputBytes++; }, /new, round 1.*workload/],
    [(history) => { history.comparison.cases[1].newTotalMs.n--; }, /1000 sessions.*newTotalMs/],
    [(history) => { history.comparison.cases[1].oldTotalMs.median++; }, /1000 sessions.*oldTotalMs/],
  ]) {
    const { raw, history } = makeReportInputs();
    change(history);
    assert.throws(() => buildSummary(raw, history), error);
  }

  // Independently valid full recipes still need to match the history seed and repeat.
  const otherSeed = makeReportInputs();
  otherSeed.raw.recipe.seed++;
  for (const run of otherSeed.raw.runs) run.seed++;
  assert.throws(() => buildSummary(otherSeed.raw, otherSeed.history), /history.recipe.seed/);
  const otherRepeat = makeReportInputs();
  otherRepeat.raw.recipe.repeat = 2;
  otherRepeat.raw.runs = otherRepeat.raw.runs.filter((run) => run.index !== 3);
  assert.throws(() => buildSummary(otherRepeat.raw, otherRepeat.history), /history.recipe.repeat/);
});

test("响应聚合按轮、按路分别要求清理和空闲各 20 个有效样本", () => {
  const { raw, history } = makeReportInputs();
  const rounds = raw.runs.filter((run) => run.caseId === "response-200-high" && !run.warmup);
  for (const [i, run] of rounds.entries()) {
    run.probes.preview = { activeMs: Array([1, 58, 1][i]).fill(79), idleMs: Array(20).fill(98) };
    run.probes.cleanupStatus = {
      activeMs: Array(20).fill(55),
      idleMs: [...Array(i === 1 ? 19 : 20).fill(42), null, -1, "42"],
    };
    run.probes.state = { activeMs: Array(20).fill(20 + i), idleMs: Array(20).fill(9 + i) };
  }
  const summary = buildSummary(raw, history);
  const row = summary.responseCases[0];
  assert.deepEqual(row.previewMs, { idleP95: 98, activeP95: 79, idleN: 20, activeN: 58, rounds: 1, activeRoundP95Ms: [79] });
  assert.deepEqual(row.cleanupStatusMs, { idleP95: 42, activeP95: 55, idleN: 40, activeN: 40, rounds: 2, activeRoundP95Ms: [55, 55] });
  assert.deepEqual(row.stateMs, { idleP95: 10, activeP95: 21, idleN: 60, activeN: 60, rounds: 3, activeRoundP95Ms: [20, 21, 22] });
  for (const theme of ["light", "dark"]) {
    const labels = textContents(renderCharts(summary)[`responsiveness.${theme}.svg`]);
    for (const value of [98, 79, 55, 42]) assert.ok(!labels.includes(`${value} ms`));
    for (const value of [10, 21]) assert.ok(labels.includes(`${value} ms`));
  }

  // With no eligible pairs, the aggregate contains no counts or P95 values.
  for (const run of rounds) delete run.probes.preview;
  assert.deepEqual(buildSummary(raw, history).responseCases[0].previewMs,
    { idleP95: null, activeP95: null, idleN: 0, activeN: 0, rounds: 0, activeRoundP95Ms: [] });
});

test("公开复现命令由结构化配方生成，保留可复现选项并剔除私有路径", () => {
  const { raw } = makeReportInputs();
  const privateCommand = raw.command;
  Object.assign(raw.recipe, { cases: ["response"], responseSizes: [200], roundTimeoutMs: 600_000 });
  raw.runs = raw.runs.filter((run) => run.caseId === "response-200-high");
  const summary = buildSummary(raw);
  assert.equal(summary.command,
    "node scripts/stress-recycle.mjs full --repeat 3 --seed 20261231 --target-ref HEAD --cases response --response-sizes 200 --small-samples 2 --round-timeout-ms 600000");
  assert.equal(raw.command, privateCommand);
  assert.equal(summary.environment.os, "Darwin 27.3.0 arm64");
  assert.equal(summary.environment.kernelRelease, "27.3.0");
  assert.equal(raw.environment.os, "macOS 27.3.0 arm64");
});

test("报告 CLI 在临时目录验证输入，失败时既不创建也不覆盖摘要", (t) => {
  const dir = tempDir(t);
  const rawPath = path.join(dir, "raw.json");
  const historyPath = path.join(dir, "history.json");
  const output = path.join(dir, "published", "summary.json");
  const { raw, history } = makeReportInputs();
  const report = (rawInput, historyInput) => {
    fs.writeFileSync(rawPath, JSON.stringify(rawInput));
    fs.writeFileSync(historyPath, JSON.stringify(historyInput));
    return spawnSync(process.execPath,
      [REPORT_SCRIPT_PATH, "report", "--input", rawPath, "--history", historyPath, "--output", output],
      { cwd: dir, encoding: "utf8", timeout: 30_000 });
  };

  const partial = { ...raw, runs: raw.runs.slice(0, -1) };
  const missing = report(partial, history);
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /missing rounds/);
  assert.equal(fs.existsSync(path.dirname(output)), false);

  const success = report(raw, history);
  assert.equal(success.status, 0, success.stderr);
  const published = fs.readFileSync(output, "utf8");
  const summary = JSON.parse(published);
  assert.deepEqual(summary.comparison.cases, history.comparison.cases);
  assert.equal(summary.cases[0].visibleMs.n, 2);
  assert.equal(summary.cases[0].visibleMs.p95, 12);
  assert.equal(summary.cases[0].releaseMs.median, 101.5);
  assert.doesNotMatch(published, /\/private\/tmp\/|local\/branch/);

  const badPair = { ...history, environment: { ...history.environment, cpu: "Other CPU" } };
  const failed = report(raw, badPair);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /history.environment.cpu/);
  assert.equal(fs.readFileSync(output, "utf8"), published);
  assert.deepEqual(fs.readdirSync(path.dirname(output)), ["summary.json"]);
});

test("文件审计只将 ENOENT 视为空，其他读取错误及无效清单一律失败", async (t) => {
  const dir = tempDir(t);
  const missing = path.join(dir, "missing");
  assert.deepEqual(await auditEntries(missing, "items"), []);
  assert.deepEqual(await auditDirectory(missing), []);
  assert.equal(await auditExists(missing), false);

  const manifest = path.join(dir, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify({ items: [{ id: "synthetic" }] }));
  assert.deepEqual(await auditEntries(manifest, "items"), [{ id: "synthetic" }]);
  assert.equal(await auditExists(manifest), true);
  assert.deepEqual(await auditDirectory(dir), ["manifest.json"]);
  await assert.rejects(auditEntries(manifest, "entries"), /expected entries array/);
  fs.writeFileSync(manifest, "{");
  await assert.rejects(auditEntries(manifest, "items"), SyntaxError);
  await assert.rejects(auditDirectory(manifest), { code: "ENOTDIR" });

  t.mock.method(fsp, "readFile", async () => { throw Object.assign(new Error("unreadable"), { code: "EACCES" }); });
  t.mock.method(fsp, "access", async () => { throw Object.assign(new Error("unreadable"), { code: "EIO" }); });
  await assert.rejects(auditEntries(manifest, "items"), { code: "EACCES" });
  await assert.rejects(auditExists(manifest), { code: "EIO" });
});
