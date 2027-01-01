#!/usr/bin/env node
// Historical version comparison: v2.1.2 (per-item purge) vs v3.0.2 (batch purge).
// Both sides are extracted from local git objects with `git archive`, use the
// same synthetic fixture recipe, and alternate run order per round.

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { environmentInfo } from "./lib/benchmark-env.mjs";
import { createFixture, sleep } from "./lib/stress-fixtures.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(scriptPath);
const projectRoot = path.resolve(scriptDir, "..");
const externalHost = path.join(scriptDir, "lib", "stress-host-external.mjs");
const API_PREFIX = "/dsh-session-record-recycle/api";
const MB5 = 5_000_000;
const POLL_MS = 100;
const activeChildren = new Set();
const activeRoots = new Set();
const SOURCE_TAGS = {
  old: { ref: "v2.1.2", version: "2.1.2", sha: "ba94160f3da0a77e27692624911fbd4272ddfa05" },
  new: { ref: "v3.0.2", version: "3.0.2", sha: "0799b5a68defce31bc9763877b635c9ee26c3e14" },
};

function usage() {
  return [
    "usage: node scripts/stress-history.mjs [--repeat N] [--seed N] [--sizes 200,1000,2000]",
    "       [--round-timeout-ms N] [--out <dir>] [--no-warmup]",
  ].join("\n");
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-warmup") {
      flags["no-warmup"] = true;
      continue;
    }
    if (!arg.startsWith("--")) throw new Error(`unknown argument: ${arg}`);
    const key = arg.slice(2);
    if (key === "help") {
      flags.help = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`missing value for --${key}`);
    flags[key] = value;
    i += 1;
  }
  return flags;
}

function intFlag(value, fallback, name, min = 1) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) throw new Error(`--${name} must be an integer >= ${min}`);
  return parsed;
}

function parseSizes(value) {
  if (value === undefined) return [200, 1000, 2000];
  const list = value.split(",").map((part) => Number(part.trim()));
  if (list.length === 0 || list.some((n) => !Number.isInteger(n) || n < 1)) {
    throw new Error("--sizes must be comma-separated positive integers");
  }
  return list;
}

async function realTmpBase() {
  return fsp.realpath(os.tmpdir());
}

async function removeRoot(root) {
  const base = await realTmpBase();
  const relative = path.relative(base, root);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`refusing to remove non-temp root: ${root}`);
  }
  if (!path.basename(root).startsWith("dsh-recycle-stress-")) {
    throw new Error(`refusing to remove unregistered temp root: ${root}`);
  }
  await fsp.rm(root, { recursive: true, force: true });
  activeRoots.delete(root);
}

async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function requestJson(port, route, options = {}) {
  const { method = "GET", body, agent, timeoutMs = 120_000 } = options;
  const data = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
  const sentAt = performance.now();
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: `${API_PREFIX}${route}`,
        method,
        agent,
        timeout: timeoutMs,
        headers: data ? { "content-type": "application/json", "content-length": data.length } : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const endAt = performance.now();
          let json = null;
          let parseError = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch (error) {
            parseError = error;
          }
          resolve({ status: res.statusCode, json, parseError, startedAt: sentAt, endAt, ms: endAt - sentAt });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`request timeout: ${method} ${route}`)));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function extractTag(spec, tmpBase) {
  const resolved = execFileSync("git", ["rev-parse", "--verify", `${spec.ref}^{commit}`], {
    cwd: projectRoot,
    encoding: "utf8",
  }).trim();
  if (resolved !== spec.sha) {
    throw new Error(`${spec.ref} resolved to ${resolved}, expected ${spec.sha}`);
  }
  const pkg = JSON.parse(execFileSync("git", ["show", `${spec.sha}:package.json`], {
    cwd: projectRoot,
    encoding: "utf8",
  }));
  if (pkg.version !== spec.version) {
    throw new Error(`${spec.ref} package version ${pkg.version} != ${spec.version}`);
  }
  const root = await fsp.mkdtemp(path.join(tmpBase, "dsh-recycle-stress-src-"));
  activeRoots.add(root);
  const tarPath = path.join(root, ".source.tar");
  const archive = execFileSync("git", ["archive", "--format=tar", spec.sha], {
    cwd: projectRoot,
    maxBuffer: 128 * 1024 * 1024,
  });
  await fsp.writeFile(tarPath, archive);
  execFileSync("tar", ["-xf", tarPath, "-C", root]);
  await fsp.rm(tarPath, { force: true });
  await fsp.access(path.join(root, "index.js"));
  await fsp.access(path.join(root, "lib", "service.js"));
  return { ...spec, root };
}

async function auditFixture(fixture, side) {
  const manifestAfter = JSON.parse(await fsp.readFile(fixture.manifestPath, "utf8").catch(() => "{\"items\":[]}"));
  const queueName = side === "old" ? "cleanup-backlog.json" : "purge-queue.json";
  const queueAfter = JSON.parse(
    await fsp.readFile(path.join(fixture.recycleDir, queueName), "utf8").catch(() => "{\"entries\":[]}"),
  );
  const journalExists = await fsp.access(path.join(fixture.recycleDir, "journal.json"))
    .then(() => true)
    .catch(() => false);
  const targetExists = await Promise.all(
    fixture.targetItems.map((target) => fsp.access(target.itemDir).then(() => true).catch(() => false)),
  );
  const targetDirsRemaining = targetExists.filter(Boolean).length;
  let exclusiveRemaining = 0;
  for (const image of fixture.exclusiveImages) {
    if (image.itemIndex === null) continue;
    if (await fsp.access(image.objectPath).then(() => true).catch(() => false)) exclusiveRemaining += 1;
  }
  let cacheRemaining = 0;
  for (let i = 0; i < Math.min(20, fixture.items); i += 1) {
    const cacheFile = path.join(fixture.cacheDir, `${fixture.targetItems[i].sessionId}.json`);
    if (await fsp.access(cacheFile).then(() => true).catch(() => false)) cacheRemaining += 1;
  }
  const sharedExists = await fsp.access(fixture.sharedImage.objectPath).then(() => true).catch(() => false);
  const orphanExists = await fsp.access(fixture.orphanImage.objectPath).then(() => true).catch(() => false);
  const sentinelMissing = [];
  for (const [name, filePath] of Object.entries(fixture.sentinels)) {
    if (!(await fsp.access(filePath).then(() => true).catch(() => false))) sentinelMissing.push(name);
  }
  let liveLogsMissing = 0;
  for (const logPath of fixture.liveLogSamplePaths) {
    if (!(await fsp.access(logPath).then(() => true).catch(() => false))) liveLogsMissing += 1;
  }
  const liveDirsAlive = (await fsp.readdir(path.join(fixture.sessionRoot, "background")).catch(() => [])).length;
  let storagesAlive = 0;
  if (fixture.backgroundStorages > 0) {
    storagesAlive = (await fsp.readdir(fixture.storageDir).catch(() => []))
      .filter((name) => name.endsWith(".json")).length;
  }
  const wrongDeletions = (!sharedExists ? 1 : 0) + (!orphanExists ? 1 : 0) + sentinelMissing.length +
    liveLogsMissing + (liveDirsAlive !== fixture.backgroundSessions ? 1 : 0) +
    (fixture.backgroundStorages > 0 && storagesAlive !== fixture.backgroundStorages ? 1 : 0);
  const targetResidue = targetDirsRemaining + (manifestAfter.items?.length ?? 0) +
    (queueAfter.entries?.length ?? 0) + (journalExists ? 1 : 0);
  return {
    wrongDeletions,
    sharedImageRetentionPct: sharedExists ? 100 : 0,
    targetResidue,
    targetDirsRemaining,
    exclusiveImagesRemaining: exclusiveRemaining,
    projectionCacheRemaining: cacheRemaining,
    sentinelMissing,
    liveSessionsExpected: fixture.backgroundSessions,
    liveSessionsAlive: liveDirsAlive,
    storagesExpected: fixture.backgroundStorages,
    storagesAlive,
    manifestRemaining: manifestAfter.items?.length ?? 0,
    queueRemaining: queueAfter.entries?.length ?? 0,
    journalRemaining: journalExists ? 1 : 0,
  };
}

function childEnv(fixture) {
  const home = fixture.home;
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: fixture.tmp,
    TMP: fixture.tmp,
    TEMP: fixture.tmp,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    DSH_HOME: fixture.dshHome,
    LANG: process.env.LANG ?? "en_US.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "en_US.UTF-8",
  };
}

async function runCompareRound(job, ctx) {
  const base = await realTmpBase();
  const root = await fsp.mkdtemp(path.join(base, "dsh-recycle-stress-"));
  activeRoots.add(root);
  const startedAt = performance.now();
  let fixture = null;
  let child = null;
  let agent = null;
  let stderr = "";
  const failures = [];
  let side = job.side;
  let moduleInfo = ctx.modules[side];
  let mode = side === "old" ? "per-item" : "batch";

  try {
    fixture = await createFixture({
      root,
      seed: ctx.seed,
      scenario: "clear",
      items: job.size,
      bytesPerSession: MB5,
      backgroundSessions: 100,
      backgroundStorages: 100,
      exclusiveImages: Math.min(100, job.size),
      probeSessionId: "bench-live-0",
    });
    if (side === "old") {
      // v2.1.2 reads manifest v1 (no revision field).
      const manifest = JSON.parse(await fsp.readFile(fixture.manifestPath, "utf8"));
      manifest.version = 1;
      delete manifest.revision;
      await fsp.writeFile(fixture.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    }

    const configPath = path.join(root, "host-config.json");
    await fsp.writeFile(
      configPath,
      JSON.stringify({
        moduleRoot: moduleInfo.root,
        dshHome: fixture.dshHome,
        sessionRoot: fixture.sessionRoot,
        snapshot: fixture.probeSnapshot,
      }),
      "utf8",
    );

    let readyResolve;
    let exitResolve;
    const readyPromise = new Promise((resolve) => { readyResolve = resolve; });
    const exitPromise = new Promise((resolve) => { exitResolve = resolve; });
    child = spawn(process.execPath, [externalHost, configPath], {
      cwd: projectRoot,
      env: childEnv(fixture),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    activeChildren.add(child);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-30_000);
    });
    child.on("message", (message) => {
      if (message?.type === "ready") readyResolve(message.port);
    });
    child.on("exit", (code, signal) => exitResolve({ code, signal }));
    const port = await withTimeout(readyPromise, 30_000, "external host ready");
    agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    const stateBefore = await withTimeout(
      requestJson(port, "/state", { agent, timeoutMs: 120_000 }),
      120_000,
      "initial /state",
    );
    if (stateBefore.status !== 200 || stateBefore.json?.ok !== true) {
      throw new Error(`initial /state failed: ${stateBefore.status}`);
    }
    if (stateBefore.json.result.totalItems !== job.size) {
      throw new Error(`initial items=${stateBefore.json.result.totalItems}, expected ${job.size}`);
    }
    const expectedIds = new Set(fixture.manifestItemIds);
    const listedIds = (stateBefore.json.result.trash ?? []).map((item) => item.id);
    if (listedIds.length !== job.size || listedIds.some((id) => !expectedIds.has(id))) {
      throw new Error("pre-fetched trash list does not match fixture targets");
    }

    let planId = null;
    if (side === "new") {
      const plan = await withTimeout(
        requestJson(port, "/purge-batch/plan", {
          method: "POST",
          body: { action: "start", scope: "all" },
          agent,
          timeoutMs: 120_000,
        }),
        120_000,
        "plan request",
      );
      if (plan.status !== 200 || plan.json?.ok !== true || plan.json.result?.itemCount !== job.size) {
        throw new Error(`plan failed: ${plan.status} ${JSON.stringify(plan.json?.result)?.slice(0, 200)}`);
      }
      planId = plan.json.result.planId;
    }

    // t0: old = first per-item confirmation; new = batch confirmation request.
    const t0 = performance.now();
    let visibleMs = null;
    let purgeResponses = 0;
    if (side === "old") {
      for (const target of fixture.targetItems) {
        const result = await requestJson(port, "/purge", {
          method: "POST",
          body: { id: target.itemId },
          agent,
          timeoutMs: 300_000,
        });
        if (result.status !== 200 || result.json?.ok !== true) {
          throw new Error(`old /purge failed at ${target.itemId}: ${result.status} ${JSON.stringify(result.json)?.slice(0, 200)}`);
        }
        purgeResponses += 1;
      }
    } else {
      const requestId = `stress-history-${randomUUID()}`;
      const confirm = await requestJson(port, "/purge-batch", {
        method: "POST",
        body: { planId, requestId },
        agent,
        timeoutMs: 300_000,
      });
      if (confirm.status !== 200 || confirm.json?.ok !== true) {
        throw new Error(`new /purge-batch failed: ${confirm.status} ${JSON.stringify(confirm.json)?.slice(0, 200)}`);
      }
      visibleMs = confirm.endAt - t0;
      const removed = Array.isArray(confirm.json.result?.removedIds) ? confirm.json.result.removedIds : [];
      const removedSet = new Set(removed);
      if (removedSet.size !== expectedIds.size || [...expectedIds].some((id) => !removedSet.has(id))) {
        throw new Error("new /purge-batch removedIds mismatch");
      }
    }

    // Both sides: fixed 100ms observation of /state until cleanup is complete.
    let nextSlot = performance.now();
    let doneAt = null;
    let lastCleanupStatus = null;
    let polls = 0;
    const deadline = performance.now() + ctx.roundTimeoutMs;
    while (performance.now() < deadline) {
      const now = performance.now();
      if (now < nextSlot) {
        await sleep(Math.min(nextSlot - now, 10));
        continue;
      }
      nextSlot += POLL_MS;
      polls += 1;
      let result;
      try {
        result = await requestJson(port, "/state", { agent, timeoutMs: 180_000 });
      } catch (error) {
        failures.push(`/state poll failed: ${error?.message ?? error}`);
        break;
      }
      if (result.status === 200 && result.json?.ok === true) {
        const state = result.json.result;
        lastCleanupStatus = state.cleanup?.status ?? null;
        if (state.totalItems === 0 && (lastCleanupStatus === "complete" || lastCleanupStatus === "idle")) {
          doneAt = performance.now();
          break;
        }
        if (lastCleanupStatus === "unavailable" || lastCleanupStatus === "needs-attention") {
          failures.push(`cleanup status=${lastCleanupStatus}`);
          break;
        }
      }
      void now;
    }
    if (doneAt === null) {
      failures.push(`cleanup did not complete within timeout (last status=${lastCleanupStatus})`);
      doneAt = performance.now();
    }
    const totalMs = doneAt - t0;
    const audit = await auditFixture(fixture, side);
    if (audit.wrongDeletions > 0) failures.push(`wrongDeletions=${audit.wrongDeletions}`);
    if (audit.targetResidue > 0) failures.push(`targetResidue=${audit.targetResidue}`);
    if (audit.exclusiveImagesRemaining > 0) failures.push(`exclusiveImagesRemaining=${audit.exclusiveImagesRemaining}`);
    if (audit.projectionCacheRemaining > 0) failures.push(`projectionCacheRemaining=${audit.projectionCacheRemaining}`);
    if (audit.sentinelMissing.length > 0) failures.push(`sentinelMissing=${audit.sentinelMissing.join(",")}`);

    child.send({ type: "finish" });
    const exit = await withTimeout(exitPromise, 15_000, "external host exit").catch(() => ({ code: null, signal: null }));
    activeChildren.delete(child);
    if (exit.code !== 0 && failures.length === 0) failures.push(`external host exit code=${exit.code}`);

    return {
      caseId: `compare-${job.size}`,
      scenario: "compare",
      side,
      version: moduleInfo.version,
      sha: moduleInfo.sha,
      mode,
      index: job.roundIndex,
      warmup: job.warmup === true,
      seed: ctx.seed,
      status: failures.length === 0 ? "passed" : "failed",
      ...(failures.length > 0 ? { failures } : {}),
      workload: {
        items: job.size,
        sessions: job.size,
        inputBytes: fixture.inputBytes,
        backgroundSessions: fixture.backgroundSessions,
        backgroundStorages: fixture.backgroundStorages,
        driver: "http",
      },
      stagesMs: {
        visible: visibleMs === null ? null : Number(visibleMs.toFixed(2)),
        total: Number(totalMs.toFixed(2)),
        pollPeriodMs: POLL_MS,
        polls,
      },
      purgeResponses,
      checks: audit,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  } catch (error) {
    if (stderr) failures.push(`stderr: ${stderr.slice(-1500)}`);
    return {
      caseId: `compare-${job.size}`,
      scenario: "compare",
      side,
      version: moduleInfo?.version ?? null,
      sha: moduleInfo?.sha ?? null,
      mode,
      index: job.roundIndex,
      warmup: job.warmup === true,
      seed: ctx.seed,
      status: "failed",
      failures: [...failures, `harness error: ${error?.message ?? String(error)}`],
      workload: { items: job.size, sessions: job.size, inputBytes: fixture?.inputBytes ?? null },
      stagesMs: { visible: null, total: null, pollPeriodMs: POLL_MS, polls: 0 },
      purgeResponses: 0,
      checks: null,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  } finally {
    if (child && child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      await sleep(100);
      if (child.exitCode === null) {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }
    if (child) activeChildren.delete(child);
    agent?.destroy();
    await sleep(50);
    await removeRoot(root).catch(() => {});
  }
}

function statSummary(values) {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    n: sorted.length,
    median: Number(median.toFixed(2)),
    min: Number(sorted[0].toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  if (flags.help) {
    console.log(usage());
    return 0;
  }
  const repeat = intFlag(flags.repeat, 3, "repeat", 1);
  const seed = intFlag(flags.seed, 20261231, "seed", 0);
  const sizes = parseSizes(flags.sizes);
  const roundTimeoutMs = intFlag(flags["round-timeout-ms"], 1_200_000, "round-timeout-ms", 1);
  const warmup = flags["no-warmup"] !== true;
  const baseOut = path.resolve(projectRoot, flags.out ?? ".benchmark");
  const runId = `history-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const outDir = path.join(baseOut, runId);
  await fsp.mkdir(outDir, { recursive: true });

  const tmpBase = await realTmpBase();
  const modules = {
    old: await extractTag(SOURCE_TAGS.old, tmpBase),
    new: await extractTag(SOURCE_TAGS.new, tmpBase),
  };
  console.log(`history run ${runId}: old=${modules.old.version}@${modules.old.sha} new=${modules.new.version}@${modules.new.sha} sizes=${sizes.join(",")} repeat=${repeat}`);

  const raw = {
    schemaVersion: 1,
    mode: "history",
    measuredOn: new Date().toISOString().slice(0, 10),
    command: `node scripts/stress-history.mjs ${process.argv.slice(2).join(" ")}`,
    recipe: { id: "p3-history-v1", seed, repeat, probePeriodMs: POLL_MS, sizes, warmup },
    target: {
      version: JSON.parse(await fsp.readFile(path.join(projectRoot, "package.json"), "utf8")).version,
      sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8" }).trim(),
    },
    environment: await environmentInfo(),
    runs: [],
    comparison: null,
  };
  const ctx = { seed, roundTimeoutMs, modules };

  try {
    const jobs = [];
    for (const size of sizes) {
      if (warmup) {
        jobs.push({ size, side: "old", warmup: true, roundIndex: 0 });
        jobs.push({ size, side: "new", warmup: true, roundIndex: 0 });
      }
      for (let r = 1; r <= repeat; r += 1) {
        const order = r % 2 === 1 ? ["old", "new"] : ["new", "old"];
        for (const side of order) jobs.push({ size, side, warmup: false, roundIndex: r });
      }
    }
    for (let i = 0; i < jobs.length; i += 1) {
      const job = jobs[i];
      const run = await runCompareRound(job, ctx);
      raw.runs.push(run);
      const label = `${job.side} ${job.size}${job.warmup ? " warmup" : ` round ${job.roundIndex}`}`;
      console.log(`[${i + 1}/${jobs.length}] ${label}: ${run.status} total=${run.stagesMs.total ?? "-"}ms visible=${run.stagesMs.visible ?? "-"}ms (${run.durationMs}ms)`);
      await fsp.writeFile(path.join(outDir, "history.json"), `${JSON.stringify(raw, null, 2)}\n`, "utf8");
      if (run.status !== "passed") {
        throw new Error(`${label} failed: ${(run.failures ?? []).join("; ")}`);
      }
    }
    const cases = [];
    for (const size of sizes) {
      const formal = raw.runs.filter((run) => run.status === "passed" && run.warmup === false && run.workload?.sessions === size);
      const oldRuns = formal.filter((run) => run.side === "old");
      const newRuns = formal.filter((run) => run.side === "new");
      if (oldRuns.length === 0 || newRuns.length === 0) continue;
      cases.push({
        sessions: size,
        inputBytes: oldRuns[0].workload.inputBytes,
        oldTotalMs: statSummary(oldRuns.map((run) => run.stagesMs.total)),
        newTotalMs: statSummary(newRuns.map((run) => run.stagesMs.total)),
      });
    }
    raw.comparison = {
      old: { version: modules.old.version, sha: modules.old.sha },
      new: { version: modules.new.version, sha: modules.new.sha },
      cases,
    };
    await fsp.writeFile(path.join(outDir, "history.json"), `${JSON.stringify(raw, null, 2)}\n`, "utf8");
    await fsp.writeFile(
      path.join(outDir, "receipt.json"),
      `${JSON.stringify({
        schemaVersion: 1,
        mode: "history",
        recipeId: raw.recipe.id,
        seed,
        repeat,
        sizes,
        environment: raw.environment,
        comparison: raw.comparison,
        passed: raw.runs.filter((run) => run.status === "passed").length,
        failed: raw.runs.filter((run) => run.status !== "passed").length,
      }, null, 2)}\n`,
      "utf8",
    );
    console.log(`history written: ${path.join(outDir, "history.json")}`);
    return 0;
  } finally {
    for (const root of [...activeRoots]) await removeRoot(root).catch(() => {});
    for (const child of [...activeChildren]) {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }
  }
}

process.on("SIGINT", async () => {
  for (const child of activeChildren) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }
  for (const root of [...activeRoots]) await removeRoot(root).catch(() => {});
  process.exit(130);
});
process.on("SIGTERM", async () => {
  for (const child of activeChildren) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }
  for (const root of [...activeRoots]) await removeRoot(root).catch(() => {});
  process.exit(143);
});

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(scriptPath);
if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exitCode = 1;
  });
}
