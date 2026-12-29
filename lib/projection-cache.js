/**
 * DSH writes projection cache checkpoints asynchronously when a session is
 * disposed. A purge can therefore unlink the cache file and still have an
 * older in-memory write land afterwards and recreate it. Keep a lifecycle
 * tombstone on the cache's own table so late writes for the purged session
 * are ignored, and delete the current checkpoint through the same table.
 *
 * Tombstones are reclaimed lazily only after `remove()` has completed, no
 * tracked `cache.write()` is in flight for that session, the session is not
 * present in `cache.dirty`, and a conservative grace window has elapsed since
 * completion (or since the last blocked late write).
 */
const guards = new WeakMap();
// A fresh client module instance (HMR/reload) must reuse the wrapper already
// installed on a shared cache table instead of wrapping the wrapper again.
const GUARD_MARK = Symbol.for("dsh-session-record-recycle.projection-cache-guard");
const WRITE_GUARD_MARK = Symbol.for("dsh-session-record-recycle.projection-cache-write-guard");
const DEFAULT_TOMBSTONE_TTL_MS = 10 * 60 * 1000;

function cacheTable(cache) {
  if (!cache) return undefined;
  try {
    if (typeof cache.requireTable === "function") return cache.requireTable();
  } catch {
    // Fall through to the exported table property.
  }
  return cache.table;
}

function hasDirtySession(cache, sessionId) {
  const dirty = cache?.dirty;
  if (!(dirty instanceof Map)) return false;
  for (const session of dirty.keys()) {
    if (session?.id === sessionId || session?.header?.id === sessionId) return true;
  }
  return false;
}

function normalizeBlockedMap(guard, sessionId) {
  const existing = guard.removed.get(sessionId);
  if (!existing) return undefined;
  if (existing instanceof Map) return existing;
  // Upgrade legacy Set-based entries left by an earlier module revision.
  const upgraded = new Map();
  for (const key of existing) {
    upgraded.set(key, { state: "active", reclaimAfter: Infinity });
  }
  guard.removed.set(sessionId, upgraded);
  return upgraded;
}

function installWriteTracker(cache, guard, ttlMs) {
  if (!cache || typeof cache.write !== "function") return;
  if (cache.write[WRITE_GUARD_MARK] === guard) return;
  const originalWrite = cache.write;
  const wrappedWrite = function (session, ...rest) {
    const sessionId = session?.id ?? session?.header?.id;
    if (typeof sessionId === "string" && sessionId.length > 0) {
      const count = (guard.inFlightWrites.get(sessionId) ?? 0) + 1;
      guard.inFlightWrites.set(sessionId, count);
      const finalize = () => {
        const remaining = (guard.inFlightWrites.get(sessionId) ?? 1) - 1;
        if (remaining > 0) {
          guard.inFlightWrites.set(sessionId, remaining);
          return;
        }
        guard.inFlightWrites.delete(sessionId);
        // Once all tracked in-flight writes finish, start the grace countdown
        // for any removable tombstones that were waiting on them.
        const blocked = normalizeBlockedMap(guard, sessionId);
        if (!blocked) return;
        const deadline = Date.now() + (guard.ttlMs ?? ttlMs);
        for (const entry of blocked.values()) {
          if (entry.state === "removable" && !Number.isFinite(entry.reclaimAfter)) {
            entry.reclaimAfter = deadline;
          }
        }
      };
      try {
        return Promise.resolve(originalWrite.call(this, session, ...rest)).finally(finalize);
      } catch (error) {
        finalize();
        throw error;
      }
    }
    return originalWrite.call(this, session, ...rest);
  };
  wrappedWrite[WRITE_GUARD_MARK] = guard;
  cache.write = wrappedWrite;
}

function pruneGuard(guard, cache, now = Date.now()) {
  let reclaimed = 0;
  for (const sessionId of [...guard.removed.keys()]) {
    if ((guard.inFlightWrites.get(sessionId) ?? 0) > 0) continue;
    if (hasDirtySession(cache, sessionId)) continue;
    const blocked = normalizeBlockedMap(guard, sessionId);
    if (!blocked) continue;
    for (const [key, entry] of [...blocked.entries()]) {
      if (entry.state === "removable" && now >= entry.reclaimAfter) {
        blocked.delete(key);
        reclaimed += 1;
      }
    }
    if (blocked.size === 0) guard.removed.delete(sessionId);
  }
  return reclaimed;
}

export function lifecycleFromHeader(header) {
  if (!header || typeof header !== "object") return undefined;
  return {
    createdAt: header.createdAt,
    cwd: header.cwd ?? null,
    isSeeded: header.isSeeded === true,
  };
}

export function lifecycleKey(identity) {
  if (!identity || !Number.isSafeInteger(identity.createdAt)) return undefined;
  return JSON.stringify([
    identity.createdAt,
    identity.cwd ?? null,
    identity.isSeeded === true,
  ]);
}

export function pruneProjectionCacheGuards(cache, now = Date.now()) {
  const table = cacheTable(cache);
  const guard = table ? (guards.get(table) ?? table.put?.[GUARD_MARK]) : undefined;
  if (!guard) return 0;
  guard.inFlightWrites ??= new Map();
  return pruneGuard(guard, cache, now);
}

export function beginProjectionCacheDeletion(cache, sessionId, identities = [], options = {}) {
  const table = cacheTable(cache);
  if (!table || typeof table.get !== "function" || typeof table.put !== "function" ||
      typeof table.delete !== "function") {
    throw new Error("sessionProjectionCache table is unavailable");
  }

  const ttlMs = Number.isFinite(options.tombstoneTtlMs) && options.tombstoneTtlMs >= 0
    ? Math.floor(options.tombstoneTtlMs)
    : DEFAULT_TOMBSTONE_TTL_MS;
  const now = Number.isFinite(options.now) ? options.now : Date.now();

  let guard = guards.get(table);
  if (!guard) {
    guard = table.put?.[GUARD_MARK];
    if (!guard) {
      guard = { removed: new Map(), inFlightWrites: new Map(), ttlMs };
      const originalPut = table.put;
      const wrapper = function (key, record) {
        const blocked = normalizeBlockedMap(guard, key);
        const lk = lifecycleKey(record?.identity);
        const entry = blocked && lk !== undefined ? blocked.get(lk) : undefined;
        if (entry) {
          // A late write just arrived: extend the grace window so subsequent
          // retries or out-of-order writes for the same lifecycle stay blocked.
          if (entry.state === "removable") {
            entry.reclaimAfter = Math.max(entry.reclaimAfter, Date.now() + (guard.ttlMs ?? DEFAULT_TOMBSTONE_TTL_MS));
          }
          return Promise.resolve();
        }
        return originalPut.call(this, key, record);
      };
      wrapper[GUARD_MARK] = guard;
      table.put = wrapper;
    } else {
      guard.inFlightWrites ??= new Map();
      guard.ttlMs ??= ttlMs;
    }
    guards.set(table, guard);
  }
  installWriteTracker(cache, guard, ttlMs);
  if (options.skipPrune !== true) pruneGuard(guard, cache, now);

  const targets = new Set(identities.map(lifecycleKey).filter((key) => key !== undefined));
  if (targets.size === 0) {
    throw new Error(`cannot determine lifecycle identity for ${sessionId}`);
  }

  const previous = normalizeBlockedMap(guard, sessionId);
  const previousSnapshot = previous ? new Map(previous) : null;
  const blocked = previous ? new Map(previous) : new Map();
  const createdEntries = new Map();
  for (const key of targets) {
    const entry = { state: "active", reclaimAfter: Infinity };
    blocked.set(key, entry);
    createdEntries.set(key, entry);
  }
  guard.removed.set(sessionId, blocked);

  return {
    async remove() {
      // A reused session ID can already point to a different checkpoint.
      const row = table.get(sessionId);
      const removedRow = !(row && !targets.has(lifecycleKey(row.identity)));
      if (removedRow) {
        await table.delete(sessionId);
      }
      // `table.delete` has drained the domain write chain. Allow lazy
      // reclamation once tracked in-flight writes and the grace window finish.
      const hasInFlight = (guard.inFlightWrites.get(sessionId) ?? 0) > 0 || hasDirtySession(cache, sessionId);
      const reclaimAfter = hasInFlight ? Infinity : Date.now() + ttlMs;
      for (const entry of createdEntries.values()) {
        entry.state = "removable";
        entry.reclaimAfter = reclaimAfter;
      }
      return removedRow;
    },
    rollback() {
      if (guard.removed.get(sessionId) !== blocked) return;
      if (previousSnapshot) guard.removed.set(sessionId, previousSnapshot);
      else guard.removed.delete(sessionId);
    },
  };
}
