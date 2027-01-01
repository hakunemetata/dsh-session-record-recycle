import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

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
    onSeries: "#FFFFFF",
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
    onSeries: "#13181E",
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

function textEntries(svg) {
  const entries = [];
  const pattern = /<text\b([^>]*)>([^<]*)<\/text>/g;
  for (const match of svg.matchAll(pattern)) {
    const attrs = {};
    for (const attr of match[1].matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) attrs[attr[1]] = attr[2];
    entries.push({ attrs, text: match[2] });
  }
  return entries;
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
  assert.ok(texts.includes("展示取整，判定用原始精度。"));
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

test("真实资产：重新渲染与已提交六图逐字节一致（若已生成）", (t) => {
  if (!fs.existsSync(REAL_SUMMARY_PATH)) {
    return t.skip("assets/benchmark/summary.json 尚未生成，跳过真实资产守卫");
  }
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

test("README：性能实测段含三张双主题图引用且无禁用词（若存在）", (t) => {
  if (!fs.existsSync(README_PATH)) return t.skip("README.md 不存在");
  const readme = fs.readFileSync(README_PATH, "utf8");
  const heading = /^## 性能实测\s*$/m.exec(readme);
  if (!heading) return t.skip("README 尚未包含「性能实测」段，跳过图示与用词守卫");

  const start = heading.index;
  const rest = readme.slice(start + heading[0].length);
  const next = /^## /m.exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;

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
