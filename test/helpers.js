import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { SessionRecycleService } from "../lib/service.js";

export function hashOf(data) {
  return createHash("sha256").update(data).digest("hex");
}

export async function exists(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

class FakeWorkspace {
  constructor(registry, id, sessionIds) {
    this.registry = registry;
    this.id = id;
    this._sessionIds = [...sessionIds];
  }

  get sessionIds() {
    return [...this._sessionIds];
  }

  async detachSession(sessionId) {
    this.registry.calls.push(["workspace.detachSession", this.id, sessionId]);
    this._sessionIds = this._sessionIds.filter((id) => id !== sessionId);
  }

  async attachSession(sessionId) {
    this.registry.calls.push(["workspace.attachSession", this.id, sessionId]);
    if (!this._sessionIds.includes(sessionId)) this._sessionIds.push(sessionId);
  }
}

class FakeWorkspaceRegistry {
  constructor(calls) {
    this.calls = calls;
    this.byId = new Map();
    this._archived = new Set();
    this._pinned = new Set();
  }

  addWorkspace(id, sessionIds, options = {}) {
    const workspace = new FakeWorkspace(this, id, sessionIds);
    this.byId.set(id, workspace);
    for (const sessionId of options.archived ?? []) this._archived.add(sessionId);
    for (const sessionId of options.pinned ?? []) this._pinned.add(sessionId);
    return workspace;
  }

  list() {
    return [...this.byId.values()];
  }

  get(id) {
    return this.byId.get(id);
  }

  get archivedSessionIds() {
    return [...this._archived];
  }

  get pinnedSessionIds() {
    return [...this._pinned];
  }

  async unarchiveSession(sessionId) {
    this.calls.push(["registry.unarchiveSession", sessionId]);
    this._archived.delete(sessionId);
  }

  async archiveSession(sessionId) {
    this.calls.push(["registry.archiveSession", sessionId]);
    this._archived.add(sessionId);
  }

  async unpinSession(sessionId) {
    this.calls.push(["registry.unpinSession", sessionId]);
    this._pinned.delete(sessionId);
  }

  async pinSession(sessionId) {
    this.calls.push(["registry.pinSession", sessionId]);
    this._pinned.add(sessionId);
  }
}

export async function createWorld(options = {}) {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "dsh-session-record-recycle-test-"));
  const dshHome = path.join(tempRoot, ".dsh");
  const sessionRoot = path.join(dshHome, "sessions");
  await fsp.mkdir(sessionRoot, { recursive: true });

  const calls = [];
  const snapshots = [];
  const liveSessions = new Map();
  const sessionEntries = new Map();
  const agents = new Map();
  const agentEntries = new Map();
  const registry = new FakeWorkspaceRegistry(calls);

  const tracker = {
    writers: new Map(),
    openHandles: new Set(),
  };
  const coordinator = {
    states: new Map(),
    retirements: new Map(),
  };
  const projectionRows = new Map();
  const projectionTable = {
    get: (sessionId) => projectionRows.get(sessionId),
    put: async (sessionId, record) => {
      projectionRows.set(sessionId, record);
    },
    delete: async (sessionId) => projectionRows.delete(sessionId),
  };
  const projectionCache = { requireTable: () => projectionTable };
  const persistence = {
    list: async () => snapshots,
    tracker,
    coordinator,
  };

  const sessions = {
    get: (sessionId) => liveSessions.get(sessionId),
    flush: async (session) => {
      calls.push(["sessions.flush", session.id]);
      return true;
    },
    store: sessionEntries,
    clear: () => calls.push(["sessions.clear"]),
    refresh: async () => calls.push(["sessions.refresh"]),
  };

  const agentsService = {
    get: (sessionId) => agents.get(sessionId),
    store: agentEntries,
    detachEntered: (entry) => {
      calls.push(["agents.detachEntered", entry.id]);
      agents.delete(entry.id);
      agentEntries.delete(entry.id);
    },
  };

  let waterfall = options.waterfall;
  const ctx = {
    sessions,
    agents: agentsService,
    sessionPersistence: persistence,
    workspaceRegistry: registry,
    sessionProjectionCache: projectionCache,
    async waterfall(name, payload, initial) {
      calls.push(["waterfall", name, payload.sessionId]);
      if (typeof waterfall === "function") return waterfall(name, payload, initial);
      return [];
    },
    emit(name, payload) {
      calls.push(["emit", name, payload]);
    },
  };

  const serviceOptions = {
    dshHome,
    sessionRoot,
    activityTimeoutMs: 250,
    teardownTimeoutMs: 250,
    ...(options.serviceOptions ?? {}),
  };
  const services = new Set();
  const createService = (overrides = {}) => {
    const service = new SessionRecycleService(ctx, { ...serviceOptions, ...overrides });
    services.add(service);
    return service;
  };
  const world = {
    tempRoot,
    dshHome,
    sessionRoot,
    calls,
    snapshots,
    liveSessions,
    sessionEntries,
    agents,
    agentEntries,
    registry,
    tracker,
    coordinator,
    projectionRows,
    projectionTable,
    projectionCache,
    persistence,
    ctx,
    serviceOptions,
    service: createService(),

    async cleanup() {
      const drains = [];
      for (const service of services) {
        try {
          drains.push(Promise.resolve(service.dispose()));
        } catch {
          // Ignore cleanup errors in tests.
        }
      }
      await Promise.allSettled(drains);
      await fsp.rm(tempRoot, { recursive: true, force: true });
    },

    newService(overrides = {}) {
      return createService(overrides);
    },

    async purgeBatch(ids) {
      const started = await this.service.purgeBatchPlan({ action: "start", scope: "selected" });
      await this.service.purgeBatchPlan({ action: "add", planId: started.planId, ids });
      const plan = await this.service.purgeBatchPlan({ action: "seal", planId: started.planId });
      return this.service.confirmPurgeBatch(
        plan.planId,
        `test-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      );
    },

    async purgeAll() {
      const plan = await this.service.purgeBatchPlan({ action: "start", scope: "all" });
      return this.service.confirmPurgeBatch(
        plan.planId,
        `test-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      );
    },

    makeLive(sessionId, { activeTurn = false } = {}) {
      const session = {
        id: sessionId,
        ...(activeTurn ? { activeTurn: { startedAt: 1 } } : {}),
      };
      liveSessions.set(sessionId, session);
      sessionEntries.set(sessionId, {
        id: sessionId,
        detach: async () => {
          calls.push(["session.detach", sessionId]);
          liveSessions.delete(sessionId);
          sessionEntries.delete(sessionId);
        },
      });
      return session;
    },

    makeAgent(sessionId, { status = "idle", busy = false } = {}) {
      const agent = {
        id: sessionId,
        status,
        busy,
        async cancel(reason) {
          calls.push(["agent.cancel", sessionId, reason]);
        },
        async whenIdle() {
          calls.push(["agent.whenIdle", sessionId]);
        },
      };
      agents.set(sessionId, agent);
      agentEntries.set(sessionId, { id: sessionId });
      return agent;
    },

    setWaterfall(fn) {
      waterfall = fn;
    },

    snapshotFor(sessionId) {
      return snapshots.find((snapshot) => snapshot.header.id === sessionId);
    },
  };

  return world;
}

export async function addSession(world, options) {
  const {
    id,
    parentSession,
    origin,
    createdAt = 1000 + world.snapshots.length * 1000,
    project = "project-a",
    logName = "session.v4.jsonl",
    lines = [],
    compress = false,
    formatStatus = "current",
    version = 4,
    revision = 1,
    eventCount,
    sizeBytes,
    extraHeader = {},
    createFiles = true,
  } = options;

  const dir = path.join(world.sessionRoot, project, id);
  const logPath = path.join(dir, logName);
  const text = lines
    .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
    .join("\n") + (lines.length > 0 ? "\n" : "");

  if (createFiles) {
    await fsp.mkdir(dir, { recursive: true });
    if (compress) {
      await fsp.writeFile(logPath, zlib.zstdCompressSync(Buffer.from(text, "utf8")));
    } else {
      await fsp.writeFile(logPath, text, "utf8");
    }
  }

  const header = {
    version,
    id,
    createdAt,
    ...(parentSession === undefined ? {} : { parentSession }),
    ...(origin === undefined ? {} : { origin }),
    ...extraHeader,
  };
  const snapshot = {
    header,
    formatStatus,
    revision,
    eventCount: eventCount ?? lines.length,
    sizeBytes: sizeBytes ?? Buffer.byteLength(text, "utf8"),
    location: { kind: "jsonl", path: logPath },
  };
  world.snapshots.push(snapshot);
  return { snapshot, dir, logPath, text };
}

export async function addImageObject(world, content = "image-bytes") {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const hash = hashOf(data);
  const attachmentsRoot = path.join(world.dshHome, "attachments", "v1");
  const objectPath = path.join(attachmentsRoot, "objects", hash.slice(0, 2), hash);
  await fsp.mkdir(path.dirname(objectPath), { recursive: true });
  await fsp.writeFile(objectPath, data);
  return { hash, data, attachmentsRoot, objectPath };
}

export function imageReference(hash) {
  return JSON.stringify({
    type: "message",
    content: [
      {
        type: "image",
        attachment: {
          attachmentId: `sha256:${hash}`,
          mediaType: "image/png",
          bytes: 1,
          width: 1,
          height: 1,
          name: hash,
        },
      },
    ],
  });
}

export async function listTree(root) {
  const result = [];
  async function visit(dir) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full);
      if (entry.isDirectory()) {
        result.push(`${relative}/`);
        await visit(full);
      } else if (entry.isSymbolicLink()) {
        result.push(`${relative}@`);
      } else {
        result.push(relative);
      }
    }
  }
  await visit(root);
  return result.sort();
}

export function assertRecycleError(code) {
  return (error) => {
    if (error?.name !== "RecycleError" || error.code !== code) {
      throw new Error(`预期 RecycleError(${code})，实际是 ${error?.name}:${error?.code}: ${error?.message}`);
    }
    return true;
  };
}
