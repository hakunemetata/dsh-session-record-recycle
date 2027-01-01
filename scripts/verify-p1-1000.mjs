#!/usr/bin/env node
// P1 千条离线积压验收脚本（opt-in）：全部在临时目录合成数据上运行，
// 不读取真实 DSH profile。用法：
//   node scripts/verify-p1-1000.mjs [--chunk-size 50] [--seed 20261231]
//     [--out .benchmark/p1.json] [--skip-restore] [--items 1000]

import assert from "node:assert/strict";
import { once } from "node:events";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";

import { apply } from "../index.js";
import { ManifestStore } from "../lib/manifest.js";
import { SessionRecycleService } from "../lib/service.js";
import {
  addImageObject,
  addSession,
  createWorld,
  exists,
  imageReference,
} from "../test/helpers.js";

const API_PREFIX = "/dsh-session-record-recycle/api";
const OWNER = { principal: { kind: "owner" } };
const DAY_MS = 24 * 60 * 60 * 1000;
const PROBE_PERIOD_MS = 50;

function parseArgs(argv) {
  const args = { chunkSize: 50, seed: 20261231, out: null, skipRestore: false, items: 1000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--chunk-size") args.chunkSize = Number(argv[++i]);
    else if (arg === "--seed") args.seed = Number(argv[++i]);
    else if (arg === "--out") args.out = argv[++i];
    else if (arg === "--items") args.items = Number(argv[++i]);
    else if (arg === "--skip-restore") args.skipRestore = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/verify-p1-1000.mjs [--chunk-size N] [--seed N] [--out FILE] [--items N] [--skip-restore]");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  assert.ok(Number.isInteger(args.chunkSize) && args.chunkSize >= 1, "--chunk-size must be a positive integer");
  assert.ok(Number.isInteger(args.items) && args.items >= 1, "--items must be a positive integer");
  return args;
}

function recentRank(sorted, p) {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

function summarize(samples) {
  if (samples.length === 0) return { n: 0, p50: null, p95: null, p99: null, max: null, min: null };
  const sorted = samples.map((sample) => sample.ms).sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: Number(recentRank(sorted, 0.5).toFixed(2)),
    p95: Number(recentRank(sorted, 0.95).toFixed(2)),
    p99: Number(recentRank(sorted, 0.99).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    min: Number(sorted[0].toFixed(2)),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function buildFixture(world, { items }) {
  const store = world.service.store;
  await store.ensureDirs();
  const baseNow = Date.now();
  const shared = await addImageObject(world, "bench-shared-image");
  const orphan = await addImageObject(world, "bench-orphan-image");
  await addSession(world, {
    id: "bench-live",
    lines: [imageReference(shared.hash)],
  });
  const sentinelPath = path.join(world.dshHome, "workspace-sentinel.txt");
  await fsp.writeFile(sentinelPath, "sentinel\n", "utf8");

  const storagesDir = path.join(world.dshHome, "storages");
  await fsp.mkdir(storagesDir, { recursive: true });
  await fsp.writeFile(
    path.join(storagesDir, "bench-retained.json"),
    JSON.stringify({ attachmentId: `sha256:${shared.hash}` }),
    "utf8",
  );
  const cacheDir = path.join(storagesDir, "session_projcache", "sessions");
  await fsp.mkdir(cacheDir, { recursive: true });

  const manifestItems = [];
  const exclusiveImages = [];
  const itemIds = [];
  let restoreItemId = null;
  let restoreSessionId = null;
  let restoreRelative = null;
  const keepCount = 20;
  const isolatedCount = 10;

  const makeItem = async ({ itemIndex, id, kind, lines }) => {
    const suffix = String(itemIndex).padStart(12, "0");
    const itemId = `r-00000000-0000-4000-8000-${suffix}`;
    const project = `bench-project-${itemIndex % 7}`;
    const relative = `${project}/${id}`;
    const itemDir = path.join(store.trashDir, itemId);
    const sessionDir = path.join(itemDir, project, id);
    await fsp.mkdir(sessionDir, { recursive: true });
    const logPath = path.join(sessionDir, "session.v4.jsonl");
    const text = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
    await fsp.writeFile(logPath, text, "utf8");
    const lifecycle = { createdAt: 1000 + itemIndex, cwd: null, isSeeded: false };
    const deletedAtMs = kind === "expired" || kind === "keep"
      ? baseNow - 10 * DAY_MS
      : baseNow - 20 * DAY_MS;
    let expiresAt;
    if (kind === "expired") {
      expiresAt = itemIndex === 0
        ? new Date(baseNow - 30_000).toISOString()
        : new Date(baseNow - 2 * DAY_MS + itemIndex * 1000).toISOString();
    } else if (kind === "keep") {
      expiresAt = new Date(baseNow + 2 * DAY_MS).toISOString();
    } else {
      expiresAt = "not-a-valid-deadline";
    }
    const item = {
      id: itemId,
      rootId: id,
      rootLabel: id,
      deletedAt: new Date(deletedAtMs).toISOString(),
      sessionIds: [id],
      members: [{
        sessionId: id,
        origin: null,
        isRoot: true,
        sizeBytes: Buffer.byteLength(text, "utf8"),
        relative,
        lifecycle,
      }],
      totalBytes: Buffer.byteLength(text, "utf8"),
      workspaceState: { memberships: [], archivedSessionIds: [], pinnedSessionIds: [] },
      expiresAt,
      retentionPolicyVersion: 1,
    };
    manifestItems.push(item);
    itemIds.push(itemId);
    return { item, itemId, itemDir, lifecycle };
  };

  for (let i = 0; i < items; i += 1) {
    const exclusive = i < 100 ? await addImageObject(world, `bench-exclusive-${i}`) : null;
    if (exclusive) exclusiveImages.push({ index: i, ...exclusive });
    const lines = [{ type: "session", id: `bench-expired-${i}` }];
    if (exclusive) lines.push(imageReference(exclusive.hash));
    if (i < 20) lines.push(imageReference(shared.hash));
    const built = await makeItem({
      itemIndex: i,
      id: `bench-expired-${i}`,
      kind: "expired",
      lines,
    });
    if (i === 0) {
      restoreItemId = built.itemId;
      restoreSessionId = "bench-expired-0";
      restoreRelative = built.item.members[0].relative;
    }
    if (i < 20) {
      await fsp.writeFile(
        path.join(cacheDir, `bench-expired-${i}.json`),
        JSON.stringify({
          identity: built.lifecycle,
          attachmentId: exclusive ? `sha256:${exclusive.hash}` : `sha256:${shared.hash}`,
        }),
        "utf8",
      );
    }
  }
  for (let j = 0; j < keepCount; j += 1) {
    const lines = [{ type: "session", id: `bench-keep-${j}` }];
    if (j === 0) lines.push(imageReference(shared.hash));
    await makeItem({ itemIndex: items + j, id: `bench-keep-${j}`, kind: "keep", lines });
  }
  for (let k = 0; k < isolatedCount; k += 1) {
    await makeItem({
      itemIndex: items + keepCount + k,
      id: `bench-isolated-${k}`,
      kind: "isolated",
      lines: [{ type: "session", id: `bench-isolated-${k}` }],
    });
  }

  const manifest = {
    version: 2,
    revision: 0,
    sessionRoot: world.sessionRoot,
    items: manifestItems,
  };
  await store.save(manifest);
  await store.saveSettings({
    version: 1,
    retentionDays: 7,
    policyVersion: 1,
    appliedAt: new Date(baseNow - 9 * DAY_MS).toISOString(),
    clockHighWaterMs: baseNow,
  });
  return {
    baseNow,
    shared,
    orphan,
    sentinelPath,
    exclusiveImages,
    itemIds,
    restoreItemId,
    restoreSessionId,
    restoreRelative,
    cacheDir,
    keepCount,
    isolatedCount,
    expectedRemaining: keepCount + isolatedCount,
    liveLogPath: world.snapshotFor("bench-live").location.path,
  };
}

function mountPlugin(world, options = {}) {
  const routes = [];
  const disposers = [];
  const ctx = {
    ...world.ctx,
    effect(callback) {
      disposers.unshift(callback());
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };
  apply(ctx, { ...world.serviceOptions, ...options });
  assert.equal(routes.length, 1, "plugin must register exactly one HTTP route");
  return {
    route: routes[0],
    async dispose() {
      for (const disposer of disposers.splice(0)) {
        if (typeof disposer === "function") await disposer();
      }
    },
  };
}

async function startHttp(route) {
  const server = http.createServer((req, res) => {
    Promise.resolve(route.handler(req, res, OWNER)).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
    });
  });
  server.on("clientError", () => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}${API_PREFIX}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function requestJson(url, init) {
  const started = performance.now();
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  const text = await response.text();
  const json = JSON.parse(text);
  return { status: response.status, json, ms: performance.now() - started };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const world = await createWorld();
  let plugin = null;
  let server = null;
  let counters = { queueWrites: 0, rescans: 0 };
  const originalSavePurgeQueue = ManifestStore.prototype.savePurgeQueue;
  const originalRescan = SessionRecycleService.prototype._rescanForRetainedImages;
  try {
    const fixture = await buildFixture(world, { items: args.items });
    await world.service.dispose();

    ManifestStore.prototype.savePurgeQueue = async function (...rest) {
      counters.queueWrites += 1;
      return originalSavePurgeQueue.apply(this, rest);
    };
    SessionRecycleService.prototype._rescanForRetainedImages = async function (...rest) {
      counters.rescans += 1;
      return originalRescan.apply(this, rest);
    };

    plugin = mountPlugin(world, {
      retentionCommitChunkSize: args.chunkSize,
      startupSweepDelayMs: 1500,
    });
    server = await startHttp(plugin.route);

    const mountAt = performance.now();
    const firstState = await requestJson(`${server.base}/state`);
    assert.equal(firstState.status, 200);
    assert.equal(firstState.json.ok, true);
    const firstScreenMs = Number(firstState.ms.toFixed(2));

    const samples = { status: [], state: [], preview: [] };
    let probesStopped = false;
    const probeLoops = [];
    const startProbe = (name, makeRequest) => {
      probeLoops.push((async () => {
        while (!probesStopped) {
          const startedAt = performance.now();
          try {
            const result = await makeRequest();
            if (result.status === 200 && result.json?.ok) {
              samples[name].push({ start: startedAt, end: performance.now(), ms: result.ms });
            }
          } catch {
            // Recorded as failed sample by omission; correctness assertions
            // below verify cleanup still completes.
          }
          const elapsed = performance.now() - startedAt;
          await sleep(Math.max(0, PROBE_PERIOD_MS - elapsed));
        }
      })());
    };
    startProbe("status", () => requestJson(`${server.base}/cleanup-status`));
    startProbe("state", () => requestJson(`${server.base}/state`));
    startProbe("preview", () => requestJson(`${server.base}/preview`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "bench-live" }),
    }));

    let restored = false;
    let cleanupStartedAt = null;
    let completedAt = null;
    let restoreResponse = null;
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      const result = await requestJson(`${server.base}/cleanup-status`);
      if (result.status === 200 && result.json.ok) {
        const data = result.json.result;
        if (cleanupStartedAt === null && (data.revision > 0 || data.cleanup?.status !== "idle")) {
          cleanupStartedAt = performance.now();
        }
        if ([ "complete", "idle" ].includes(data.cleanup?.status) &&
            data.totalItems === fixture.expectedRemaining) {
          completedAt = performance.now();
          break;
        }
      }
      if (!args.skipRestore && !restored && fixture.restoreItemId) {
        const stateResult = await requestJson(`${server.base}/state`);
        if (stateResult.status === 200 && stateResult.json.ok) {
          const state = stateResult.json.result;
          if (state.revision >= 1 &&
              state.trash.some((item) => item.id === fixture.restoreItemId)) {
            const restoredResult = await requestJson(`${server.base}/restore`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id: fixture.restoreItemId }),
            });
            restored = restoredResult.status === 200 && restoredResult.json.ok === true;
            restoreResponse = { status: restoredResult.status, ms: Number(restoredResult.ms.toFixed(2)) };
            assert.equal(restored, true, `slice restore failed: ${JSON.stringify(restoredResult.json)}`);
          }
        }
      }
      await sleep(10);
    }
    assert.ok(completedAt !== null, "cleanup did not complete within 180s");

    const idleDeadline = performance.now() + 2000;
    while (performance.now() < idleDeadline) await sleep(50);
    probesStopped = true;
    await Promise.all(probeLoops);

    const activeStart = cleanupStartedAt ?? mountAt;
    const result = {
      mode: args.skipRestore ? "baseline" : "p1",
      chunkSize: args.chunkSize,
      items: args.items,
      seed: args.seed,
      node: process.version,
      firstScreenMs,
      cleanupStartedAfterMs: cleanupStartedAt === null ? null : Number((cleanupStartedAt - mountAt).toFixed(2)),
      completedAfterMs: Number((completedAt - mountAt).toFixed(2)),
      restored,
      restoreResponse,
      queueWrites: counters.queueWrites,
      rescans: counters.rescans,
      probes: {},
      checks: {},
    };
    for (const name of ["status", "state", "preview"]) {
      const active = samples[name].filter((sample) => sample.start >= activeStart && sample.start <= completedAt);
      const idle = samples[name].filter((sample) => sample.start > completedAt + 200);
      result.probes[name] = {
        active: summarize(active),
        idle: summarize(idle),
      };
    }

    // Correctness assertions against the fixture and persisted files.
    const store = world.service.store;
    const manifestAfter = await store.load();
    const queueAfter = await store.loadPurgeQueue();
    const journalAfter = await store.loadJournal().catch(() => null);
    assert.equal(manifestAfter.items.length, fixture.expectedRemaining, "remaining manifest items");
    assert.equal(queueAfter.entries.length, 0, "cleanup queue must be empty");
    assert.equal(journalAfter, null, "journal must be clear");
    assert.equal(await exists(fixture.shared.objectPath), true, "shared image must be retained");
    assert.equal(await exists(fixture.orphan.objectPath), true, "orphan image must be untouched");
    assert.equal(await exists(fixture.sentinelPath), true, "workspace sentinel must remain");
    assert.equal(await exists(fixture.liveLogPath), true, "live session must remain");
    assert.equal(await exists(path.join(fixture.cacheDir, "bench-expired-1.json")), false,
      "projection cache for migrated/expired item must be removed");
    for (const exclusive of fixture.exclusiveImages) {
      const restoredItem = exclusive.index === 0 && restored;
      assert.equal(await exists(exclusive.objectPath), restoredItem,
        `exclusive image ${exclusive.index} retained state mismatch`);
    }
    const keepIds = new Set(manifestAfter.items.map((item) => item.id));
    for (const item of manifestAfter.items) {
      const dir = path.join(store.trashDir, item.id);
      assert.equal(await exists(dir), true, `retained item dir must remain: ${item.id}`);
      assert.ok(keepIds.has(item.id));
    }
    if (!args.skipRestore) {
      assert.equal(manifestAfter.items.some((item) => item.id === fixture.restoreItemId), false,
        "restored item must be removed from manifest");
      const restoredDir = path.join(world.sessionRoot, ...fixture.restoreRelative.split("/"));
      assert.equal(await exists(restoredDir), true, "restored session directory must exist");
    }
    let removedExpired = 0;
    for (let i = 0; i < args.items; i += 1) {
      if (i === 0 && restored) continue;
      const suffix = String(i).padStart(12, "0");
      const itemId = `r-00000000-0000-4000-8000-${suffix}`;
      assert.equal(await exists(path.join(store.trashDir, itemId)), false,
        `expired item dir must be removed: ${itemId}`);
      removedExpired += 1;
    }
    result.checks = {
      expiredRemoved: removedExpired,
      sharedImageRetained: true,
      orphanRetained: true,
      sentinelRetained: true,
      liveSessionRetained: true,
      remainingItems: manifestAfter.items.length,
      queueEmpty: true,
      journalClear: true,
    };
    if (!args.skipRestore) {
      assert.ok(counters.queueWrites < 400,
        `queue writes should be far below per-entry writes, got ${counters.queueWrites}`);
      assert.ok(counters.rescans < 15, `retained-image rescans should be reduced, got ${counters.rescans}`);
      for (const name of ["status", "state", "preview"]) {
        const active = result.probes[name].active;
        const idle = result.probes[name].idle;
        assert.ok(active.p95 !== null && idle.p95 !== null, `probe samples missing for ${name}`);
        assert.ok(active.p95 <= 150, `${name} active P95 ${active.p95}ms exceeds 150ms`);
        assert.ok(active.p95 - idle.p95 <= 50,
          `${name} active P95 ${active.p95}ms exceeds idle P95 ${idle.p95}ms by >50ms`);
      }
    }

    // Restart/idempotence sub-scenario with a smaller synthetic backlog.
    if (!args.skipRestore) {
      const restart = await runRestartScenario({ chunkSize: args.chunkSize, items: 120 });
      result.restart = restart;
    }

    const output = JSON.stringify(result, null, 2);
    if (args.out) {
      await fsp.mkdir(path.dirname(path.resolve(args.out)), { recursive: true });
      await fsp.writeFile(args.out, `${output}\n`, "utf8");
    }
    console.log(output);
  } finally {
    ManifestStore.prototype.savePurgeQueue = originalSavePurgeQueue;
    SessionRecycleService.prototype._rescanForRetainedImages = originalRescan;
    if (server) await server.close().catch(() => {});
    if (plugin) await plugin.dispose().catch(() => {});
    await world.cleanup().catch(() => {});
  }
}

async function runRestartScenario({ chunkSize, items }) {
  const world = await createWorld();
  let plugin = null;
  try {
    const store = world.service.store;
    await store.ensureDirs();
    const baseNow = Date.now();
    const shared = await addImageObject(world, "restart-shared");
    await addSession(world, { id: "restart-live", lines: [imageReference(shared.hash)] });
    const manifestItems = [];
    for (let i = 0; i < items; i += 1) {
      const id = `restart-${i}`;
      const itemId = `r-00000000-0000-4000-8000-${String(i).padStart(12, "0")}-r`;
      const relative = `restart-project/${id}`;
      const sessionDir = path.join(store.trashDir, itemId, "restart-project", id);
      await fsp.mkdir(sessionDir, { recursive: true });
      const text = `${JSON.stringify({ type: "session", id })}\n${JSON.stringify({ type: "message", content: "restart" })}\n`;
      await fsp.writeFile(path.join(sessionDir, "session.v4.jsonl"), text, "utf8");
      manifestItems.push({
        id: itemId,
        rootId: id,
        rootLabel: id,
        deletedAt: new Date(baseNow - 10 * DAY_MS).toISOString(),
        sessionIds: [id],
        members: [{
          sessionId: id,
          origin: null,
          isRoot: true,
          sizeBytes: Buffer.byteLength(text, "utf8"),
          relative,
          lifecycle: { createdAt: 5000 + i, cwd: null, isSeeded: false },
        }],
        totalBytes: Buffer.byteLength(text, "utf8"),
        workspaceState: { memberships: [], archivedSessionIds: [], pinnedSessionIds: [] },
        expiresAt: new Date(baseNow - 2 * DAY_MS + i).toISOString(),
        retentionPolicyVersion: 1,
      });
    }
    await store.save({ version: 2, revision: 0, sessionRoot: world.sessionRoot, items: manifestItems });
    await store.saveSettings({
      version: 1,
      retentionDays: 7,
      policyVersion: 1,
      appliedAt: new Date(baseNow - 9 * DAY_MS).toISOString(),
      clockHighWaterMs: baseNow,
    });
    await world.service.dispose();

    let queueStepHits = 0;
    const crashingPlugin = mountPlugin(world, {
      retentionCommitChunkSize: chunkSize,
      onStep(name) {
        if (name === "purge-batch-after-queue") {
          queueStepHits += 1;
          if (queueStepHits === 2) {
            const error = new Error("simulated crash on second slice after queue");
            error.simulatedCrash = true;
            throw error;
          }
        }
      },
    });
    const crashDeadline = Date.now() + 30_000;
    while (queueStepHits < 2 && Date.now() < crashDeadline) await sleep(10);
    assert.equal(queueStepHits >= 2, true, "restart scenario did not hit second slice crash point");
    await crashingPlugin.dispose();

    plugin = mountPlugin(world, { retentionCommitChunkSize: chunkSize });
    const finishDeadline = Date.now() + 120_000;
    let finalManifest = null;
    while (Date.now() < finishDeadline) {
      finalManifest = await store.load();
      const queue = await store.loadPurgeQueue();
      const journal = await store.loadJournal().catch(() => null);
      if (queue.entries.length === 0 && !journal) break;
      await sleep(20);
    }
    const queue = await store.loadPurgeQueue();
    const journal = await store.loadJournal().catch(() => null);
    assert.equal(queue.entries.length, 0, "restart queue must drain");
    assert.equal(journal, null, "restart journal must be clear");
    finalManifest = await store.load();
    assert.equal(finalManifest.items.length, 0, "all expired items should be removed on restart");
    assert.equal(finalManifest.revision, Math.ceil(items / chunkSize),
      "each slice should advance revision exactly once");
    assert.equal(await exists(shared.objectPath), true, "shared image must remain after restart");
    return {
      items,
      chunkSize,
      crashSlices: 2,
      finalRevision: finalManifest.revision,
      queueEmpty: true,
      journalClear: true,
      sharedImageRetained: true,
    };
  } finally {
    if (plugin) await plugin.dispose().catch(() => {});
    await world.cleanup().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
