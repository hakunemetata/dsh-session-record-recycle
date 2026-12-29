#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DSH_PACKAGE = "@deepseek-ai/dsh";
const PLUGIN_NAME = "dsh-session-record-recycle";
const API_PREFIX = `/${PLUGIN_NAME}/api`;
const PNPM_VERSION = "11.28.5";
const SERVER_START_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 300_000;
const CLEANUP_TIMEOUT_MS = 30_000;
let activeChild = null;
let stoppingSignal = null;

export const SUPPORTED_DSH_VERSIONS = [
  "0.2.2-rc.5",
  "0.3.0-alpha.1",
  "0.3.0-rc.1",
  "0.3.0-rc.2",
  "0.3.0-rc.3",
  "0.3.0-rc.4",
  "0.3.0-rc.5",
];

export function usage() {
  return [
    "Usage: npm run test:compat -- <dsh-version>",
    "",
    "Runs an isolated, real DSH web-server smoke test: install DSH, install",
    "this repository's packed plugin into a fresh profile, then exercise",
    "preview -> move -> restore, batch purge via plan/confirm, retention",
    "settings, legacy /purge, and cleanup of the synthetic session directories.",
    "",
    "Requires Node.js 24.22.3 and pnpm@11.28.5 on PATH.",
    "",
    `Known matrix versions: ${SUPPORTED_DSH_VERSIONS.join(", ")}`,
    "Set DSH_COMPAT_KEEP_TMP=1 to keep the temporary DSH_HOME for debugging.",
  ].join("\n");
}

export function redactSecrets(value) {
  return String(value)
    .replace(/([?&]token=)[^&\s"'<>]+/gi, "$1<redacted>")
    .replace(/(dsh-auth-[A-Za-z0-9_-]+=)[^;\s]+/g, "$1<redacted>");
}

export function findDshWebUrl(output) {
  const plain = String(output).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const match = plain.match(/\bdsh web:\s*(https?:\/\/\S+)/);
  return match ? match[1] : null;
}

export function parseVersionArgument(argv) {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    return { help: true };
  }
  if (argv.length !== 1) {
    throw new Error("请提供且只提供一个 DSH 版本号，例如 0.3.0-rc.5");
  }
  const version = argv[0];
  if (!/^[0-9][0-9A-Za-z.+-]*$/.test(version)) {
    throw new Error(`DSH 版本号格式无效: ${version}`);
  }
  if (!SUPPORTED_DSH_VERSIONS.includes(version)) {
    throw new Error(`不在已列出的兼容矩阵中: ${version}`);
  }
  return { version };
}

function log(message) {
  console.log(`[compat] ${message}`);
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pathExists(target) {
  try {
    await access(target, fsConstants.F_OK);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function readJsonIfExists(target) {
  let text;
  try {
    text = await readFile(target, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(text);
}

function tail(text, length = 4000) {
  return text.length > length ? text.slice(-length) : text;
}

function run(command, args, { cwd, env = process.env, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    activeChild = child;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void stopChild(child).catch(() => {});
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      if (code === 0 && !timedOut) {
        resolve({ stdout, stderr });
        return;
      }
      const reason = timedOut ? `timed out after ${timeoutMs}ms` : `exit ${code ?? signal}`;
      reject(new Error(`${command} ${args.join(" ")}: ${reason}\n${redactSecrets(tail(stderr || stdout))}`));
    });
  });
}

function stopChild(child) {
  return (async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (process.platform === "win32") child.kill("SIGTERM");
      else process.kill(-child.pid, "SIGTERM");
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await Promise.race([exited, delay(3000)]);
    if (child.exitCode === null) {
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error?.code !== "ESRCH") throw error;
      }
      await Promise.race([exited, delay(1000)]);
    }
  })();
}

function makeApi(baseUrl, cookie) {
  return async function api(route, { method = "GET", body } = {}) {
    const headers = { cookie };
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(new URL(`${API_PREFIX}${route}`, baseUrl), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`${method} ${route}: HTTP ${response.status} 返回非 JSON: ${redactSecrets(text.slice(0, 300))}`);
    }
    if (!response.ok || payload?.ok !== true) {
      throw new Error(`${method} ${route}: HTTP ${response.status} ${redactSecrets(JSON.stringify(payload))}`);
    }
    return payload.result;
  };
}

async function waitForDshUrl(child, readLog) {
  return await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("DSH web 在限时内没有打印启动地址"));
    }, SERVER_START_TIMEOUT_MS);
    const checkOutput = () => {
      if (settled) return;
      const found = findDshWebUrl(readLog());
      if (!found) return;
      settled = true;
      clearTimeout(timer);
      resolve(found);
    };
    child.stdout.on("data", checkOutput);
    child.stderr.on("data", checkOutput);
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`DSH web 在打印启动地址前退出 (${code ?? signal})`));
    });
    checkOutput();
  });
}

async function authenticate(tokenUrl) {
  const response = await fetch(tokenUrl, { redirect: "manual" });
  check(
    response.status >= 300 && response.status < 400,
    `token URL 预期返回 3xx，实际 ${response.status}`,
  );
  const setCookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie")].filter(Boolean);
  const authCookie = setCookies.find((value) => value.startsWith("dsh-auth-"));
  check(authCookie, "token URL 的响应没有返回 dsh-auth cookie");
  return authCookie.split(";", 1)[0];
}

// Keep in step with projectKey() in DSH's session-persistence-jsonl package:
// separators collapse to "-", safe path characters stay literal, everything
// else is ~XXXX escaped, and the whole key is wrapped in "--".
export function projectKey(cwd) {
  let readable = "";
  let separatorRun = false;
  for (let index = 0; index < cwd.length; index += 1) {
    const character = cwd[index];
    const code = cwd.charCodeAt(index);
    if (character === "/" || character === "\\" || character === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (character !== "~" && /^[A-Za-z0-9._-]$/.test(character)) {
      readable += character;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

async function createSessionFixture({ runtimeDir, home, workspace, label }) {
  const require = createRequire(path.join(runtimeDir, "package.json"));
  const sessionModule = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-session")).href
  );
  const formatModule = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-session-format-catalog")).href
  );
  const version = sessionModule.SESSION_FORMAT_VERSION;
  const catalog = formatModule.sessionFormatCatalog;
  check(Number.isSafeInteger(version) && version > 0, `无效的 SESSION_FORMAT_VERSION: ${version}`);
  check(typeof catalog?.encodeCurrentHeader === "function", "当前 DSH 没有 sessionFormatCatalog.encodeCurrentHeader");

  const sessionId = `session-${randomUUID()}`;
  const sessionDir = path.join(home, "sessions", projectKey(workspace), sessionId);
  const sessionFile = path.join(sessionDir, `session.v${version}.jsonl.zstd`);
  const header = catalog.encodeCurrentHeader(
    {
      version,
      id: sessionId,
      createdAt: Date.now(),
      cwd: workspace,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: "standard",
    },
    0,
  );
  const zstdOptions = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } };
  // 同一个 zstd frame 只能含 header 一行；DSH 的 JSONL 读取器按 frame 校验。
  const headerFrame = zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`), zstdOptions);
  await mkdir(sessionDir, { recursive: true });
  await writeFile(sessionFile, headerFrame, { mode: 0o600 });
  return { sessionId, sessionDir, sessionFile, version, label };
}

async function waitForCleanup({ api, itemId, dataDir }) {
  const manifestPath = path.join(dataDir, "manifest.json");
  const queuePath = path.join(dataDir, "purge-queue.json");
  const journalPath = path.join(dataDir, "journal.json");
  const trashDir = path.join(dataDir, "trash", itemId);
  const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
  let last;
  while (Date.now() < deadline) {
    const state = await api("/state");
    const manifest = await readJsonIfExists(manifestPath);
    const queue = await readJsonIfExists(queuePath);
    last = {
      totalItems: state.totalItems,
      manifestItems: manifest?.items?.length ?? 0,
      manifestVersion: manifest?.version,
      queueEntries: queue?.entries?.length ?? 0,
      journalExists: await pathExists(journalPath),
      trashExists: await pathExists(trashDir),
    };
    if (last.totalItems === 0 && last.manifestItems === 0 &&
        last.queueEntries === 0 && !last.journalExists && !last.trashExists) {
      return last;
    }
    await delay(100);
  }
  throw new Error(`等待 purge 后台清理超时: ${JSON.stringify(last)}`);
}

async function runSmoke(version) {
  const startedAt = Date.now();
  const tempRoot = await realpath(await mkdtemp(path.join(tmpdir(), "dsh-recycle-compat-")));
  const runtimeDir = path.join(tempRoot, "runtime");
  const home = path.join(tempRoot, "home");
  const userHome = path.join(tempRoot, "user-home");
  const workspace = path.join(tempRoot, "workspace");
  const npmCache = path.join(tempRoot, "npm-cache");
  let server = null;
  let serverLog = "";
  let serverExit = null;

  try {
    await Promise.all([
      mkdir(runtimeDir, { recursive: true }),
      mkdir(home, { recursive: true }),
      mkdir(userHome, { recursive: true }),
      mkdir(workspace, { recursive: true }),
      mkdir(npmCache, { recursive: true }),
    ]);
    await writeFile(path.join(runtimeDir, "package.json"), '{"private":true}\n');

    // Do not let a developer's DSH/npm/pnpm settings point the smoke test at
    // their real profile or store. Keep PATH and ordinary locale variables.
    const commandEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(DSH_|PNPM_|XDG_|ELECTRON_|NODE_OPTIONS$)/.test(key) ||
          /^npm_config_(?!cache$)/i.test(key)) continue;
      commandEnv[key] = value;
    }
    Object.assign(commandEnv, {
      HOME: userHome,
      XDG_CONFIG_HOME: path.join(userHome, ".config"),
      XDG_CACHE_HOME: path.join(userHome, ".cache"),
      XDG_DATA_HOME: path.join(userHome, ".local", "share"),
      npm_config_cache: npmCache,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    });
    log(`DSH ${version} — Node ${process.versions.node}`);
    log("packing plugin tarball");
    const packed = await run("npm", ["pack", "--pack-destination", tempRoot, "--silent"], {
      cwd: REPO_ROOT,
      env: commandEnv,
    });
    const tarballName = packed.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
    check(tarballName, "npm pack 没有返回 tarball 名");
    const tarballPath = path.join(tempRoot, tarballName);
    await access(tarballPath, fsConstants.R_OK);

    log(`installing ${DSH_PACKAGE}@${version}`);
    await run("npm", [
      "install",
      "--prefix",
      runtimeDir,
      "--no-audit",
      "--no-fund",
      "--save-exact",
      `${DSH_PACKAGE}@${version}`,
    ], { cwd: runtimeDir, env: commandEnv, timeoutMs: 600_000 });

    const dshBin = path.join(
      runtimeDir,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "dsh.cmd" : "dsh",
    );
    const dshEnv = {
      ...commandEnv,
      DSH_HOME: home,
      PATH: `${path.join(runtimeDir, "node_modules", ".bin")}${path.delimiter}${process.env.PATH ?? ""}`,
    };

    try {
      const pnpm = await run("pnpm", ["--version"], { env: dshEnv, timeoutMs: 20_000 });
      log(`pnpm ${pnpm.stdout.trim()}`);
    } catch {
      throw new Error(`pnpm 不可用；请先运行 npm install --global pnpm@${PNPM_VERSION}`);
    }

    log("initializing isolated web profile");
    await run(dshBin, ["--profile", "web", "--dump-config"], { cwd: runtimeDir, env: dshEnv });
    log("installing packed plugin into the isolated profile");
    await run(dshBin, ["plugin", "--profile", "web", "add", tarballPath], {
      cwd: runtimeDir,
      env: dshEnv,
    });
    const profile = JSON.parse(await readFile(path.join(home, "profiles", "web", "package.json"), "utf8"));
    check(profile?.dependencies?.[PLUGIN_NAME], "隔离 web profile 的 package.json 没有插件依赖");

    const fixture = await createSessionFixture({
      runtimeDir,
      home,
      workspace,
      label: "dsh compat smoke",
    });
    const fixture2 = await createSessionFixture({
      runtimeDir,
      home,
      workspace,
      label: "dsh compat smoke 2",
    });
    log(`fixtures ${fixture.sessionId}, ${fixture2.sessionId} (format v${fixture.version})`);

    server = spawn(dshBin, ["--profile", "web", "--no-open", "--port", "0"], {
      cwd: runtimeDir,
      env: dshEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChild = server;
    server.stdout.on("data", (chunk) => {
      serverLog += chunk;
    });
    server.stderr.on("data", (chunk) => {
      serverLog += chunk;
    });
    serverExit = new Promise((resolve) => server.once("exit", resolve));
    const tokenUrl = await waitForDshUrl(server, () => serverLog);
    const cookie = await authenticate(tokenUrl);
    const baseUrl = new URL("/", tokenUrl).href;
    const api = makeApi(baseUrl, cookie);

    const page = await fetch(baseUrl, { headers: { cookie } });
    check(page.ok, `隔离 DSH 首页返回 HTTP ${page.status}`);
    check((await page.text()).includes(`${PLUGIN_NAME}/client.js`), "隔离 DSH 首页没有加载插件的 client.js");
    const initialState = await api("/state");
    check(initialState.totalItems === 0 && initialState.trash?.length === 0,
      "隔离 DSH 的初始回收站不是空的");

    log("preview -> move");
    const preview1 = await api("/preview", {
      method: "POST",
      body: { sessionId: fixture.sessionId, sessionLabel: fixture.label },
    });
    check(preview1.canDelete === true, `preview.canDelete=${preview1.canDelete}`);
    check(preview1.blockers?.length === 0, `preview.blockers=${JSON.stringify(preview1.blockers)}`);
    check(preview1.sessionIds?.length === 1 && preview1.sessionIds[0] === fixture.sessionId,
      "preview 没有只列出合成会话");

    const move1 = await api("/move", {
      method: "POST",
      body: { sessionId: fixture.sessionId, token: preview1.token, sessionLabel: fixture.label },
    });
    check(move1.state?.totalItems === 1, `move 后 totalItems=${move1.state?.totalItems}`);
    check(move1.state.trash?.[0]?.id === move1.itemId, "move 后的回收站条目 ID 不一致");
    check(!(await pathExists(fixture.sessionDir)), "move 后原会话目录仍然存在");
    const trashItemDir = path.join(home, "session-recycle", "trash", move1.itemId);
    check(await pathExists(trashItemDir), "move 后回收站条目目录不存在");
    const manifest1 = await readJsonIfExists(path.join(home, "session-recycle", "manifest.json"));
    check(manifest1?.items?.length === 1 && manifest1.items[0].id === move1.itemId,
      "move 后 manifest.json 不正确");

    log("restore");
    const restored = await api("/restore", { method: "POST", body: { id: move1.itemId } });
    check(restored.state?.totalItems === 0, "restore 后 totalItems 非 0");
    check(await pathExists(fixture.sessionDir), "restore 后原会话目录没有恢复");
    check(!(await pathExists(trashItemDir)), "restore 后回收站条目目录仍然存在");

    log("preview -> move -> batch purge");
    const preview2 = await api("/preview", {
      method: "POST",
      body: { sessionId: fixture.sessionId, sessionLabel: fixture.label },
    });
    check(preview2.canDelete === true, "restore 后第二次 preview 不能删除");
    const move2 = await api("/move", {
      method: "POST",
      body: { sessionId: fixture.sessionId, token: preview2.token, sessionLabel: fixture.label },
    });
    const planStart = await api("/purge-batch/plan", {
      method: "POST",
      body: { action: "start", scope: "selected" },
    });
    await api("/purge-batch/plan", {
      method: "POST",
      body: { action: "add", planId: planStart.planId, ids: [move2.itemId] },
    });
    const plan = await api("/purge-batch/plan", {
      method: "POST",
      body: { action: "seal", planId: planStart.planId },
    });
    check(plan.sealed === true && plan.itemCount === 1, "批量删除计划未正确冻结");
    const batch = await api("/purge-batch", {
      method: "POST",
      body: { planId: plan.planId, requestId: "compat-batch-1" },
    });
    check(batch.removedIds?.includes(move2.itemId), "批量删除没有移除合成会话");
    const stateAfterBatch = await api("/state");
    check(stateAfterBatch.totalItems === 0, "批量删除后 totalItems 非 0");
    const manifestAfterBatch = await readJsonIfExists(
      path.join(home, "session-recycle", "manifest.json"),
    );
    check(manifestAfterBatch?.version === 2, `manifest version=${manifestAfterBatch?.version}`);
    await waitForCleanup({
      api,
      itemId: move2.itemId,
      dataDir: path.join(home, "session-recycle"),
    });
    check(!(await pathExists(fixture.sessionDir)), "批量 purge 后原会话目录重新出现");
    check(!(await pathExists(path.join(home, "session-recycle", "journal.json"))), "批量 purge 后 journal 仍存在");

    log("settings + legacy /purge");
    const settingsPreview = await api("/settings/preview", {
      method: "POST",
      body: { retentionDays: 7 },
    });
    check(typeof settingsPreview.existingCount === "number", "settings preview 缺少 existingCount");
    const settings = await api("/settings", {
      method: "POST",
      body: { retentionDays: 7, applyToExisting: false },
    });
    check(settings.retention?.retentionDays === 7 && settings.retention?.enabled === true,
      "保留期设置未生效");
    const preview3 = await api("/preview", {
      method: "POST",
      body: { sessionId: fixture2.sessionId, sessionLabel: fixture2.label },
    });
    check(preview3.canDelete === true, "第二个合成会话不能删除");
    const move3 = await api("/move", {
      method: "POST",
      body: { sessionId: fixture2.sessionId, token: preview3.token, sessionLabel: fixture2.label },
    });
    check(typeof move3.state?.trash?.[0]?.expiresAt === "string", "保留期条目缺少 expiresAt");
    const legacyPurged = await api("/purge", {
      method: "POST",
      body: { id: move3.itemId },
    });
    check(legacyPurged.cleanupPending === true && legacyPurged.state?.totalItems === 0,
      "旧版 /purge 兼容响应不正确");
    const legacyState = legacyPurged.state ?? (await api("/state"));
    check(legacyState.totalItems === 0, "旧版 /purge 后 totalItems 非 0");
    await waitForCleanup({
      api,
      itemId: move3.itemId,
      dataDir: path.join(home, "session-recycle"),
    });
    check(!(await pathExists(fixture2.sessionDir)), "旧版 /purge 后原会话目录重新出现");
    check(!(await pathExists(path.join(home, "session-recycle", "journal.json"))), "旧版 purge 后 journal 仍存在");

    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    log(`PASS DSH ${version} — real install/load, restore, batch purge, retention settings, legacy purge (${seconds}s)`);
  } catch (error) {
    console.error(`[compat] FAIL DSH ${version}: ${redactSecrets(error?.stack ?? String(error))}`);
    if (serverLog) console.error(`[compat] dsh web output (tail):\n${redactSecrets(tail(serverLog))}`);
    throw error;
  } finally {
    if (server) {
      await stopChild(server).catch(() => {});
      if (serverExit) await Promise.race([serverExit, delay(500)]);
      if (activeChild === server) activeChild = null;
    }
    if (process.env.DSH_COMPAT_KEEP_TMP === "1") {
      console.error(`[compat] kept ${tempRoot}`);
    } else {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }
}

async function main() {
  if (process.platform === "win32") {
    console.error("[compat] test:compat 目前只支持 macOS/Linux（依赖 POSIX 进程组）");
    process.exitCode = 2;
    return;
  }
  const onSignal = (signal) => {
    stoppingSignal = signal;
    if (activeChild) void stopChild(activeChild).catch(() => {});
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let parsed;
  try {
    parsed = parseVersionArgument(process.argv.slice(2));
  } catch (error) {
    console.error(`[compat] ${error.message}`);
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  if (parsed.help) {
    console.log(usage());
    return;
  }
  try {
    await runSmoke(parsed.version);
  } catch {
    process.exitCode = stoppingSignal ? (stoppingSignal === "SIGINT" ? 130 : 143) : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

const directInvocation = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (directInvocation) await main();
