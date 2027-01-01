#!/usr/bin/env node
// P3 stress-test harness (baseline-first implementation).
// Usage:
//   node scripts/stress-recycle.mjs quick
//   node scripts/stress-recycle.mjs full --repeat 3 --seed 20261231 --target-ref <SHA>
//   node scripts/stress-recycle.mjs report --input .benchmark/<run>/raw.json --output assets/benchmark/summary.json
//
// All fixtures are synthetic and isolated in temporary directories. No real
// DSH profile or user session data is read or modified.

import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { buildSummary } from "./lib/benchmark-report.mjs";
import { createFixture, sleep } from "./lib/stress-fixtures.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(scriptPath);
const projectRoot = path.resolve(scriptDir, "..");
const hostScript = path.join(scriptDir, "lib", "stress-host.mjs");
const API_PREFIX = "/dsh-session-record-recycle/api";
const PROBE_PERIOD_MS = 50;
const MB5 = 5_000_000;
const CLEAR_SIZES = [20, 200, 1000, 2000];
const RESPONSE_SIZES = [200, 1000, 2000];
const activeChildren = new Set();
const activeRoots = new Set();

function usage() {
  return [
    "usage:",
    "  node scripts/stress-recycle.mjs quick [--out <dir>]",
    "  node scripts/stress-recycle.mjs full [--repeat N] [--seed N] [--target-ref REF] [--cases clear,response]",
    "       [--clear-sizes 20,200,1000,2000] [--response-sizes 200,1000,2000] [--small-samples N]",
    "       [--out <dir>] [--round-timeout-ms N]",
    "  node scripts/stress-recycle.mjs report [--input raw.json] [--history history.json] [--output summary.json]",
  ].join("\n");
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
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

function parseSizeList(value, fallback) {
  if (value === undefined) return fallback;
  const list = value.split(",").map((part) => Number(part.trim()));
  if (list.length === 0 || list.some((n) => !Number.isInteger(n) || n < 1)) {
    throw new Error("sizes must be comma-separated positive integers");
  }
  return list;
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

function requestJson(port, route, options = {}) {
  const {
    method = "GET",
    body,
    agent,
    timeoutMs = 60_000,
  } = options;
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
        headers: data
          ? { "content-type": "application/json", "content-length": data.length }
          : {},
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
          resolve({
            status: res.statusCode,
            json,
            parseError,
            startedAt: sentAt,
            endAt,
            ms: endAt - sentAt,
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`request timeout: ${method} ${route}`)));
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

function probePlanFor(scenario) {
  if (scenario !== "response") return [];
  return [
    { name: "preview", method: "POST", route: "/preview", body: { sessionId: "bench-live-0" } },
    { name: "cleanupStatus", method: "GET", route: "/cleanup-status" },
    { name: "state", method: "GET", route: "/state" },
  ];
}

function collectSamples(probeState, armAt, t0, tDrain) {
  const samples = probeState.samples.map((sample) => ({
    plannedRel: Number((sample.plannedAt - t0).toFixed(2)),
    sentRel: Number((sample.sentAt - t0).toFixed(2)),
    endRel: Number((sample.endAt - t0).toFixed(2)),
    ms: sample.ms === null || sample.ms === undefined ? null : Number(sample.ms.toFixed(2)),
    ok: sample.ok === true,
    status: sample.status ?? null,
    ...(sample.error ? { error: sample.error } : {}),
  }));
  const idleMs = [];
  const activeMs = [];
  const idleAfterMs = [];
  for (const sample of probeState.samples) {
    if (!sample.ok || sample.ms === null) continue;
    if (sample.plannedAt >= armAt && sample.plannedAt < t0) idleMs.push(Number(sample.ms.toFixed(2)));
    else if (sample.plannedAt >= t0 && sample.plannedAt <= tDrain) activeMs.push(Number(sample.ms.toFixed(2)));
    else if (sample.plannedAt > tDrain + 100) idleAfterMs.push(Number(sample.ms.toFixed(2)));
  }
  return {
    idleMs,
    activeMs,
    idleAfterMs,
    missed: probeState.missed,
    errors: probeState.errors,
    samples,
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

async function runRound(job, context) {
  const base = await realTmpBase();
  const root = await fsp.mkdtemp(path.join(base, "dsh-recycle-stress-"));
  activeRoots.add(root);
  const startedAt = performance.now();
  let fixture = null;
  let child = null;
  let port = null;
  let controlAgent = null;
  let stderr = "";
  let rawCompileError = null;
  let probeStop = false;

  const probeAgents = {};
  const probeState = {};
  const probeLoops = [];
  const failures = [];
  const expectedTargetIds = () => new Set(fixture.manifestItemIds);
  const roundTimeoutMs = job.timeoutMs ?? context.roundTimeoutMs;

  try {
    const scenario = job.scenario;
    const size = job.size;
    const backgroundSessions = scenario === "response" ? 10_000 : 100;
    const backgroundStorages = scenario === "response" ? 2_000 : 100;
    fixture = await createFixture({
      root,
      seed: context.seed,
      scenario,
      items: size,
      bytesPerSession: job.bytesPerSession ?? MB5,
      backgroundSessions,
      backgroundStorages,
      exclusiveImages: Math.min(100, size),
      probeSessionId: "bench-live-0",
    });

    const configPath = path.join(root, "host-config.json");
    await fsp.writeFile(
      configPath,
      JSON.stringify({
        dshHome: fixture.dshHome,
        sessionRoot: fixture.sessionRoot,
        snapshot: fixture.probeSnapshot,
      }),
      "utf8",
    );

    let readyResolve;
    let drainResolve;
    let finalResolve;
    let exitResolve;
    const readyPromise = new Promise((resolve) => { readyResolve = resolve; });
    const drainPromise = new Promise((resolve) => { drainResolve = resolve; });
    const finalPromise = new Promise((resolve) => { finalResolve = resolve; });
    const exitPromise = new Promise((resolve) => { exitResolve = resolve; });
    const steps = [];

    child = spawn(process.execPath, [hostScript, configPath], {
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
      if (!message || typeof message !== "object") return;
      if (message.type === "ready") readyResolve(message.port);
      else if (message.type === "drain") drainResolve(performance.now());
      else if (message.type === "step") steps.push({ name: message.name, at: performance.now() });
      else if (message.type === "final") finalResolve(message);
    });
    child.on("error", (error) => {
      failures.push(`host child error: ${error?.message ?? error}`);
    });
    child.on("exit", (code, signal) => {
      exitResolve({ code, signal });
      if (code !== 0 && signal === null && failures.length === 0) {
        failures.push(`host child exited with code ${code}: ${stderr.slice(-2000)}`);
      }
    });

    port = await withTimeout(readyPromise, 30_000, "host ready");
    controlAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    const baseAgent = controlAgent;

    // Warm up the HTTP route and establish the plan before t0.
    const stateBefore = await withTimeout(
      requestJson(port, "/state", { agent: baseAgent, timeoutMs: 60_000 }),
      60_000,
      "initial /state",
    );
    if (stateBefore.status !== 200 || stateBefore.json?.ok !== true) {
      throw new Error(`initial /state failed: status=${stateBefore.status} body=${JSON.stringify(stateBefore.json)?.slice(0, 300)}`);
    }
    if (stateBefore.json.result.totalItems !== size) {
      throw new Error(`fixture state has ${stateBefore.json.result.totalItems} items, expected ${size}`);
    }

    const planResponse = await withTimeout(
      requestJson(port, "/purge-batch/plan", {
        method: "POST",
        body: { action: "start", scope: "all" },
        agent: baseAgent,
      }),
      30_000,
      "plan request",
    );
    if (planResponse.status !== 200 || planResponse.json?.ok !== true) {
      throw new Error(`plan request failed: status=${planResponse.status} body=${JSON.stringify(planResponse.json)?.slice(0, 300)}`);
    }
    const planId = planResponse.json.result?.planId;
    if (typeof planId !== "string" || planResponse.json.result.itemCount !== size) {
      throw new Error(`unexpected plan response: ${JSON.stringify(planResponse.json.result)?.slice(0, 300)}`);
    }

    const probeDefs = probePlanFor(scenario);
    for (const def of probeDefs) {
      probeState[def.name] = { samples: [], missed: 0, errors: 0 };
      probeAgents[def.name] = new http.Agent({ keepAlive: true, maxSockets: 1 });
    }
    const startProbe = (def) => {
      const state = probeState[def.name];
      const agent = probeAgents[def.name];
      const loop = (async () => {
        let nextSlot = performance.now();
        while (!probeStop) {
          const now = performance.now();
          if (now < nextSlot) {
            await sleep(Math.min(nextSlot - now, 10));
            continue;
          }
          if (now - nextSlot >= PROBE_PERIOD_MS) {
            const skipped = Math.floor((now - nextSlot) / PROBE_PERIOD_MS);
            state.missed += skipped;
            nextSlot += skipped * PROBE_PERIOD_MS;
          }
          const plannedAt = nextSlot;
          nextSlot += PROBE_PERIOD_MS;
          const sentAt = performance.now();
          const sample = { plannedAt, sentAt, endAt: sentAt, ms: null, ok: false, status: null };
          try {
            const r = await requestJson(port, def.route, {
              method: def.method,
              body: def.body === undefined
                ? undefined
                : def.name === "preview"
                  ? { sessionId: fixture.probeSessionId }
                  : def.body,
              agent,
              timeoutMs: 20_000,
            });
            sample.sentAt = r.startedAt;
            sample.endAt = r.endAt;
            sample.ms = r.ms;
            sample.status = r.status;
            sample.ok = r.status === 200 && r.json?.ok === true;
            if (!sample.ok) state.errors += 1;
          } catch (error) {
            sample.endAt = performance.now();
            sample.ms = sample.endAt - sentAt;
            sample.error = String(error?.message ?? error).slice(0, 200);
            state.errors += 1;
          }
          state.samples.push(sample);
        }
      })();
      state.loop = loop;
      probeLoops.push(loop);
    };

    child.send({ type: "arm" });
    const armAt = performance.now();
    if (probeDefs.length > 0) {
      for (const def of probeDefs) startProbe(def);
      const idleDeadline = performance.now() + 20_000;
      while (performance.now() < idleDeadline) {
        const okCounts = Object.values(probeState).map((s) => s.samples.filter((x) => x.ok).length);
        if (performance.now() - armAt >= 2_000 && okCounts.every((n) => n >= 42)) break;
        await sleep(25);
      }
      const okCounts = Object.values(probeState).map((s) => s.samples.filter((x) => x.ok).length);
      if (!okCounts.every((n) => n >= 40)) {
        failures.push(`idle baseline probes did not reach 40 samples: ${okCounts.join("/")}`);
      }
    } else {
      // Clear scenarios only need a short idle RSS baseline for extraPeakRss.
      await sleep(400);
    }

    const t0 = performance.now();
    child.send({ type: "t0" });
    const requestId = `stress-${randomUUID()}`;
    const confirmPromise = requestJson(port, "/purge-batch", {
      method: "POST",
      body: { planId, requestId },
      agent: baseAgent,
      timeoutMs: 180_000,
    });
    let confirm;
    try {
      confirm = await withTimeout(confirmPromise, 180_000, "confirm response");
    } catch (error) {
      failures.push(error.message);
      confirm = null;
    }
    let visibleMs = null;
    let tVisible = null;
    if (confirm) {
      tVisible = performance.now();
      if (confirm.status !== 200 || confirm.json?.ok !== true) {
        failures.push(`confirm failed: status=${confirm.status} body=${JSON.stringify(confirm.json)?.slice(0, 300)}`);
      } else {
        const removed = Array.isArray(confirm.json.result?.removedIds) ? confirm.json.result.removedIds : [];
        const expected = expectedTargetIds();
        const removedSet = new Set(removed);
        if (removedSet.size !== expected.size ||
            [...expected].some((id) => !removedSet.has(id))) {
          failures.push(`removedIds mismatch: got ${removed.length}, expected ${expected.size}`);
        }
        visibleMs = tVisible - t0;
      }
    }

    let tDrain;
    try {
      tDrain = await withTimeout(drainPromise, roundTimeoutMs, "queue drain");
    } catch (error) {
      failures.push(error.message);
      tDrain = performance.now();
    }
    const drainMs = tDrain - t0;
    if (tVisible !== null && tDrain < tVisible - 5) {
      // Drain is emitted by the child after the worker saved the empty queue;
      // a tiny clock skew is tolerated, but a negative release time is not.
      if (drainMs < 0) failures.push(`negative drain time: ${drainMs}`);
    }

    if (probeDefs.length > 0) {
      const afterDeadline = performance.now() + 5_000;
      while (performance.now() < afterDeadline) {
        const afterCounts = Object.values(probeState).map((s) => s.samples.filter((x) => x.ok && x.plannedAt > tDrain + 100).length);
        if (performance.now() > tDrain + 500 && afterCounts.every((n) => n >= 5)) break;
        await sleep(25);
      }
      probeStop = true;
      await Promise.all(probeLoops);
      for (const agent of Object.values(probeAgents)) agent.destroy();
    } else {
      probeStop = true;
    }

    // Post-run HTTP checks.
    const stateAfter = await withTimeout(
      requestJson(port, "/state", { agent: baseAgent, timeoutMs: 120_000 }),
      120_000,
      "final /state",
    );
    const cleanupAfter = await withTimeout(
      requestJson(port, "/cleanup-status", { agent: baseAgent, timeoutMs: 120_000 }),
      120_000,
      "final /cleanup-status",
    );
    if (stateAfter.status !== 200 || stateAfter.json?.ok !== true) {
      failures.push(`final /state failed: ${stateAfter.status}`);
    } else {
      const state = stateAfter.json.result;
      if (state.totalItems !== 0) failures.push(`final state still has ${state.totalItems} items`);
      const remainingIds = (state.trash ?? []).map((item) => item.id).filter((id) => expectedTargetIds().has(id));
      if (remainingIds.length > 0) failures.push(`final state still contains ${remainingIds.length} target ids`);
    }
    if (cleanupAfter.status !== 200 || cleanupAfter.json?.ok !== true) {
      failures.push(`final /cleanup-status failed: ${cleanupAfter.status}`);
    } else {
      const cleanup = cleanupAfter.json.result;
      if (cleanup.totalItems !== 0) failures.push(`cleanup-status totalItems=${cleanup.totalItems}`);
      const status = cleanup.cleanup?.status;
      if (status !== "idle" && status !== "complete") {
        failures.push(`cleanup-status status=${status}`);
      }
    }

    // Filesystem correctness assertions.
    const manifestAfter = JSON.parse(await fsp.readFile(fixture.manifestPath, "utf8").catch(() => "{\"items\":[]}"));
    const queuePath = path.join(fixture.recycleDir, "purge-queue.json");
    const queueAfter = JSON.parse(await fsp.readFile(queuePath, "utf8").catch(() => "{\"entries\":[]}"));
    const journalPath = path.join(fixture.recycleDir, "journal.json");
    const journalExists = await fsp.access(journalPath).then(() => true).catch(() => false);

    let targetDirsRemaining = 0;
    let exclusiveRemaining = 0;
    let cacheRemaining = 0;
    const checks = await Promise.all(fixture.targetItems.map(async (target) => {
      const exists = await fsp.access(target.itemDir).then(() => true).catch(() => false);
      return exists;
    }));
    targetDirsRemaining = checks.filter(Boolean).length;
    for (const image of fixture.exclusiveImages) {
      if (image.itemIndex === null) continue;
      const exists = await fsp.access(image.objectPath).then(() => true).catch(() => false);
      if (exists) exclusiveRemaining += 1;
    }
    for (let i = 0; i < Math.min(20, fixture.items); i += 1) {
      const cacheFile = path.join(fixture.cacheDir, `${fixture.targetItems[i].sessionId}.json`);
      if (await fsp.access(cacheFile).then(() => true).catch(() => false)) cacheRemaining += 1;
    }

    const sharedExists = await fsp.access(fixture.sharedImage.objectPath).then(() => true).catch(() => false);
    const orphanExists = await fsp.access(fixture.orphanImage.objectPath).then(() => true).catch(() => false);
    const sentinelMissing = [];
    for (const [name, filePath] of Object.entries(fixture.sentinels)) {
      const exists = await fsp.access(filePath).then(() => true).catch(() => false);
      if (!exists) sentinelMissing.push(name);
    }
    let liveLogsMissing = 0;
    for (const logPath of fixture.liveLogSamplePaths) {
      const exists = await fsp.access(logPath).then(() => true).catch(() => false);
      if (!exists) liveLogsMissing += 1;
    }
    const liveDirEntries = await fsp.readdir(path.join(fixture.sessionRoot, "background")).catch(() => []);
    const liveDirsAlive = liveDirEntries.length;
    let storageFilesAlive = 0;
    if (fixture.backgroundStorages > 0) {
      storageFilesAlive = (await fsp.readdir(fixture.storageDir).catch(() => [])).filter((name) => name.endsWith(".json")).length;
    }

    const removedSet = new Set(confirm?.json?.result?.removedIds ?? []);
    const extraRemoved = [...removedSet].filter((id) => !expectedTargetIds().has(id)).length;
    const wrongDeletions = (!sharedExists ? 1 : 0) + (!orphanExists ? 1 : 0) +
      sentinelMissing.length + liveLogsMissing + extraRemoved +
      (liveDirsAlive !== fixture.backgroundSessions ? 1 : 0) +
      (fixture.backgroundStorages > 0 && storageFilesAlive !== fixture.backgroundStorages ? 1 : 0);
    const targetResidue = targetDirsRemaining + (manifestAfter.items?.length ?? 0) +
      (queueAfter.entries?.length ?? 0) + (journalExists ? 1 : 0);
    const sharedRetainedPct = sharedExists ? 100 : 0;

    if (wrongDeletions > 0) failures.push(`wrongDeletions=${wrongDeletions}`);
    if (targetResidue > 0) failures.push(`targetResidue=${targetResidue}`);
    if (exclusiveRemaining > 0) failures.push(`exclusive images remaining=${exclusiveRemaining}`);
    if (cacheRemaining > 0) failures.push(`projection cache remaining=${cacheRemaining}`);
    if (!sharedExists) failures.push("shared image was deleted");
    if (!orphanExists) failures.push("orphan image was deleted");
    if (probeDefs.length > 0) {
      for (const [name, state] of Object.entries(probeState)) {
        if (state.errors > 0) failures.push(`probe ${name} had ${state.errors} errors`);
        const activeOk = state.samples.filter((x) => x.ok && x.plannedAt >= t0 && x.plannedAt <= tDrain).length;
        const idleOk = state.samples.filter((x) => x.ok && x.plannedAt >= armAt && x.plannedAt < t0).length;
        if (activeOk < 20) failures.push(`probe ${name} active samples=${activeOk} < 20`);
        if (idleOk < 40) failures.push(`probe ${name} idle samples=${idleOk} < 40`);
      }
    }

    // Ask the child for counters/memory/event-loop stats and shut it down.
    let finalStats = { counters: {}, memory: {}, eventLoop: {} };
    try {
      child.send({ type: "finish" });
      finalStats = await withTimeout(finalPromise, 15_000, "host final stats");
    } catch (error) {
      failures.push(error.message);
    }
    const exit = await withTimeout(exitPromise, 10_000, "host exit").catch(() => ({ code: null, signal: null }));
    activeChildren.delete(child);
    if (exit.code !== 0 && failures.length === 0) failures.push(`host exited unexpectedly: code=${exit.code} signal=${exit.signal}`);

    const probes = {};
    for (const def of probeDefs) {
      probes[def.name] = collectSamples(probeState[def.name], armAt, t0, tDrain);
    }

    const commitStep = steps.find((step) => step.name === "purge-batch-after-manifest");
    const run = {
      caseId: job.caseId,
      scenario,
      index: job.roundIndex,
      warmup: job.warmup === true,
      seed: context.seed,
      status: failures.length === 0 ? "passed" : "failed",
      ...(failures.length > 0 ? { failures } : {}),
      workload: {
        items: size,
        sessions: size,
        inputBytes: fixture.inputBytes,
        backgroundSessions: fixture.backgroundSessions,
        backgroundStorages: fixture.backgroundStorages,
        driver: "http",
      },
      stagesMs: {
        commit: commitStep ? Number((commitStep.at - t0).toFixed(2)) : null,
        visible: visibleMs === null ? null : Number(visibleMs.toFixed(2)),
        drain: Number(drainMs.toFixed(2)),
      },
      probes,
      memory: {
        idleRssBytes: finalStats.memory?.idleRssBytes ?? null,
        peakRssBytes: finalStats.memory?.peakRssBytes ?? null,
        extraPeakRssBytes: finalStats.memory?.extraPeakRssBytes ?? null,
      },
      eventLoop: finalStats.eventLoop ?? { idle: null, active: null },
      internal: {
        ...finalStats.counters,
        epochChanges: finalStats.counters?.epochChanges ?? null,
      },
      checks: {
        wrongDeletions,
        sharedImageRetentionPct: sharedRetainedPct,
        sharedImagesAllRetained: sharedExists,
        targetResidue,
        targetDirsRemaining,
        manifestRemaining: manifestAfter.items?.length ?? 0,
        queueRemaining: queueAfter.entries?.length ?? 0,
        journalRemaining: journalExists ? 1 : 0,
        exclusiveImagesRemaining: exclusiveRemaining,
        projectionCacheRemaining: cacheRemaining,
        orphanImageRetained: orphanExists,
        sentinelsMissing: sentinelMissing,
        liveSessionsExpected: fixture.backgroundSessions,
        liveSessionsAlive: liveDirsAlive,
        storagesExpected: fixture.backgroundStorages,
        storagesAlive: storageFilesAlive,
        removedCount: removedSet.size,
      },
      ...(stderr ? { stderrTail: stderr.slice(-4000) } : {}),
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
    };
    return run;
  } catch (error) {
    rawCompileError = error;
    if (stderr) failures.push(`stderr: ${stderr.slice(-1500)}`);
    const run = {
      caseId: job.caseId,
      scenario: job.scenario,
      index: job.roundIndex,
      warmup: job.warmup === true,
      seed: context.seed,
      status: "failed",
      failures: [...failures, `harness error: ${error?.message ?? String(error)}`],
      workload: {
        items: job.size,
        sessions: job.size,
        inputBytes: fixture?.inputBytes ?? null,
        backgroundSessions: job.scenario === "response" ? 10_000 : 100,
        backgroundStorages: job.scenario === "response" ? 2_000 : 100,
        driver: "http",
      },
      stagesMs: { commit: null, visible: null, drain: null },
      probes: {},
      memory: { idleRssBytes: null, peakRssBytes: null, extraPeakRssBytes: null },
      eventLoop: { idle: null, active: null },
      internal: {},
      checks: { wrongDeletions: null, sharedImageRetentionPct: null, targetResidue: null },
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
    };
    return run;
  } finally {
    probeStop = true;
    await Promise.allSettled(probeLoops).catch(() => {});
    if (child && child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      await sleep(100);
      if (child.exitCode === null) {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }
    if (child) activeChildren.delete(child);
    controlAgent?.destroy();
    for (const agent of Object.values(probeAgents)) {
      try { agent.destroy(); } catch { /* ignore */ }
    }
    await sleep(50);
    await removeRoot(root).catch(() => {});
    void rawCompileError;
  }
}

async function environmentInfo() {
  let cpuModel = "";
  try {
    cpuModel = os.cpus()?.[0]?.model?.trim() ?? "";
  } catch {
    cpuModel = "";
  }
  const cpuCount = os.cpus()?.length ?? 0;
  let blockBytes = null;
  try {
    const stat = fs.statfsSync(os.tmpdir());
    blockBytes = stat.bsize ?? null;
  } catch {
    blockBytes = null;
  }
  let diskExtra = "";
  try {
    if (process.platform === "darwin") {
      diskExtra = execFileSync("diskutil", ["info", "/"], { encoding: "utf8", timeout: 2000 })
        .split("\n")
        .find((line) => /File System Personality|Type \(Bundle\)/.test(line))
        ?.split(":")[1]
        ?.trim() ?? "";
      const ssd = execFileSync("diskutil", ["info", "/"], { encoding: "utf8", timeout: 2000 })
        .split("\n")
        .find((line) => /Solid State/.test(line))
        ?.split(":")[1]
        ?.trim();
      if (ssd) diskExtra = `${diskExtra ? `${diskExtra} ` : ""}${ssd === "Yes" ? "SSD" : "磁盘"}`;
    }
  } catch {
    // best-effort only
  }
  const osLabel = process.platform === "darwin"
    ? `macOS ${os.release()} ${os.arch()}`
    : `${os.platform()} ${os.release()} ${os.arch()}`;
  let zstdInfo = null;
  let multiFrameStream = false;
  let streamApi = false;
  try {
    streamApi = typeof zlib.createZstdDecompress === "function";
    zstdInfo = process.versions.zstd ?? null;
    const probe = Buffer.concat([
      zlib.zstdCompressSync(Buffer.from("a")),
      zlib.zstdCompressSync(Buffer.from("b")),
    ]);
    const dec = zlib.createZstdDecompress();
    const chunks = [];
    await new Promise((resolve) => {
      dec.on("data", (chunk) => chunks.push(chunk));
      dec.on("end", () => {
        multiFrameStream = Buffer.concat(chunks).toString("utf8") === "ab";
        resolve();
      });
      dec.on("error", () => resolve());
      dec.end(probe);
    });
  } catch {
    streamApi = false;
    multiFrameStream = false;
  }
  return {
    os: osLabel,
    cpu: `${cpuModel || "unknown"} × ${cpuCount} 逻辑核`,
    disk: `${diskExtra || "本地临时卷"} · ${blockBytes ?? "unknown"} B 块`,
    node: process.version,
    zstd: {
      library: zstdInfo,
      streamApi,
      multiFrameStream,
      pluginPath: multiFrameStream ? "native" : "fallback",
    },
  };
}

async function resolveTarget(targetRef) {
  const sha = execFileSync("git", ["rev-parse", "--verify", `${targetRef}^{commit}`], {
    cwd: projectRoot,
    encoding: "utf8",
  }).trim();
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: projectRoot, encoding: "utf8" }).trim();
  if (sha !== headSha) {
    throw new Error(`--target-ref must resolve to current HEAD for this baseline harness (got ${sha}, HEAD ${headSha})`);
  }
  const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd: projectRoot,
    encoding: "utf8",
  }).trim();
  if (dirty.length > 0) {
    throw new Error("full measurement requires a clean tracked tree; commit or stash tracked changes first");
  }
  const pkg = JSON.parse(await fsp.readFile(path.join(projectRoot, "package.json"), "utf8"));
  return { version: pkg.version, sha };
}

function buildJobs(flags, context) {
  const cases = (flags.cases ?? "clear,response").split(",").map((part) => part.trim()).filter(Boolean);
  for (const item of cases) {
    if (item !== "clear" && item !== "response") throw new Error(`unknown case group: ${item}`);
  }
  const clearSizes = parseSizeList(flags["clear-sizes"], CLEAR_SIZES);
  const responseSizes = parseSizeList(flags["response-sizes"], RESPONSE_SIZES);
  const repeat = intFlag(flags.repeat, 3, "repeat", 1);
  const smallSamples = intFlag(flags["small-samples"], 120, "small-samples", 1);
  const overrideTimeout = flags["round-timeout-ms"] === undefined
    ? null
    : intFlag(flags["round-timeout-ms"], 900_000, "round-timeout-ms", 1);
  const timeoutFor = (scenario, size) => {
    if (overrideTimeout !== null) return overrideTimeout;
    if (scenario === "response") {
      return size <= 200 ? 300_000 : size <= 1000 ? 600_000 : 1_200_000;
    }
    return size <= 200 ? 180_000 : size <= 1000 ? 420_000 : 900_000;
  };
  const jobs = [];
  if (cases.includes("clear")) {
    for (const size of clearSizes) {
      jobs.push({ caseId: `clear-${size}`, scenario: "clear", size, warmup: true, roundIndex: 0, timeoutMs: timeoutFor("clear", size) });
      const formal = size === 20 ? smallSamples : repeat;
      for (let r = 1; r <= formal; r += 1) {
        jobs.push({ caseId: `clear-${size}`, scenario: "clear", size, warmup: false, roundIndex: r, timeoutMs: timeoutFor("clear", size) });
      }
    }
  }
  if (cases.includes("response")) {
    for (const size of responseSizes) {
      jobs.push({ caseId: `response-${size}-high`, scenario: "response", size, warmup: true, roundIndex: 0, timeoutMs: timeoutFor("response", size) });
      for (let r = 1; r <= repeat; r += 1) {
        jobs.push({ caseId: `response-${size}-high`, scenario: "response", size, warmup: false, roundIndex: r, timeoutMs: timeoutFor("response", size) });
      }
    }
  }
  return { jobs, recipe: { id: "p3-v1", seed: context.seed, repeat, probePeriodMs: PROBE_PERIOD_MS, smallSamples, clearSizes, responseSizes } };
}

async function writeJsonAtomic(filePath, value) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await fsp.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await fsp.rename(temp, filePath);
}

async function runFull(flags) {
  const seed = intFlag(flags.seed, 20261231, "seed", 0);
  const context = {
    seed,
    projectRoot,
    roundTimeoutMs: 900_000,
  };
  const targetRef = flags["target-ref"] ?? "HEAD";
  const target = await resolveTarget(targetRef);
  const { jobs, recipe } = buildJobs(flags, context);
  const runTimeout = intFlag(flags["round-timeout-ms"], 900_000, "round-timeout-ms", 1);
  context.roundTimeoutMs = runTimeout;

  const runId = `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const baseOut = path.resolve(projectRoot, flags.out ?? ".benchmark");
  const outDir = path.join(baseOut, runId);
  await fsp.mkdir(outDir, { recursive: true });
  const command = `node scripts/stress-recycle.mjs ${process.argv.slice(2).join(" ")}`;
  const raw = {
    schemaVersion: 1,
    mode: "full",
    measuredOn: new Date().toISOString().slice(0, 10),
    command,
    recipe,
    target,
    environment: await environmentInfo(),
    runs: [],
  };
  const startedAt = new Date().toISOString();
  console.log(`stress run ${runId}: target=${target.version}@${target.sha} seed=${seed} jobs=${jobs.length} out=${path.relative(projectRoot, outDir)}`);
  try {
    for (let i = 0; i < jobs.length; i += 1) {
      const job = jobs[i];
      const label = `${job.caseId}${job.warmup ? " warmup" : ` round ${job.roundIndex}`}`;
      const run = await runRound(job, context);
      raw.runs.push(run);
      await writeJsonAtomic(path.join(outDir, "raw.json"), raw);
      const state = run.status === "passed" ? "passed" : `FAILED: ${(run.failures ?? []).slice(0, 2).join("; ")}`;
      const vis = run.stagesMs.visible === null ? "-" : `${run.stagesMs.visible}ms`;
      const drain = run.stagesMs.drain === null ? "-" : `${run.stagesMs.drain}ms`;
      console.log(`[${i + 1}/${jobs.length}] ${label}: ${state} visible=${vis} drain=${drain} (${run.durationMs}ms)`);
      if (run.status !== "passed") {
        throw new Error(`${label} failed: ${(run.failures ?? []).join("; ")}`);
      }
    }
    const passed = raw.runs.filter((run) => run.status === "passed").length;
    const receipt = {
      schemaVersion: 1,
      mode: "full",
      recipeId: recipe.id,
      seed,
      repeat: recipe.repeat,
      target,
      node: process.version,
      startedAt,
      endedAt: new Date().toISOString(),
      passed,
      failed: raw.runs.length - passed,
      raw: "raw.json",
      environment: raw.environment,
    };
    await writeJsonAtomic(path.join(outDir, "receipt.json"), receipt);
    console.log(`raw written: ${path.join(outDir, "raw.json")}`);
    console.log(`receipt written: ${path.join(outDir, "receipt.json")}`);
    return 0;
  } finally {
    for (const root of [...activeRoots]) await removeRoot(root).catch(() => {});
    for (const child of [...activeChildren]) {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }
  }
}

async function runQuick(flags) {
  const context = { seed: intFlag(flags.seed, 20261231, "seed", 0), projectRoot, roundTimeoutMs: 60_000 };
  const runId = `quick-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const baseOut = path.resolve(projectRoot, flags.out ?? ".benchmark");
  const outDir = path.join(baseOut, runId);
  await fsp.mkdir(outDir, { recursive: true });
  const job = {
    caseId: "quick-clear-5",
    scenario: "clear",
    size: 5,
    bytesPerSession: 4096,
    warmup: false,
    roundIndex: 1,
  };
  const run = await runRound(job, context);
  const raw = {
    schemaVersion: 1,
    mode: "quick",
    measuredOn: new Date().toISOString().slice(0, 10),
    command: `node scripts/stress-recycle.mjs ${process.argv.slice(2).join(" ")}`,
    recipe: { id: "p3-quick", seed: context.seed, repeat: 1, probePeriodMs: PROBE_PERIOD_MS },
    target: await resolveTarget("HEAD").catch(() => ({ version: null, sha: null })),
    environment: await environmentInfo(),
    runs: [run],
  };
  await writeJsonAtomic(path.join(outDir, "raw.json"), raw);
  console.log(JSON.stringify({ status: run.status, visibleMs: run.stagesMs.visible, drainMs: run.stagesMs.drain, checks: run.checks, failures: run.failures ?? [] }, null, 2));
  if (run.status !== "passed") return 1;
  return 0;
}

async function runReport(flags) {
  const input = path.resolve(projectRoot, flags.input ?? "");
  if (!flags.input) throw new Error("report requires --input <raw.json>");
  const output = path.resolve(projectRoot, flags.output ?? "assets/benchmark/summary.json");
  const raw = JSON.parse(await fsp.readFile(input, "utf8"));
  if (flags.history) {
    const historyPath = path.resolve(projectRoot, flags.history);
    const history = JSON.parse(await fsp.readFile(historyPath, "utf8"));
    if (history?.schemaVersion !== 1 || history?.mode !== "history" || !history?.comparison) {
      throw new Error("--history must point to a history-mode raw report with comparison data");
    }
    raw.comparison = history.comparison;
  }
  const summary = buildSummary(raw);
  await writeJsonAtomic(output, summary);
  console.log(`summary written: ${path.relative(projectRoot, output)} (${Buffer.byteLength(JSON.stringify(summary), "utf8")} bytes compact)`);
  return 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const mode = argv[0];
  if (!mode || mode === "--help" || mode === "-h") {
    console.log(usage());
    return 0;
  }
  if (mode === "report") {
    const flags = parseFlags(argv.slice(1));
    if (flags.help) { console.log(usage()); return 0; }
    return runReport(flags);
  }
  if (mode === "quick" || mode === "full") {
    const flags = parseFlags(argv.slice(1));
    if (flags.help) { console.log(usage()); return 0; }
    return mode === "quick" ? runQuick(flags) : runFull(flags);
  }
  console.error(usage());
  return 2;
}

process.on("SIGINT", async () => {
  for (const child of activeChildren) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }
  for (const root of [...activeRoots]) {
    await removeRoot(root).catch(() => {});
  }
  process.exit(130);
});
process.on("SIGTERM", async () => {
  for (const child of activeChildren) {
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  }
  for (const root of [...activeRoots]) {
    await removeRoot(root).catch(() => {});
  }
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
