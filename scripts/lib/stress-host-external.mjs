#!/usr/bin/env node
// Host child for running a tagged/archived plugin checkout in isolation.
// Used by the historical version comparison (v2.1.2 vs v3.0.2).

import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const OWNER = { principal: { kind: "owner" } };

function send(message) {
  if (typeof process.send === "function" && process.connected) {
    try {
      process.send(message);
    } catch {
      // Parent may have gone away during shutdown.
    }
  }
}

async function main() {
  const configPath = process.argv[2];
  if (!configPath) throw new Error("missing config path");
  const config = JSON.parse(await fsp.readFile(configPath, "utf8"));
  const plugin = await import(pathToFileURL(path.join(config.moduleRoot, "index.js")).href);
  if (typeof plugin.apply !== "function") throw new Error("external plugin apply() is unavailable");

  const projectionRows = new Map();
  const projectionTable = {
    get: (sessionId) => projectionRows.get(sessionId),
    put: async (sessionId, record) => {
      projectionRows.set(sessionId, record);
    },
    delete: async (sessionId) => projectionRows.delete(sessionId),
  };
  const routes = [];
  const disposers = [];
  const ctx = {
    sessions: {
      get: () => undefined,
      flush: async () => true,
      store: new Map(),
      clear: () => {},
      refresh: async () => {},
    },
    agents: { get: () => undefined, store: new Map(), detachEntered: () => {} },
    sessionPersistence: {
      list: async () => (config.snapshot ? [config.snapshot] : []),
      root: config.sessionRoot,
      tracker: { writers: new Map(), openHandles: new Set() },
      coordinator: { states: new Map(), retirements: new Map() },
    },
    workspaceRegistry: {
      list: () => [],
      get: () => undefined,
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      pinSession: async () => {},
      unpinSession: async () => {},
    },
    sessionProjectionCache: { requireTable: () => projectionTable, dirty: new Map() },
    async waterfall() {
      return [];
    },
    emit() {},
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

  plugin.apply(ctx, { dshHome: config.dshHome, sessionRoot: config.sessionRoot });
  if (routes.length !== 1) throw new Error(`external plugin must register one route, got ${routes.length}`);

  const server = http.createServer((req, res) => {
    Promise.resolve(routes[0].handler(req, res, OWNER)).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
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

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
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
  }

  await new Promise((resolve) => {
    const onMessage = async (message) => {
      if (!message || typeof message !== "object") return;
      if (message.type === "finish") {
        process.off("message", onMessage);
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

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exit(1);
});
