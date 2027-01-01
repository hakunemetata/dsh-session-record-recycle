#!/usr/bin/env node
// Host child process for the stress harness. It mounts the real plugin/HTTP
// route in an isolated synthetic DSH environment and reports measurements
// over IPC; parent owns fixtures, probes, timing and assertions.

import fsp from "node:fs/promises";
import http from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { ManifestStore } from "../../lib/manifest.js";
import { SessionRecycleService } from "../../lib/service.js";
import { apply } from "../../index.js";

const OWNER = { principal: { kind: "owner" } };

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function eventLoopStats(histogram) {
  const count = Number(histogram.count ?? 0);
  if (!Number.isFinite(count) || count <= 0) {
    return { count: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
  }
  const toMs = (ns) => Number((Number(ns) / 1e6).toFixed(2));
  return {
    count,
    p50Ms: toMs(histogram.percentile(50)),
    p95Ms: toMs(histogram.percentile(95)),
    p99Ms: toMs(histogram.percentile(99)),
    maxMs: toMs(histogram.max),
  };
}

function send(message) {
  if (typeof process.send === "function" && process.connected) {
    try {
      process.send(message);
    } catch {
      // Parent may have gone away during shutdown.
    }
  }
}

export async function runHost(config) {
  const counters = {
    queueWrites: 0,
    queueWriteAttempts: 0,
    queueBytes: null,
    candidateScans: 0,
    retainedScans: 0,
    workerBatchSizes: [],
    saveCleanupBacklogCalls: 0,
    epochChanges: null,
  };
  let sawNonEmptyQueue = false;
  let drainSent = false;

  const originalSavePurgeQueue = ManifestStore.prototype.savePurgeQueue;
  const originalRescan = SessionRecycleService.prototype._rescanForRetainedImages;
  const originalWorkerScanEntry = SessionRecycleService.prototype._workerScanEntry;
  const originalWorkerCleanupEntries = SessionRecycleService.prototype._workerCleanupEntries;
  const originalSaveCleanupBacklog = ManifestStore.prototype.saveCleanupBacklog;

  ManifestStore.prototype.savePurgeQueue = async function wrappedSavePurgeQueue(...args) {
    counters.queueWriteAttempts += 1;
    const result = await originalSavePurgeQueue.apply(this, args);
    counters.queueWrites += 1;
    const queue = args[0];
    if (Array.isArray(queue?.entries)) {
      if (queue.entries.length > 0) {
        sawNonEmptyQueue = true;
      } else if (sawNonEmptyQueue && !drainSent) {
        drainSent = true;
        captureDrain();
        send({ type: "drain", at: performance.now() });
      }
    }
    return result;
  };

  if (typeof originalRescan === "function") {
    SessionRecycleService.prototype._rescanForRetainedImages = async function wrappedRescan(...args) {
      counters.retainedScans += 1;
      return originalRescan.apply(this, args);
    };
  }
  if (typeof originalWorkerScanEntry === "function") {
    SessionRecycleService.prototype._workerScanEntry = async function wrappedWorkerScanEntry(...args) {
      counters.candidateScans += 1;
      return originalWorkerScanEntry.apply(this, args);
    };
  }
  if (typeof originalWorkerCleanupEntries === "function") {
    SessionRecycleService.prototype._workerCleanupEntries = async function wrappedWorkerCleanupEntries(decision, ...rest) {
      if (Array.isArray(decision?.entries)) counters.workerBatchSizes.push(decision.entries.length);
      return originalWorkerCleanupEntries.call(this, decision, ...rest);
    };
  }
  if (typeof originalSaveCleanupBacklog === "function") {
    ManifestStore.prototype.saveCleanupBacklog = async function wrappedSaveCleanupBacklog(...args) {
      counters.saveCleanupBacklogCalls += 1;
      return originalSaveCleanupBacklog.apply(this, args);
    };
  }

  const projectionRows = new Map();
  const projectionTable = {
    get: (sessionId) => projectionRows.get(sessionId),
    put: async (sessionId, record) => {
      projectionRows.set(sessionId, record);
    },
    delete: async (sessionId) => projectionRows.delete(sessionId),
  };
  const projectionCache = { requireTable: () => projectionTable, dirty: new Map() };
  const persistence = {
    list: async () => (config.snapshot ? [config.snapshot] : []),
    root: config.sessionRoot,
    tracker: { writers: new Map(), openHandles: new Set() },
    coordinator: { states: new Map(), retirements: new Map() },
  };
  const sessions = {
    get: () => undefined,
    flush: async () => true,
    store: new Map(),
    clear: () => {},
    refresh: async () => {},
  };
  const agents = {
    get: () => undefined,
    store: new Map(),
    detachEntered: () => {},
  };
  const workspaceRegistry = {
    list: () => [],
    get: () => undefined,
    archiveSession: async () => {},
    unarchiveSession: async () => {},
    pinSession: async () => {},
    unpinSession: async () => {},
  };

  const routes = [];
  const disposers = [];
  const baseCtx = {
    sessions,
    agents,
    sessionPersistence: persistence,
    workspaceRegistry,
    sessionProjectionCache: projectionCache,
    async waterfall() {
      return [];
    },
    emit() {},
  };
  const ctx = {
    ...baseCtx,
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === "function") disposers.unshift(disposer);
      return disposer;
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };

  apply(ctx, {
    dshHome: config.dshHome,
    sessionRoot: config.sessionRoot,
    onStep(name) {
      send({ type: "step", name, at: performance.now() });
    },
  });
  if (routes.length !== 1) {
    throw new Error(`plugin must register exactly one route, got ${routes.length}`);
  }

  const server = http.createServer((req, res) => {
    Promise.resolve(routes[0].handler(req, res, OWNER)).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
    });
  });
  server.on("clientError", () => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : null;

  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const rssSamples = [];
  const rssTimer = setInterval(() => {
    rssSamples.push({ t: performance.now(), rss: process.memoryUsage.rss() });
    if (rssSamples.length > 50000) rssSamples.splice(0, rssSamples.length - 25000);
  }, 20);
  rssTimer.unref?.();

  const windows = {
    armedAt: null,
    t0At: null,
    drainedAt: null,
    idleEventLoop: null,
    activeEventLoop: null,
    idleRssMedian: null,
    activePeakRss: null,
  };

  function onArm() {
    windows.armedAt = performance.now();
    rssSamples.length = 0;
    histogram.reset();
  }

  function onT0() {
    const now = performance.now();
    windows.t0At = now;
    windows.idleEventLoop = eventLoopStats(histogram);
    histogram.reset();
    const idleRss = rssSamples
      .filter((sample) => sample.t >= (windows.armedAt ?? 0) && sample.t <= now)
      .map((sample) => sample.rss);
    windows.idleRssMedian = median(idleRss);
  }

  function captureDrain() {
    const now = performance.now();
    windows.drainedAt = now;
    windows.activeEventLoop = eventLoopStats(histogram);
    const activeRss = rssSamples
      .filter((sample) => sample.t >= (windows.t0At ?? 0) && sample.t <= now)
      .map((sample) => sample.rss);
    windows.activePeakRss = activeRss.length > 0 ? Math.max(...activeRss) : null;
    if (windows.activePeakRss === null && windows.t0At !== null) {
      windows.activePeakRss = process.memoryUsage.rss();
    }
  }

  function buildFinalStats() {
    if (windows.t0At !== null && windows.drainedAt === null) {
      windows.activeEventLoop = eventLoopStats(histogram);
      const activeRss = rssSamples
        .filter((sample) => sample.t >= windows.t0At)
        .map((sample) => sample.rss);
      windows.activePeakRss = activeRss.length > 0 ? Math.max(...activeRss) : null;
    }
    const idleRss = windows.idleRssMedian;
    const peakRss = windows.activePeakRss;
    const extraPeak = idleRss !== null && peakRss !== null ? Math.max(0, peakRss - idleRss) : null;
    return {
      counters,
      memory: {
        idleRssBytes: idleRss === null ? null : Math.round(idleRss),
        peakRssBytes: peakRss === null ? null : Math.round(peakRss),
        extraPeakRssBytes: extraPeak === null ? null : Math.round(extraPeak),
      },
      eventLoop: {
        idle: windows.idleEventLoop,
        active: windows.activeEventLoop,
      },
      windows: {
        armedAt: windows.armedAt,
        t0At: windows.t0At,
        drainedAt: windows.drainedAt,
      },
    };
  }

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(rssTimer);
    histogram.disable();
    try {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    } catch {
      // ignore
    }
    for (const dispose of disposers.splice(0)) {
      try {
        await dispose();
      } catch {
        // ignore
      }
    }
    ManifestStore.prototype.savePurgeQueue = originalSavePurgeQueue;
    SessionRecycleService.prototype._rescanForRetainedImages = originalRescan;
    if (typeof originalWorkerScanEntry === "function") {
      SessionRecycleService.prototype._workerScanEntry = originalWorkerScanEntry;
    }
    SessionRecycleService.prototype._workerCleanupEntries = originalWorkerCleanupEntries;
    ManifestStore.prototype.saveCleanupBacklog = originalSaveCleanupBacklog;
  }

  await new Promise((resolve) => {
    const onMessage = async (message) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "arm") onArm();
      else if (message.type === "t0") onT0();
      else if (message.type === "finish") {
        process.off("message", onMessage);
        const finalStats = buildFinalStats();
        send({ type: "final", ...finalStats });
        await shutdown();
        resolve();
        setTimeout(() => process.exit(0), 10).unref?.();
      }
    };
    process.on("message", onMessage);
    process.once("disconnect", () => {
      void shutdown().then(() => process.exit(0));
    });
    process.once("SIGTERM", () => {
      void shutdown().then(() => process.exit(0));
    });
    send({ type: "ready", port });
  });
}

async function main() {
  const configPath = process.argv[2];
  if (!configPath) throw new Error("missing config path");
  const config = JSON.parse(await fsp.readFile(configPath, "utf8"));
  await runHost(config);
}

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(1);
  });
}
