/**
 * DSH writes projection cache checkpoints asynchronously when a session is
 * disposed. A purge can therefore unlink the cache file and still have an
 * older in-memory write land afterwards and recreate it. Keep a lifecycle
 * tombstone on the cache's own table so late writes for the purged session
 * are ignored, and delete the current checkpoint through the same table.
 */
const guards = new WeakMap();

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
    guard = { removed: new Map() };
    const originalPut = table.put;
    table.put = function (key, record) {
      const blocked = guard.removed.get(key);
      if (blocked && blocked.has(lifecycleKey(record?.identity))) {
        return Promise.resolve();
      }
      return originalPut.call(this, key, record);
    };
    guards.set(table, guard);
  }

  const previous = guard.removed.get(sessionId);
  const blocked = new Set(previous ?? []);
  for (const identity of [table.get(sessionId)?.identity, ...identities]) {
    const key = lifecycleKey(identity);
    if (key !== undefined) blocked.add(key);
  }
  if (blocked.size === 0) {
    throw new Error(`cannot determine lifecycle identity for ${sessionId}`);
  }
  guard.removed.set(sessionId, blocked);
  return {
    remove: () => table.delete(sessionId),
    rollback() {
      if (guard.removed.get(sessionId) !== blocked) return;
      if (previous) guard.removed.set(sessionId, previous);
      else guard.removed.delete(sessionId);
    },
  };
}
