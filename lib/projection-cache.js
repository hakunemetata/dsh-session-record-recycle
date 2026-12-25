/**
 * DSH writes projection cache checkpoints asynchronously when a session is
 * disposed. A purge can therefore unlink the cache file and still have an
 * older in-memory write land afterwards and recreate it. Keep a lifecycle
 * tombstone on the cache's own table so late writes for the purged session
 * are ignored, and delete the current checkpoint through the same table.
 */
const guards = new WeakMap();
// A fresh client module instance (HMR/reload) must reuse the wrapper already
// installed on a shared cache table instead of wrapping the wrapper again.
const GUARD_MARK = Symbol.for("dsh-session-record-recycle.projection-cache-guard");

function cacheTable(cache) {
  if (!cache) return undefined;
  try {
    if (typeof cache.requireTable === "function") return cache.requireTable();
  } catch {
    // Fall through to the exported table property.
  }
  return cache.table;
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

export function beginProjectionCacheDeletion(cache, sessionId, identities = []) {
  const table = cacheTable(cache);
  if (!table || typeof table.get !== "function" || typeof table.put !== "function" ||
      typeof table.delete !== "function") {
    throw new Error("sessionProjectionCache table is unavailable");
  }

  let guard = guards.get(table);
  if (!guard) {
    guard = table.put?.[GUARD_MARK];
    if (!guard) {
      guard = { removed: new Map() };
      const originalPut = table.put;
      const wrapper = function (key, record) {
        const blocked = guard.removed.get(key);
        if (blocked && blocked.has(lifecycleKey(record?.identity))) {
          return Promise.resolve();
        }
        return originalPut.call(this, key, record);
      };
      wrapper[GUARD_MARK] = guard;
      table.put = wrapper;
    }
    guards.set(table, guard);
  }

  const targets = new Set(identities.map(lifecycleKey).filter((key) => key !== undefined));
  if (targets.size === 0) {
    throw new Error(`cannot determine lifecycle identity for ${sessionId}`);
  }
  const previous = guard.removed.get(sessionId);
  const blocked = new Set([...(previous ?? []), ...targets]);
  guard.removed.set(sessionId, blocked);
  return {
    async remove() {
      // A reused session ID can already point to a different checkpoint.
      const row = table.get(sessionId);
      if (row && !targets.has(lifecycleKey(row.identity))) return false;
      await table.delete(sessionId);
      return true;
    },
    rollback() {
      if (guard.removed.get(sessionId) !== blocked) return;
      if (previous) guard.removed.set(sessionId, previous);
      else guard.removed.delete(sessionId);
    },
  };
}
