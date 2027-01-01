import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";

import { RecycleError } from "./errors.js";
import { buildDeletionGroup, planTokenFor } from "./graph.js";
import {
  collectSessionLogFiles,
  isSessionLogFilename,
  readFirstSessionLogRecord,
  scanSessionDirectories,
  scanSessionDirectoriesIncremental,
  scanStorageReferences,
  scanStorageReferencesIncremental,
  removeExclusiveImageObjects,
} from "./attachments.js";
import {
  assertContainedPath,
  assertRestoreDestination,
  assertSessionDirectory,
  resolveStoredRelative,
} from "./path-guard.js";
import {
  JOURNAL_VERSION,
  MANIFEST_VERSION,
  ManifestStore,
  PURGE_BATCH_JOURNAL_VERSION,
  PURGE_JOURNAL_VERSION,
  defaultSettings,
  hasValidDeadline,
} from "./manifest.js";
import {
  beginProjectionCacheDeletion,
  lifecycleFromHeader,
  lifecycleKey,
  pruneProjectionCacheGuards,
} from "./projection-cache.js";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;
const PREVIEW_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const TRASH_ID_PATTERN = /^r-[a-zA-Z0-9-]{1,100}$/;
const DEFAULT_SESSION_ROOT_NAME = "sessions";
const RECYCLE_DATA_DIR_NAME = "session-recycle";
const CLEANUP_RETRY_BASE_MS = 30_000;
const CLEANUP_RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const CLEANUP_RETRY_MAX_ATTEMPTS = 10;
const CLEANUP_COALESCE_MS = 50;
const EPOCH_RETRY_DELAY_MS = 1000;
const CLEANUP_WARNING_LIMIT = 30;
const CLEANUP_WARNING_CHARS = 600;
const WORKER_BATCH_SIZE = 20;
const DEFAULT_STARTUP_SWEEP_DELAY_MS = 1_500;
const IDLE_SWEEP_INTERVAL_MS = 300_000;
const MIN_RESCHEDULE_DELAY_MS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_RETENTION_COMMIT_CHUNK_SIZE = 50;
const PLAN_TTL_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CLOCK_ROLLBACK_TOLERANCE_MS = 10 * 60 * 1000;
const FUTURE_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_TRUSTED_FORWARD_JUMP_MS = 365 * DAY_MS;
const MONOTONIC_FORWARD_TOLERANCE_MS = 5 * 60 * 1000;
const WATERMARK_INTERVAL_MS = 60_000;
const MIN_RETENTION_TIME_MS = Date.parse("2020-01-01T00:00:00Z");
const PAUSE_WARNINGS = {
  "invalid-settings": "自动清理设置损坏，自动清理已暂停，请先重置为一直保留",
  "invalid-time": "系统时间无效，自动清理已暂停，请核对系统时间",
  "clock-rollback": "系统时间早于上次记录，自动清理已暂停，请核对系统时间",
  "clock-jump": "系统时间出现异常跳变，自动清理已暂停，请核对系统时间",
  "clock-watermark-persist-failed": "可信时间水位保存失败，自动清理已暂停，将在下次检查时重试",
};
// A module reload must join the queue already writing to the same bin.
const queueKey = Symbol.for("dsh-session-record-recycle.pending-transactions");
const pendingTransactions = (globalThis[queueKey] ??= new Map());

function cleanLabel(value, fallback) {
  if (typeof value !== "string") return fallback;
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
  return normalized.length > 0 ? normalized : fallback;
}

function withTimeout(operation, timeoutMs, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([Promise.resolve(operation), timeout]).finally(() => clearTimeout(timer));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function pushUnique(list, value) {
  if (!list.includes(value)) list.push(value);
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function cleanupWarningsForBacklog(warnings) {
  return warnings
    .slice(0, CLEANUP_WARNING_LIMIT)
    .map((warning) => String(warning).slice(0, CLEANUP_WARNING_CHARS));
}

function validRetentionTime(now) {
  return Number.isFinite(now) && now >= MIN_RETENTION_TIME_MS &&
    Number.isFinite(new Date(now + 30 * DAY_MS).getTime());
}

function assertRetentionDays(days) {
  if (days !== null && ![7, 14, 30].includes(days)) {
    throw new RecycleError("invalid-retention-days", "保留期只能选择 7、14、30 天或一直保留", { status: 400 });
  }
}

function hasRetentionFields(item) {
  return Object.hasOwn(item, "expiresAt") || Object.hasOwn(item, "retentionPolicyVersion");
}

function withoutDeadline({ expiresAt, retentionPolicyVersion, ...item }) {
  return item;
}

function pauseEventId(...basis) {
  return createHash("sha256").update(JSON.stringify(basis)).digest("hex");
}

async function pathKind(target) {
  try {
    const stat = await fsp.lstat(target);
    if (stat.isSymbolicLink()) return "other";
    return stat.isDirectory() ? "directory" : "other";
  } catch (error) {
    if (error?.code === "ENOENT") return "missing";
    throw error;
  }
}

/**
 * Host-side owner of the recycle bin. All destructive operations are
 * serialized by one promise chain so two confirmations cannot race each other.
 */
export class SessionRecycleService {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    this.dshHome = path.resolve(options.dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh"));
    this.store = options.store ?? new ManifestStore(
      path.join(this.dshHome, RECYCLE_DATA_DIR_NAME),
      { boundaryRoot: this.dshHome },
    );
    this.sessionRoot = typeof options.sessionRoot === "string"
      ? path.resolve(options.sessionRoot)
      : null;
    this.activityTimeoutMs = Number.isFinite(options.activityTimeoutMs)
      ? options.activityTimeoutMs
      : 5_000;
    this.teardownTimeoutMs = Number.isFinite(options.teardownTimeoutMs)
      ? options.teardownTimeoutMs
      : 3_000;
    this.onStep = typeof options.onStep === "function" ? options.onStep : null;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.monotonicNow = typeof options.monotonicNow === "function" ? options.monotonicNow : () => performance.now();
    this.workerBatchSize = Number.isInteger(options.workerBatchSize) && options.workerBatchSize >= 1
      ? options.workerBatchSize
      : WORKER_BATCH_SIZE;
    this.workerScanBatchSize = Number.isInteger(options.workerScanBatchSize) &&
      options.workerScanBatchSize >= 1
      ? options.workerScanBatchSize
      : this.workerBatchSize;
    this.retentionCommitChunkSize = Number.isInteger(options.retentionCommitChunkSize) &&
      options.retentionCommitChunkSize >= 1
      ? options.retentionCommitChunkSize
      : DEFAULT_RETENTION_COMMIT_CHUNK_SIZE;
    this.maxTimeoutMs = Number.isFinite(options.maxTimeoutMs) && options.maxTimeoutMs >= 1
      ? Math.floor(options.maxTimeoutMs)
      : MAX_TIMEOUT_MS;
    const explicitTickCap = Number.isFinite(options.cleanupRetryTickMs) && options.cleanupRetryTickMs >= 1
      ? Math.floor(options.cleanupRetryTickMs)
      : null;
    this.cleanupRetryTickMs = explicitTickCap;
    this.startupSweepDelayMs = Number.isFinite(options.startupSweepDelayMs) && options.startupSweepDelayMs >= 0
      ? Math.floor(options.startupSweepDelayMs)
      : Math.min(DEFAULT_STARTUP_SWEEP_DELAY_MS, explicitTickCap ?? DEFAULT_STARTUP_SWEEP_DELAY_MS);
    this.idleSweepIntervalMs = Number.isFinite(options.idleSweepIntervalMs) && options.idleSweepIntervalMs >= 1
      ? Math.floor(options.idleSweepIntervalMs)
      : IDLE_SWEEP_INTERVAL_MS;
    this.planTtlMs = Number.isFinite(options.planTtlMs) && options.planTtlMs >= 1
      ? Math.floor(options.planTtlMs)
      : PLAN_TTL_MS;
    this.manifest = null;
    this.journal = undefined;
    this.settings = null;
    this.settingsError = null;
    this.queue = Promise.resolve();
    this.disposed = false;
    this.managementPending = false;
    this.cleanupPending = false;
    this.lastPurgeCleanup = null;
    this.cleanupRetryTimer = null;
    this._workerScheduleTimer = null;
    this._schedulerRunning = false;
    this._sweepPromise = null;
    this._sweepPending = false;
    this._nextWakeDelayMs = null;
    this._cleanupCoalesceTimer = null;
    this._pendingPurgeCleanups = [];
    this._itemGuards = new Map();
    this._plans = new Map();
    this._recentCommits = new Map();
    this._mutationEpoch = 0;
    this._workerPromise = null;
    this._workerActive = false;
    this._workerScheduled = false;
    this._legacyChecked = false;
    this._clockAnchor = null;
    this._lastClockPause = null;
    this._retryDeadlines = new Map();
    this._retainedScanCache = null;
    this._statusCache = {
      manifestSig: null,
      queueSig: null,
      settingsSig: null,
      journalSig: null,
      manifestSummary: null,
      queueSummary: null,
      sortedTrash: null,
    };
    this._summaryManifestRef = null;
    this._statusRefreshPromise = null;
    this.cleanupCoalesceMs = Number.isFinite(options.cleanupCoalesceMs) && options.cleanupCoalesceMs >= 0
      ? Math.floor(options.cleanupCoalesceMs)
      : CLEANUP_COALESCE_MS;
    this.cleanupRetryBaseMs = Number.isFinite(options.cleanupRetryBaseMs) && options.cleanupRetryBaseMs >= 1
      ? Math.floor(options.cleanupRetryBaseMs)
      : CLEANUP_RETRY_BASE_MS;
    this.cleanupRetryMaxMs = Number.isFinite(options.cleanupRetryMaxMs) && options.cleanupRetryMaxMs >= 1
      ? Math.max(this.cleanupRetryBaseMs, Math.floor(options.cleanupRetryMaxMs))
      : CLEANUP_RETRY_MAX_MS;
    this.cleanupRetryMaxAttempts = Number.isInteger(options.cleanupRetryMaxAttempts) &&
      options.cleanupRetryMaxAttempts >= 1
      ? options.cleanupRetryMaxAttempts
      : CLEANUP_RETRY_MAX_ATTEMPTS;
  }

  _storeMethodIntact(name) {
    const store = this.store;
    if (!store || typeof store[name] !== "function") return false;
    const proto = Object.getPrototypeOf(store);
    return !proto || store[name] === proto[name];
  }

  async _statDataFileSig(filename) {
    const store = this.store;
    let filePath;
    if (typeof store._assertSafeFile === "function") {
      const safe = await store._assertSafeFile(filename, { allowMissing: true });
      if (!safe.exists) return "ENOENT";
      filePath = safe.path;
    } else {
      filePath = path.join(store.dataDir, filename);
    }
    let stat;
    try {
      stat = await fsp.lstat(filePath, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") return "ENOENT";
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new RecycleError("unsafe-session-path",
        "回收站数据文件包含符号链接或非普通文件，已拒绝操作", { status: 409 });
    }
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }

  async _readDataFileSigs() {
    const [manifest, queue, settings, journal] = await Promise.all([
      this._statDataFileSig("manifest.json"),
      this._statDataFileSig("purge-queue.json"),
      this._statDataFileSig("settings.json"),
      this._statDataFileSig("journal.json"),
    ]);
    return { manifest, queue, settings, journal };
  }

  async _refreshCacheAfterWrite() {
    try {
      const sigs = await this._readDataFileSigs();
      this._statusCache.manifestSig = sigs.manifest;
      this._statusCache.queueSig = sigs.queue;
      this._statusCache.settingsSig = sigs.settings;
      this._statusCache.journalSig = sigs.journal;
    } catch {
      this._statusCache.manifestSig = null;
      this._statusCache.queueSig = null;
      this._statusCache.settingsSig = null;
      this._statusCache.journalSig = null;
    }
  }

  async _persistQueue(queue) {
    await this.store.savePurgeQueue(queue);
    this._rebuildQueueSummary(queue);
    await this._refreshCacheAfterWrite();
  }

  async _persistManifest(manifest) {
    await this.store.save(manifest);
    this._statusCache.manifestSig = null;
  }

  async _persistSettings(settings) {
    await this.store.saveSettings(settings);
    this._statusCache.settingsSig = null;
  }

  _rebuildManifestSummary(manifest) {
    const items = Array.isArray(manifest?.items) ? manifest.items : [];
    let totalSessions = 0;
    let totalBytes = 0;
    let malformedDeadlineCount = 0;
    let earliestExpiresAtMs = null;
    const deletedAts = [];
    for (const item of items) {
      totalSessions += Array.isArray(item.sessionIds) ? item.sessionIds.length : 0;
      totalBytes += Number.isFinite(item.totalBytes) ? item.totalBytes : 0;
      const malformed = hasRetentionFields(item) && !hasValidDeadline(item);
      if (malformed) {
        malformedDeadlineCount += 1;
      } else {
        const deletedAt = Date.parse(item.deletedAt);
        if (Number.isFinite(deletedAt)) deletedAts.push(deletedAt);
      }
      if (hasValidDeadline(item)) {
        const expiresAt = Date.parse(item.expiresAt);
        if (Number.isFinite(expiresAt) &&
            (earliestExpiresAtMs === null || expiresAt < earliestExpiresAtMs)) {
          earliestExpiresAtMs = expiresAt;
        }
      }
    }
    deletedAts.sort((a, b) => b - a);
    this._statusCache.manifestSummary = {
      revision: Number.isInteger(manifest?.revision) ? manifest.revision : 0,
      totalItems: items.length,
      totalSessions,
      totalBytes,
      malformedDeadlineCount,
      nonMalformedDeletedAtDesc: deletedAts,
      earliestExpiresAtMs,
    };
    this._summaryManifestRef = manifest;
    this._statusCache.sortedTrash = null;
  }

  _getManifestSummary() {
    if (this._summaryManifestRef !== this.manifest || !this._statusCache.manifestSummary) {
      this._rebuildManifestSummary(this.manifest ?? { version: MANIFEST_VERSION, revision: 0, items: [] });
    }
    return this._statusCache.manifestSummary;
  }

  _rebuildQueueSummary(queue) {
    const entries = Array.isArray(queue?.entries) ? queue.entries : [];
    let stalledCount = 0;
    let retryCount = 0;
    let earliestNextRetryAt = null;
    let earliestNextRetryMs = null;
    for (const entry of entries) {
      if (entry.needsAttention === true) stalledCount += 1;
      if (Number.isInteger(entry.attempts) && entry.attempts > 0) retryCount += 1;
      const nextAt = Date.parse(entry.nextRetryAt);
      if (Number.isFinite(nextAt) &&
          (earliestNextRetryMs === null || nextAt < earliestNextRetryMs)) {
        earliestNextRetryMs = nextAt;
        earliestNextRetryAt = entry.nextRetryAt;
      }
    }
    const summary = {
      pendingCount: entries.length,
      stalledCount,
      retryCount,
      earliestNextRetryAt,
      earliestNextRetryMs,
    };
    this._statusCache.queueSummary = summary;
    return summary;
  }

  _cleanupResultFromSummary(summary) {
    const safe = summary ?? {
      pendingCount: 0,
      stalledCount: 0,
      retryCount: 0,
      earliestNextRetryAt: null,
      earliestNextRetryMs: null,
    };
    if (safe.pendingCount > 0) {
      if (safe.stalledCount > 0) {
        return {
          status: "needs-attention",
          pendingCount: safe.pendingCount,
          stalledCount: safe.stalledCount,
        };
      }
      if (safe.retryCount > 0) {
        return {
          status: "retry-pending",
          pendingCount: safe.pendingCount,
          nextRetryAt: safe.earliestNextRetryAt,
        };
      }
      return { status: "running", pendingCount: safe.pendingCount };
    }
    if (this.lastPurgeCleanup?.warnings.length) return { status: "unavailable" };
    return { status: this.lastPurgeCleanup ? "complete" : "idle" };
  }

  _buildCleanupPayload() {
    const summary = this._getManifestSummary();
    return {
      cleanup: this._cleanupResultFromSummary(this._statusCache.queueSummary),
      revision: summary.revision,
      totalItems: summary.totalItems,
      totalSessions: summary.totalSessions,
      totalBytes: summary.totalBytes,
      retention: this._retentionSnapshot(),
    };
  }

  async _load() {
    // Another instance may have committed or recovered the previous operation.
    this.journal = await this.store.loadJournal();
    let reused = false;
    if (!this.journal && this.manifest && this.settings && !this.settingsError &&
        this._storeMethodIntact("load") && this._storeMethodIntact("loadSettings")) {
      try {
        const sigs = await this._readDataFileSigs();
        if (this._statusCache.manifestSig === sigs.manifest &&
            this._statusCache.settingsSig === sigs.settings &&
            this._statusCache.manifestSummary) {
          reused = true;
          this._statusCache.journalSig = sigs.journal;
        }
      } catch {
        reused = false;
      }
    }
    if (!reused) {
      const kind = this.journal?.kind;
      this.manifest = await this.store.load({
        requireExisting: kind === "restore" || kind === "purge" || kind === "purge-batch",
      });
      if (this.journal) await this._recoverJournal();
      await this._migrateState();
      await this._loadSettingsSafe();
      if (this._storeMethodIntact("load") && this._storeMethodIntact("loadSettings")) {
        try {
          const sigs = await this._readDataFileSigs();
          this._statusCache.manifestSig = sigs.manifest;
          this._statusCache.settingsSig = sigs.settings;
          this._statusCache.journalSig = sigs.journal;
        } catch {
          this._statusCache.manifestSig = null;
          this._statusCache.settingsSig = null;
          this._statusCache.journalSig = null;
        }
      }
      this._rebuildManifestSummary(this.manifest);
    }
  }

  async _loadSettingsSafe() {
    try {
      this.settings = await this.store.loadSettings();
      this.settingsError = null;
      this._settingsReadError = null;
    } catch (error) {
      this._settingsReadError = error;
      this.settings = defaultSettings();
      this.settingsError = errorMessage(error);
    }
  }

  async _migrateState() {
    if (this.manifest && this.manifest.version === 1) {
      await this.store.backupManifestV1();
      const migrated = {
        ...this.manifest,
        version: MANIFEST_VERSION,
        revision: 0,
      };
      await this._persistManifest(migrated);
      this.manifest = migrated;
      this._rebuildManifestSummary(this.manifest);
    }
    if (this._legacyChecked) return;
    const backlog = await this.store.loadCleanupBacklog();
    if (backlog.entries.length > 0) {
      const queue = await this.store.loadPurgeQueue();
      const nowIso = new Date(this._now()).toISOString();
      for (const entry of backlog.entries) {
        if (queue.entries.some((candidate) => candidate.item.id === entry.item.id)) continue;
        queue.entries.push({
          commitId: `legacy-${entry.item.id}`,
          source: "legacy-backlog",
          item: entry.item,
          stage: "pending-cleanup",
          candidates: [...new Set(entry.candidates)],
          attempts: entry.attempts,
          createdAt: entry.createdAt || nowIso,
          nextRetryAt: entry.nextRetryAt || nowIso,
          lastWarnings: Array.isArray(entry.lastWarnings) ? entry.lastWarnings : [],
          needsAttention: entry.attempts > this.cleanupRetryMaxAttempts,
        });
      }
      await this._persistQueue(queue);
    }
    await this.store.retireCleanupBacklog();
    this._legacyChecked = true;
  }

  async _loadForMutation() {
    if (this.managementPending) {
      throw new RecycleError("plugin-management-pending", "正在禁用或卸载插件，请稍后重试", { status: 409 });
    }
    await this._load();
    // A committed move/restore can still be waiting for workspace accounting.
    // Keep state readable, but never overwrite the only recovery journal.
    if (this.journal) {
      throw new RecycleError("workspace-registry-unavailable",
        "上次操作正在等待工作区服务恢复，请稍后重试", { status: 503 });
    }
  }

  async managePlugin(option, applyChange) {
    await this._enqueue(async () => {
      if (this.managementPending) {
        throw new RecycleError("plugin-management-pending", "正在禁用或卸载插件，请稍后重试", { status: 409 });
      }
      if (option !== "keep") {
        await this._loadForMutation();
        if (this.manifest.items.length > 0) {
          throw new RecycleError("trash-not-empty", "回收站还有会话，请刷新后处理剩余条目", { status: 409 });
        }
        const { status } = await this._cleanupStatus();
        if (status !== "idle" && status !== "complete") {
          throw new RecycleError("cleanup-not-complete",
            "后台清理尚未完成，请等待清理后重试，或打开回收站查看状态", { status: 409 });
        }
      }
      this.managementPending = true;
    });

    // DSH can await this service's queue when unloading it. Only the
    // preflight goes in the queue, so disposal can drain without deadlocking.
    try {
      return await applyChange();
    } finally {
      this.managementPending = false;
      this._rescheduleSweep();
    }
  }

  async _step(name, detail) {
    if (this.onStep) await this.onStep(name, detail);
  }

  async _clearJournal() {
    await this.store.clearJournal();
    this.journal = null;
    await this._refreshCacheAfterWrite();
  }

  _enqueue(operation) {
    if (this.disposed) {
      return Promise.reject(new RecycleError("recycle-unloading",
        "会话回收站插件正在卸载或重载，请稍后重试", { status: 503 }));
    }
    const directory = this.store.dataDir;
    const previous = pendingTransactions.get(directory) ?? this.queue;
    const run = previous.then(operation);
    const tail = run.catch(() => {}).finally(() => {
      if (pendingTransactions.get(directory) === tail) pendingTransactions.delete(directory);
    });
    pendingTransactions.set(directory, tail);
    this.queue = tail;
    return run;
  }

  dispose() {
    this.disposed = true;
    this.stopCleanupRetries();
    this._retainedScanCache = null;
    return this.queue;
  }

  _now() {
    const value = this.now();
    return Number.isFinite(value) && Number.isFinite(new Date(value + 30 * DAY_MS).getTime())
      ? value : Date.now();
  }

  _trashBoundarySegments(itemId) {
    const dataDir = path.resolve(this.store.dataDir);
    const dshHome = path.resolve(this.dshHome);
    const relative = path.relative(dshHome, dataDir);
    const insideHome = relative.length > 0 && relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    const base = insideHome ? dshHome : dataDir;
    const prefix = insideHome ? relative.split(path.sep) : [];
    const segments = itemId === undefined ? [...prefix, "trash"] : [...prefix, "trash", itemId];
    return { base, segments };
  }

  async _assertTrashRoot({ allowMissing = true } = {}) {
    const { base, segments } = this._trashBoundarySegments();
    return assertContainedPath(base, segments, {
      allowMissing,
      leafKind: "directory",
      code: "unsafe-session-path",
      message: "回收站目录包含符号链接或非目录，已拒绝操作",
    });
  }

  async _assertTrashItemDir(itemId, { allowMissing = false } = {}) {
    const { base, segments } = this._trashBoundarySegments(itemId);
    return assertContainedPath(base, segments, {
      allowMissing,
      leafKind: "directory",
      code: "unsafe-session-path",
      message: "回收站条目目录路径包含符号链接或非目录，已拒绝操作",
    });
  }

  async _removeTrashItemDir(itemId) {
    const checked = await this._assertTrashItemDir(itemId, { allowMissing: true });
    if (!checked.exists) return false;
    await fsp.rm(checked.path, { recursive: true, force: true });
    return true;
  }

  async _recoverJournal() {
    const journal = this.journal;
    if (!journal) return;
    if (journal.kind === "move") await this._recoverMoveJournal(journal);
    else if (journal.kind === "restore") await this._recoverRestoreJournal(journal);
    else if (journal.kind === "purge") await this._recoverPurgeJournal(journal);
    else if (journal.kind === "retention") await this._applyRetentionJournal(journal);
    else if (journal.kind === "purge-batch") await this._recoverPurgeBatchJournal(journal);
  }

  async _recoverPurgeBatchJournal(journal) {
    const items = journal.items;
    const guardsByItem = new Map();
    try {
      const cache = this._service("sessionProjectionCache");
      if (cache) pruneProjectionCacheGuards(cache);
      for (const item of items) {
        guardsByItem.set(item.id, await this._beginProjectionCacheGuards(item, { skipPrune: true }));
      }
    } catch (cause) {
      for (const guards of guardsByItem.values()) {
        for (const guard of [...guards].reverse()) guard.rollback();
      }
      throw new RecycleError("projection-cache-protection-unavailable",
        "无法重新建立投影缓存删除保护，未继续删除", { status: 500, cause });
    }
    try {
      const queue = await this.store.loadPurgeQueue();
      const nowIso = new Date(this._now()).toISOString();
      let queueChanged = false;
      for (const item of items) {
        if (queue.entries.some((entry) => entry.item.id === item.id)) continue;
        queue.entries.push({
          commitId: journal.commitId,
          source: journal.source,
          item,
          stage: "pending-dir",
          candidates: null,
          attempts: 0,
          createdAt: journal.createdAt || nowIso,
          nextRetryAt: nowIso,
          lastWarnings: [],
          needsAttention: false,
        });
        queueChanged = true;
      }
      if (queueChanged) await this._persistQueue(queue);
      const ids = new Set(items.map((item) => item.id));
      if (this.manifest.items.some((item) => ids.has(item.id))) {
        const next = {
          ...this.manifest,
          version: MANIFEST_VERSION,
          revision: (this.manifest.revision ?? 0) + 1,
          items: this.manifest.items.filter((item) => !ids.has(item.id)),
        };
        await this._persistManifest(next);
        this.manifest = next;
        this._rebuildManifestSummary(this.manifest);
        this._mutationEpoch += 1;
        this._retainedScanCache = null;
        await this._refreshCacheAfterWrite();
      }
      for (const [id, guards] of guardsByItem) this._itemGuards.set(id, guards);
      await this._clearJournal();
    } catch (error) {
      for (const guards of guardsByItem.values()) {
        for (const guard of [...guards].reverse()) guard.rollback();
      }
      throw error;
    }
  }

  async _rollbackRoot(journal) {
    const root = await this._currentSessionRoot();
    if (path.resolve(journal.root) !== root) {
      throw new RecycleError("journal-recovery-ambiguous",
        "未完成操作的会话根目录已变更，无法安全回滚", { status: 409 });
    }
    return root;
  }

  async _recoverMoveJournal(journal) {
    const item = journal.item;
    if (this.manifest.items.some((candidate) => candidate.id === item.id)) {
      // The manifest rename was durable. The only non-critical tail work is
      // workspace accounting; re-running it is safe and checks are internal.
      const warnings = await this._detachWorkspaces(item);
      if (warnings.includes("workspace-registry-unavailable")) return;
      await this._clearJournal();
      return;
    }
    const root = await this._rollbackRoot(journal);
    const checkedTrash = await this._assertTrashItemDir(item.id, { allowMissing: true });
    const trashDir = checkedTrash.exists ? checkedTrash.path : null;
    // Rollback removes the empty item directory before clearing the journal.
    // In that gap every member must already be back at its original path.
    for (const member of item.members) {
      const original = await assertRestoreDestination(root, member.relative);
      const trashed = trashDir === null
        ? null
        : await assertRestoreDestination(trashDir, member.relative);
      const originalKind = await pathKind(original);
      const trashKind = trashed === null ? "missing" : await pathKind(trashed);
      if (originalKind === "directory" && trashKind === "missing") continue;
      if (originalKind === "missing" && trashKind === "directory") {
        await fsp.mkdir(path.dirname(original), { recursive: true });
        await assertRestoreDestination(root, member.relative);
        await fsp.rename(trashed, original);
        continue;
      }
      throw new RecycleError(
        "journal-recovery-ambiguous",
        "检测到未完成的移入操作，无法自动确认会话目录位置；未继续执行删除",
        {
          status: 500,
          details: { sessionId: member.sessionId, originalKind, trashKind },
        },
      );
    }
    await this._removeTrashItemDir(item.id).catch(() => {});
    await this._clearJournal();
  }

  async _recoverRestoreJournal(journal) {
    const item = journal.item;
    const stillTrashed = this.manifest.items.some((candidate) => candidate.id === item.id);
    if (!stillTrashed) {
      // The restore committed. Re-apply workspace accounting in case the
      // previous process stopped immediately after the manifest rename.
      const root = await this._rollbackRoot(journal);
      const checkedTrash = await this._assertTrashItemDir(item.id, { allowMissing: true });
      await this._assertRestoredDirectories(root, checkedTrash.path, item);
      const warnings = await this._reattachWorkspaces(item);
      if (warnings.includes("workspace-registry-unavailable")) return;
      await this._removeEmptyTrashItem(item);
      await this._clearJournal();
      return;
    }
    const root = await this._rollbackRoot(journal);
    const checkedTrash = await this._assertTrashItemDir(item.id, { allowMissing: false });
    const trashDir = checkedTrash.path;
    for (const member of item.members) {
      const original = await assertRestoreDestination(root, member.relative);
      const trashed = await assertRestoreDestination(trashDir, member.relative);
      const originalKind = await pathKind(original);
      const trashKind = await pathKind(trashed);
      if (originalKind === "missing" && trashKind === "directory") continue;
      if (originalKind === "directory" && trashKind === "missing") {
        await fsp.mkdir(path.dirname(trashed), { recursive: true });
        await assertRestoreDestination(trashDir, member.relative);
        await fsp.rename(original, trashed);
        continue;
      }
      throw new RecycleError(
        "journal-recovery-ambiguous",
        "检测到未完成的恢复操作，无法自动确认会话目录位置；请查看回收站后重试",
        {
          status: 500,
          details: { sessionId: member.sessionId, originalKind, trashKind },
        },
      );
    }
    await this._clearJournal();
  }

  async _assertRestoredDirectories(root, trashDir, item) {
    for (const member of item.members) {
      const original = await assertRestoreDestination(root, member.relative);
      const originalKind = await pathKind(original);
      const trashKind = trashDir === null ? "missing"
        : await pathKind(await assertRestoreDestination(trashDir, member.relative));
      if (originalKind !== "directory" || trashKind !== "missing") {
        throw new RecycleError("journal-recovery-ambiguous",
          "无法确认整组会话已恢复，已保留事务日志和会话目录", {
            status: 409,
            details: { sessionId: member.sessionId, originalKind, trashKind },
          });
      }
    }
  }

  async _removeEmptyTrashItem(item) {
    const checked = await this._assertTrashItemDir(item.id, { allowMissing: true });
    if (!checked.exists) return;
    const trashDir = checked.path;
    const projects = new Set();
    for (const member of item.members) {
      const source = await assertRestoreDestination(trashDir, member.relative);
      projects.add(path.dirname(source));
    }
    // rmdir refuses nonempty directories, including unexpected session data.
    for (const directory of [...projects, trashDir]) {
      try {
        await fsp.rmdir(directory);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
  }

  async _recoverPurgeJournal(journal) {
    if (journal.phase === "preparing") {
      await this._clearJournal();
      return;
    }
    const item = journal.item;
    const checkedItemDir = await this._assertTrashItemDir(item.id, { allowMissing: true });
    const legacy = journal.phase === undefined;
    // Released version 1 wrote its journal before establishing cache guards.
    // A surviving directory can contain the only copy of some or all members.
    if (legacy && checkedItemDir.exists) {
      throw new RecycleError("journal-recovery-ambiguous",
        "旧版彻底删除操作还有会话目录，无法确认进度，已保留回收站数据和事务日志", { status: 409 });
    }
    let guards;
    try {
      guards = await this._beginProjectionCacheGuards(item);
    } catch (cause) {
      throw new RecycleError("projection-cache-protection-unavailable",
        "无法重新建立投影缓存删除保护，未继续删除", { status: 500, cause });
    }
    let committed = false;
    try {
      const index = this.manifest.items.findIndex((candidate) => candidate.id === item.id);
      if (index >= 0) {
        // Legacy recovery only reconciles metadata for an already absent item.
        if (!legacy) await this._removeTrashItemDir(item.id);
        const next = {
          ...this.manifest,
          items: this.manifest.items.filter((candidate) => candidate.id !== item.id),
        };
        await this._persistManifest(next);
        this.manifest = next;
        this._rebuildManifestSummary(this.manifest);
        this._mutationEpoch += 1;
        this._retainedScanCache = null;
        await this._refreshCacheAfterWrite();
      }
      committed = true;
      const finished = await this._finishPurgeAfterCommit(item, journal.candidates, guards);
      this.lastPurgeCleanup = {
        itemId: item.id,
        removedImageCount: finished.removed.length,
        skippedImageCount: journal.candidates.length - finished.removed.length,
        warnings: finished.warnings,
      };
      if (finished.warnings.length > 0) {
        await this._rememberCleanupFailure(item, journal.candidates, finished.warnings);
      }
      await this._clearJournal();
    } catch (error) {
      if (!committed) for (const guard of guards.reverse()) guard.rollback();
      throw error;
    }
  }

  _service(name) {
    try {
      if (this.ctx && typeof this.ctx.get === "function") {
        const value = this.ctx.get(name);
        if (value !== undefined && value !== null) return value;
      }
      return this.ctx?.[name];
    } catch {
      return this.ctx?.[name];
    }
  }

  _assertSessionId(sessionId) {
    if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
      throw new RecycleError("invalid-session-id", "会话 ID 无效", { status: 400 });
    }
  }

  _assertTrashId(id) {
    if (typeof id !== "string" || !TRASH_ID_PATTERN.test(id)) {
      throw new RecycleError("invalid-trash-id", "回收站条目 ID 无效", { status: 400 });
    }
  }

  async _cleanupStatus() {
    try {
      const canCache = this._storeMethodIntact("loadPurgeQueue");
      if (canCache && this._statusCache.queueSummary) {
        const sig = await this._statDataFileSig("purge-queue.json");
        if (this._statusCache.queueSig === sig) {
          return this._cleanupResultFromSummary(this._statusCache.queueSummary);
        }
      }
      const queue = await this.store.loadPurgeQueue();
      const summary = this._rebuildQueueSummary(queue);
      if (canCache) {
        try {
          this._statusCache.queueSig = await this._statDataFileSig("purge-queue.json");
        } catch {
          this._statusCache.queueSig = null;
        }
      }
      return this._cleanupResultFromSummary(summary);
    } catch {
      return { status: "unavailable" };
    }
  }

  _retentionSnapshot(now = this.now()) {
    const { retentionDays, policyVersion } = this.settings;
    const enabled = !this.settingsError && retentionDays !== null;
    const pause = this._retentionPause(now, retentionDays);
    const summary = this._getManifestSummary();
    let isolatedCount = summary.malformedDeadlineCount;
    if (enabled && validRetentionTime(now)) {
      const latestDeletedAt = now + FUTURE_TIMESTAMP_TOLERANCE_MS;
      for (const deletedAt of summary.nonMalformedDeletedAtDesc) {
        if (deletedAt > latestDeletedAt) isolatedCount += 1;
        else break;
      }
    }
    return {
      state: pause ? "paused" : enabled ? "active" : "manual",
      retentionDays, enabled, policyVersion,
      ...pause,
      ...(this._settingsReadError?.code === "invalid-settings" ? { error: this.settingsError } : {}),
      ...(isolatedCount ? { isolatedCount } : {}),
    };
  }

  async _snapshot() {
    if (this._summaryManifestRef !== this.manifest || !this._statusCache.manifestSummary) {
      this._rebuildManifestSummary(this.manifest);
    }
    let items = this._statusCache.sortedTrash;
    if (!items) {
      items = [...this.manifest.items]
        .sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)))
        .map((item) => ({
          id: item.id,
          rootId: item.rootId,
          rootLabel: item.rootLabel,
          deletedAt: item.deletedAt,
          sessionCount: item.sessionIds.length,
          sessionIds: [...item.sessionIds],
          sizeBytes: item.totalBytes ?? 0,
          ...(hasValidDeadline(item) ? {
            expiresAt: item.expiresAt,
            retentionPolicyVersion: item.retentionPolicyVersion,
          } : {}),
        }));
      this._statusCache.sortedTrash = items;
    }
    const summary = this._getManifestSummary();
    return {
      trash: items.map((item) => ({ ...item, sessionIds: [...item.sessionIds] })),
      totalItems: summary.totalItems,
      totalSessions: summary.totalSessions,
      totalBytes: summary.totalBytes,
      revision: summary.revision,
      retention: this._retentionSnapshot(),
      cleanup: await this._cleanupStatus(),
    };
  }

  async state() {
    return this._enqueue(async () => {
      await this._load();
      return this._snapshot();
    });
  }

  async waitForPendingCleanup() {
    await this._kickWorker({ now: this._now() });
    return this.lastPurgeCleanup;
  }

  _scheduleWorker() {
    if (this.disposed || this._workerScheduled) return;
    this._workerScheduled = true;
    const timer = setTimeout(() => {
      this._workerScheduleTimer = null;
      this._workerScheduled = false;
      void this._kickWorker({ now: this._now() }).catch((error) => {
        if (this.disposed && error?.code === "recycle-unloading") return;
        console.warn("[dsh-session-record-recycle] 后台清理失败", error);
      });
    }, 0);
    this._workerScheduleTimer = timer;
    timer.unref?.();
  }

  _explicitTickCap() {
    return Number.isFinite(this.cleanupRetryTickMs) && this.cleanupRetryTickMs >= 1
      ? Math.floor(this.cleanupRetryTickMs)
      : null;
  }

  _computeNextWakeDelayMs(now = this._now(), mono = this.monotonicNow()) {
    const cap = this._explicitTickCap();
    const candidates = [this.idleSweepIntervalMs];
    if (cap !== null) candidates.push(cap);
    const queueSummary = this._statusCache.queueSummary;
    if (queueSummary && queueSummary.pendingCount > 0) {
      let delay = null;
      if (Number.isFinite(queueSummary.earliestNextRetryMs)) {
        delay = Math.max(0, queueSummary.earliestNextRetryMs - now);
      }
      for (const deadline of this._retryDeadlines.values()) {
        if (!Number.isFinite(deadline.until)) continue;
        const remaining = Math.max(0, deadline.until - mono);
        delay = delay === null ? remaining : Math.min(delay, remaining);
      }
      if (delay !== null) candidates.push(delay);
    }
    const retentionDays = this.settings?.retentionDays ?? null;
    const paused = this.settings ? this._retentionPause(now, retentionDays) : null;
    const retentionActive = !this.settingsError && retentionDays !== null && !paused &&
      validRetentionTime(now) && !this.journal && !this.managementPending;
    if (retentionActive) {
      const summary = this._getManifestSummary();
      if (summary.earliestExpiresAtMs !== null) {
        candidates.push(Math.max(0, summary.earliestExpiresAtMs - now));
      }
    }
    let rawDelay = Math.min(...candidates);
    if (!Number.isFinite(rawDelay)) rawDelay = this.idleSweepIntervalMs;
    const minDelay = cap !== null
      ? Math.min(MIN_RESCHEDULE_DELAY_MS, cap)
      : MIN_RESCHEDULE_DELAY_MS;
    return Math.min(Math.max(minDelay, rawDelay), this.maxTimeoutMs);
  }

  _armSchedulerTimer(delay) {
    if (this.cleanupRetryTimer) clearTimeout(this.cleanupRetryTimer);
    this.cleanupRetryTimer = null;
    if (this.disposed || !this._schedulerRunning) return;
    const bounded = Math.min(Math.max(0, Math.floor(delay)), this.maxTimeoutMs);
    const timer = setTimeout(() => {
      this.cleanupRetryTimer = null;
      void this._runTimedSweep().catch((error) => {
        console.warn("[dsh-session-record-recycle] 清理/保留期定时检查失败", error);
      });
    }, bounded);
    timer.unref?.();
    this.cleanupRetryTimer = timer;
    this._nextWakeDelayMs = bounded;
  }

  _rescheduleSweep() {
    if (!this._schedulerRunning || this.disposed) return;
    if (this._sweepPromise) return;
    this._armSchedulerTimer(this._computeNextWakeDelayMs());
  }

  startCleanupRetries() {
    if (this._schedulerRunning) return;
    this._schedulerRunning = true;
    this._armSchedulerTimer(Math.min(this.startupSweepDelayMs, this.maxTimeoutMs));
  }

  async _runTimedSweep() {
    if (this.disposed) return;
    if (this._sweepPromise) {
      this._sweepPending = true;
      return this._sweepPromise;
    }
    let run;
    run = (async () => {
      try {
        if (!this.manifest || !this.settings) {
          await this._enqueue(async () => {
            await this._load();
          });
          await yieldEventLoop();
        }
        try {
          await this.checkRetentionExpiry();
        } catch (error) {
          console.warn("[dsh-session-record-recycle] 保留期检查失败", error);
        }
        try {
          await this._kickWorker({ now: this._now() });
        } catch (error) {
          console.warn("[dsh-session-record-recycle] 后台清理失败", error);
        }
      } finally {
        if (this._sweepPromise === run) this._sweepPromise = null;
        if (!this.disposed && this._schedulerRunning) {
          if (this._sweepPending) {
            this._sweepPending = false;
            const cap = this._explicitTickCap();
            this._armSchedulerTimer(cap ?? MIN_RESCHEDULE_DELAY_MS);
          } else {
            this._rescheduleSweep();
          }
        } else {
          this._sweepPending = false;
        }
      }
    })();
    this._sweepPromise = run;
    return run;
  }

  stopCleanupRetries() {
    this._schedulerRunning = false;
    this._sweepPending = false;
    if (this.cleanupRetryTimer) clearTimeout(this.cleanupRetryTimer);
    this.cleanupRetryTimer = null;
    if (this._workerScheduleTimer) clearTimeout(this._workerScheduleTimer);
    this._workerScheduleTimer = null;
    this._workerScheduled = false;
  }

  _cleanupRetryDelay(attempts) {
    const exponent = Math.max(0, Math.min(30, attempts - 1));
    return Math.min(this.cleanupRetryBaseMs * (2 ** exponent), this.cleanupRetryMaxMs);
  }

  _markQueueFailure(entry, warnings, now) {
    entry.attempts = (Number.isInteger(entry.attempts) ? entry.attempts : 0) + 1;
    entry.nextRetryAt = new Date(now + this._cleanupRetryDelay(entry.attempts)).toISOString();
    entry.lastWarnings = cleanupWarningsForBacklog(warnings);
    if (entry.attempts > this.cleanupRetryMaxAttempts) entry.needsAttention = true;
  }

  _dueQueueEntries(entries, now) {
    // After a rollback even a freshly committed entry can look far in the future.
    // Bound the remaining wait by its full backoff, measured on a monotonic clock.
    const mono = this.monotonicNow();
    const deadlines = new Map();
    const due = entries.filter((entry) => {
      const remaining = Date.parse(entry.nextRetryAt) - now;
      if (remaining <= 0) return true;
      const delay = entry.attempts > 0 ? this._cleanupRetryDelay(entry.attempts)
        : entry.stage === "pending-dir" ? 0 : EPOCH_RETRY_DELAY_MS;
      const prior = this._retryDeadlines.get(entry.item.id);
      const until = prior?.nextRetryAt === entry.nextRetryAt && prior.attempts === entry.attempts ? prior.until
        : mono + Math.min(delay, remaining);
      deadlines.set(entry.item.id, { nextRetryAt: entry.nextRetryAt, attempts: entry.attempts, until });
      return mono >= until;
    });
    this._retryDeadlines = deadlines;
    return due;
  }

  async _workerStep(now) {
    const decision = await this._enqueue(async () => {
      await this._load();
      const queue = await this.store.loadPurgeQueue();
      this._rebuildQueueSummary(queue);
      try {
        this._statusCache.queueSig = await this._statDataFileSig("purge-queue.json");
      } catch {
        this._statusCache.queueSig = null;
      }
      const due = this._dueQueueEntries(queue.entries, now);
      if (due.length === 0) return null;
      const pendingDirs = due
        .filter((entry) => entry.stage === "pending-dir")
        .slice(0, this.workerScanBatchSize);
      if (pendingDirs.length > 0) {
        return { kind: "scan", entries: structuredClone(pendingDirs) };
      }
      const entries = due
        .filter((entry) => entry.stage === "pending-cleanup")
        .slice(0, this.workerBatchSize);
      if (entries.length === 0) return null;
      return {
        kind: "cleanup",
        entries: structuredClone(entries),
        manifestSnapshot: structuredClone(this.manifest),
        epoch: this._mutationEpoch,
      };
    });
    if (!decision) return false;
    if (decision.kind === "scan") return this._workerScanEntries(decision.entries, now);
    return this._workerCleanupEntries(decision, now);
  }

  async _workerScanEntries(entries, now) {
    const scanned = new Map();
    const failures = new Map();
    for (const entry of entries) {
      if (this.disposed) return false;
      try {
        const checked = await this._assertTrashItemDir(entry.item.id, { allowMissing: true });
        if (!checked.exists) {
          failures.set(entry.item.id, ["session-dir-missing-before-scan"]);
          continue;
        }
        const candidates = [...await scanSessionDirectories([checked.path])];
        scanned.set(entry.item.id, candidates.slice().sort());
      } catch (error) {
        failures.set(entry.item.id, [`attachment-reference-scan-failed:${errorMessage(error)}`]);
      }
    }
    return this._enqueue(async () => {
      if (this.disposed) return false;
      await this._load();
      const queue = await this.store.loadPurgeQueue();
      let changed = false;
      for (const entry of queue.entries) {
        const id = entry.item.id;
        if (entry.stage !== "pending-dir") continue;
        if (scanned.has(id)) {
          entry.stage = "pending-cleanup";
          entry.candidates = scanned.get(id);
          entry.attempts = 0;
          entry.needsAttention = false;
          entry.lastWarnings = [];
          entry.nextRetryAt = new Date(now).toISOString();
          changed = true;
        } else if (failures.has(id)) {
          this._markQueueFailure(entry, failures.get(id), now);
          changed = true;
        }
      }
      if (changed) await this._persistQueue(queue);
      else this._rebuildQueueSummary(queue);
      if (failures.size > 0) {
        const failedIds = [...failures.keys()];
        const allWarnings = [];
        for (const warnings of failures.values()) {
          for (const warning of warnings) pushUnique(allWarnings, warning);
        }
        this.lastPurgeCleanup = {
          itemId: failedIds[failedIds.length - 1],
          itemIds: failedIds,
          removedImageCount: 0,
          skippedImageCount: 0,
          warnings: allWarnings,
        };
        console.warn("[dsh-session-record-recycle] 后台清理警告", allWarnings);
      }
      return true;
    });
  }

  async _workerCleanupEntries(decision, now) {
    const failures = new Map();
    const readyEntries = [];
    const cacheService = this._service("sessionProjectionCache");
    if (cacheService) pruneProjectionCacheGuards(cacheService);
    for (const entry of decision.entries) {
      if (this.disposed) return false;
      const itemDir = path.join(this.store.trashDir, entry.item.id);
      if (entry.source === "legacy-backlog" && await pathKind(itemDir) !== "missing") {
        failures.set(entry.item.id, ["legacy-backlog-directory-present"]);
        continue;
      }
      if (await pathKind(itemDir) !== "missing") {
        try {
          await this._assertTrashItemDir(entry.item.id, { allowMissing: true });
          await this._removeTrashItemDir(entry.item.id);
        } catch (error) {
          failures.set(entry.item.id, [`trash-dir-remove-failed:${errorMessage(error)}`]);
          continue;
        }
      }
      try {
        const cacheWarnings = await this._cleanupProjectionCacheForEntry(
          entry.item,
          this._itemGuards.get(entry.item.id),
          { skipPrune: true },
        );
        if (cacheWarnings.length > 0) {
          failures.set(entry.item.id, cacheWarnings);
          continue;
        }
      } catch (error) {
        failures.set(entry.item.id, [`projection-cache-cleanup-failed:${errorMessage(error)}`]);
        continue;
      }
      this._itemGuards.delete(entry.item.id);
      readyEntries.push(entry);
    }

    const hasImageCandidates = readyEntries.some((entry) => (entry.candidates?.length ?? 0) > 0);
    let retained = null;
    if (hasImageCandidates) {
      try {
        retained = await this._rescanForRetainedImages(
          readyEntries.map((entry) => entry.item.id),
          {
            manifest: decision.manifestSnapshot,
            epoch: decision.epoch,
            useCache: true,
          },
        );
      } catch (error) {
        const warning = `attachment-final-rescan-failed:${errorMessage(error)}`;
        for (const entry of readyEntries) failures.set(entry.item.id, [warning]);
      }
    }
    const exclusiveByItem = new Map();
    if (retained) {
      for (const entry of readyEntries) {
        if (failures.has(entry.item.id)) continue;
        exclusiveByItem.set(
          entry.item.id,
          (entry.candidates ?? []).filter((hash) => !retained.has(hash)),
        );
      }
    }

    const touchedIds = new Set(decision.entries.map((entry) => entry.item.id));
    const successCandidateIds = new Set(
      readyEntries
        .filter((entry) => !failures.has(entry.item.id))
        .map((entry) => entry.item.id),
    );
    return this._enqueue(async () => {
      await this._load();
      const queue = await this.store.loadPurgeQueue();
      let changed = false;
      if (hasImageCandidates && this._mutationEpoch !== decision.epoch) {
        this._retainedScanCache = null;
        const retryAt = new Date(now + EPOCH_RETRY_DELAY_MS).toISOString();
        for (const entry of queue.entries) {
          if (!touchedIds.has(entry.item.id)) continue;
          entry.nextRetryAt = retryAt;
          changed = true;
        }
        if (changed) await this._persistQueue(queue);
        else this._rebuildQueueSummary(queue);
        return true;
      }

      const removedSet = new Set();
      let perHashWarnings = [];
      let globalDeleteWarning = null;
      const allExclusive = new Set();
      for (const hashes of exclusiveByItem.values()) {
        for (const hash of hashes) allExclusive.add(hash);
      }
      if (allExclusive.size > 0) {
        try {
          const result = await removeExclusiveImageObjects(
            path.join(this.dshHome, "attachments", "v1"),
            [...allExclusive],
            { boundaryRoot: this.dshHome },
          );
          for (const hash of result.removed) removedSet.add(hash);
          perHashWarnings = result.warnings;
        } catch (error) {
          globalDeleteWarning = `attachment-delete-failed:${errorMessage(error)}`;
        }
      }
      for (const entry of readyEntries) {
        if (!successCandidateIds.has(entry.item.id)) continue;
        const exclusive = exclusiveByItem.get(entry.item.id) ?? [];
        const warnings = [];
        if (globalDeleteWarning) warnings.push(globalDeleteWarning);
        for (const hash of exclusive) {
          for (const warning of perHashWarnings) {
            if (warning.hash === hash) {
              warnings.push(`attachment-delete-failed:${warning.hash}:${warning.error}`);
            }
          }
        }
        if (warnings.length > 0) failures.set(entry.item.id, warnings);
      }

      const successfulIds = new Set();
      for (const entry of queue.entries) {
        if (!touchedIds.has(entry.item.id)) continue;
        if (failures.has(entry.item.id)) {
          this._markQueueFailure(entry, failures.get(entry.item.id), now);
          changed = true;
        } else if (successCandidateIds.has(entry.item.id)) {
          successfulIds.add(entry.item.id);
        }
      }
      if (successfulIds.size > 0) {
        queue.entries = queue.entries.filter((entry) => !successfulIds.has(entry.item.id));
        changed = true;
      }
      if (changed) await this._persistQueue(queue);
      else this._rebuildQueueSummary(queue);
      const allWarnings = [];
      for (const warnings of failures.values()) {
        for (const warning of warnings) pushUnique(allWarnings, warning);
      }
      const totalCandidates = new Set(
        decision.entries.flatMap((entry) => entry.candidates ?? []),
      ).size;
      this.lastPurgeCleanup = {
        itemId: decision.entries[decision.entries.length - 1]?.item.id,
        itemIds: decision.entries.map((entry) => entry.item.id),
        removedImageCount: removedSet.size,
        skippedImageCount: totalCandidates - removedSet.size,
        warnings: allWarnings,
      };
      if (allWarnings.length > 0) {
        console.warn("[dsh-session-record-recycle] 后台清理警告", allWarnings);
      }
      return true;
    });
  }

  async _kickWorker({ now = this._now() } = {}) {
    if (this.disposed) return;
    if (this._workerPromise) {
      await this._workerPromise.catch(() => {});
    }
    if (this.disposed) return;
    const run = (async () => {
      this._workerActive = true;
      this._retainedScanCache = null;
      try {
        let guard = 0;
        while (!this.disposed) {
          const progressed = await this._workerStep(now);
          if (!progressed) break;
          await yieldEventLoop();
          if (++guard > 100000) break;
        }
      } finally {
        this._workerActive = false;
        this._retainedScanCache = null;
      }
    })();
    this._workerPromise = run;
    try {
      await run;
    } finally {
      if (this._workerPromise === run) this._workerPromise = null;
      this._rescheduleSweep();
    }
  }

  async retryCleanupBacklog(now = this._now()) {
    await this._kickWorker({ now });
  }

  async _rememberCleanupFailure(item, candidates, warnings) {
    const backlog = await this.store.loadCleanupBacklog();
    const previous = backlog.entries.find((entry) => entry.item.id === item.id);
    const attempts = (previous?.attempts ?? 0) + 1;
    if (attempts > this.cleanupRetryMaxAttempts) {
      const next = {
        ...backlog,
        entries: backlog.entries.filter((candidate) => candidate.item.id !== item.id),
      };
      await this.store.saveCleanupBacklog(next);
      console.warn(
        `[dsh-session-record-recycle] 清理重试已达上限（${this.cleanupRetryMaxAttempts} 次），不再继续处理 ${item.id}`,
        warnings,
      );
      return null;
    }
    const now = this._now();
    const entry = {
      item,
      candidates: [...new Set(candidates)],
      attempts,
      createdAt: previous?.createdAt ?? new Date(now).toISOString(),
      nextRetryAt: new Date(now + this._cleanupRetryDelay(attempts)).toISOString(),
      lastWarnings: cleanupWarningsForBacklog(warnings),
    };
    const next = {
      ...backlog,
      entries: [...backlog.entries.filter((candidate) => candidate.item.id !== item.id), entry],
    };
    await this.store.saveCleanupBacklog(next);
    return entry;
  }

  async _listSnapshots() {
    const persistence = this._service("sessionPersistence");
    if (!persistence || typeof persistence.list !== "function") {
      throw new RecycleError("persistence-unavailable", "无法读取 DSH 会话列表", { status: 500 });
    }
    try {
      const snapshots = await persistence.list();
      if (!Array.isArray(snapshots)) {
        throw new Error("sessionPersistence.list() did not return an array");
      }
      return snapshots;
    } catch (cause) {
      if (cause instanceof RecycleError) throw cause;
      throw new RecycleError("persistence-unavailable", "无法读取 DSH 会话列表", {
        status: 500,
        cause,
      });
    }
  }

  _resolveSessionRoot(snapshots) {
    if (this.sessionRoot) return this.sessionRoot;

    const roots = new Set();
    for (const snapshot of snapshots) {
      const location = snapshot?.location;
      if (location?.kind === "jsonl" && typeof location.path === "string" &&
          path.isAbsolute(location.path)) {
        roots.add(path.dirname(path.dirname(path.dirname(path.resolve(location.path)))));
      }
    }
    if (roots.size === 1) return [...roots][0];
    if (roots.size > 1) {
      throw new RecycleError(
        "ambiguous-session-root",
        "会话列表分布在多个根目录，无法确定删除范围",
        { status: 409 },
      );
    }

    const persistence = this._service("sessionPersistence");
    if (typeof persistence?.root === "string" && path.isAbsolute(persistence.root)) {
      return path.resolve(persistence.root);
    }
    return path.join(this.dshHome, DEFAULT_SESSION_ROOT_NAME);
  }

  async _currentSessionRoot() {
    return this.sessionRoot ?? this._resolveSessionRoot(await this._listSnapshots());
  }

  async _probeActivity(sessionId) {
    const reasons = [];
    const errors = [];
    let session;
    try {
      session = this._service("sessions")?.get?.(sessionId);
    } catch (error) {
      errors.push(`sessions.get: ${errorMessage(error)}`);
    }
    if (session && session.activeTurn !== undefined && session.activeTurn !== null) {
      reasons.push("active-turn");
    }

    let agent;
    try {
      agent = this._service("agents")?.get?.(sessionId);
    } catch (error) {
      errors.push(`agents.get: ${errorMessage(error)}`);
    }
    if (agent) {
      const status = agent.status ?? agent.state?.status;
      if (status === "running" || agent.busy === true) reasons.push("agent-running");
    }

    if (typeof this.ctx?.waterfall === "function") {
      try {
        const active = await withTimeout(
          this.ctx.waterfall("workspace/session-activity", { sessionId }, () => Promise.resolve([])),
          this.activityTimeoutMs,
          "workspace/session-activity timeout",
        );
        if (Array.isArray(active) ? active.length > 0 : Boolean(active)) {
          reasons.push("workspace-activity");
        }
      } catch (error) {
        errors.push(`workspace/session-activity: ${errorMessage(error)}`);
      }
    } else {
      // A missing activity provider means we cannot prove the session is idle.
      errors.push("workspace/session-activity: unavailable");
    }
    return { reasons, errors };
  }

  _blocker(blockers, code, message, sessionId) {
    blockers.push({ code, message, ...(sessionId ? { sessionId } : {}) });
  }

  async _buildPlan(rootId, options = {}) {
    this._assertSessionId(rootId);
    const snapshots = await this._listSnapshots();
    const group = buildDeletionGroup(rootId, snapshots);
    const root = this._resolveSessionRoot(snapshots);
    const blockers = [];
    const entries = [];
    const seenDirectories = new Set();
    const inTrash = new Set(this.manifest.items.flatMap((item) => item.sessionIds));
    let totalBytes = 0;

    for (const snapshot of group.members) {
      const header = snapshot.header ?? {};
      const sessionId = header.id;
      const sizeBytes = Number.isFinite(snapshot.sizeBytes) ? Math.max(0, snapshot.sizeBytes) : 0;
      totalBytes += sizeBytes;
      const entry = {
        sessionId,
        origin: header.origin ?? null,
        isRoot: sessionId === rootId,
        sizeBytes,
        relative: null,
        dir: null,
        snapshot,
      };
      entries.push(entry);

      if (header.version !== 4) {
        this._blocker(blockers, "unsupported-session-version",
          "该会话不是当前支持的格式版本，未执行任何删除", sessionId);
      }
      if (snapshot.formatStatus !== undefined && snapshot.formatStatus !== "current") {
        this._blocker(blockers, "unsupported-session-format",
          "该会话正在等待格式迁移，未执行任何删除", sessionId);
      }
      if (inTrash.has(sessionId)) {
        this._blocker(blockers, "already-in-trash",
          "删除组里已有会话在回收站中，未执行任何删除", sessionId);
      }

      const location = snapshot.location;
      if (!location || location.kind !== "jsonl" || typeof location.path !== "string" ||
          !path.isAbsolute(location.path) ||
          !isSessionLogFilename(path.basename(location.path))) {
        this._blocker(blockers, "unsupported-backend",
          "当前会话没有可安全处理的 JSONL 存储位置，未执行任何删除", sessionId);
      } else {
        try {
          const checked = await assertSessionDirectory(root, path.dirname(location.path));
          if (seenDirectories.has(checked.dir)) {
            this._blocker(blockers, "duplicate-session-directory",
              "删除组内有多个会话指向同一目录，未执行任何删除", sessionId);
          }
          seenDirectories.add(checked.dir);
          entry.relative = checked.relative;
          entry.dir = checked.dir;
        } catch (error) {
          this._blocker(
            blockers,
            error instanceof RecycleError ? error.code : "unsafe-session-path",
            errorMessage(error),
            sessionId,
          );
        }
      }

      const activity = await this._probeActivity(sessionId);
      if (activity.errors.length > 0) {
        this._blocker(blockers, "activity-check-failed",
          "无法确认会话是否正在运行，未执行任何删除", sessionId);
        blockers[blockers.length - 1].detail = activity.errors.join("; ");
      } else if (activity.reasons.length > 0) {
        this._blocker(blockers, "session-active",
          "删除组内有会话正在运行，请先停止它并重新打开确认框", sessionId);
      }
    }

    const token = planTokenFor(rootId, group.members);
    return {
      rootId,
      rootLabel: cleanLabel(options.sessionLabel, rootId),
      token,
      canDelete: blockers.length === 0,
      blockers,
      sessionIds: group.sessionIds,
      sessionCount: group.sessionIds.length,
      subagentCount: Math.max(0, group.sessionIds.length - 1),
      totalBytes,
      members: entries.map((entry) => ({
        sessionId: entry.sessionId,
        origin: entry.origin,
        isRoot: entry.isRoot,
        sizeBytes: entry.sizeBytes,
      })),
      _entries: entries,
      _root: root,
    };
  }

  _publicPlan(plan) {
    return {
      rootId: plan.rootId,
      rootLabel: plan.rootLabel,
      token: plan.token,
      canDelete: plan.canDelete,
      blockers: plan.blockers,
      sessionIds: plan.sessionIds,
      sessionCount: plan.sessionCount,
      subagentCount: plan.subagentCount,
      totalBytes: plan.totalBytes,
      members: plan.members,
    };
  }

  async preview(sessionId, options = {}) {
    return this._enqueue(async () => {
      await this._load();
      const plan = await this._buildPlan(sessionId, options);
      return this._publicPlan(plan);
    });
  }

  _assertPreviewToken(token) {
    if (typeof token !== "string" || !PREVIEW_TOKEN_PATTERN.test(token)) {
      throw new RecycleError("invalid-preview-token", "确认令牌无效，请重新打开确认框", {
        status: 400,
      });
    }
  }

  _sessionWriters(persistence, sessionId) {
    const writers = new Set();
    const tracker = persistence?.tracker;
    if (!tracker) return writers;
    const byId = tracker.writers?.get?.(sessionId);
    if (byId) {
      for (const writer of Array.isArray(byId) ? byId : [byId]) writers.add(writer);
    }
    const handles = tracker.openHandles;
    if (handles && typeof handles[Symbol.iterator] === "function") {
      for (const handle of handles) {
        if (handle?.id === sessionId && handle?.access === "write") writers.add(handle);
      }
    }
    return writers;
  }

  async _closeSessionWriters(persistence, sessionId, initialWriters) {
    if (!persistence) return;
    const writers = new Set(initialWriters ?? []);
    for (const writer of this._sessionWriters(persistence, sessionId)) writers.add(writer);
    for (const writer of writers) {
      if (typeof writer?.close !== "function") {
        throw new RecycleError("session-writer-unavailable",
          "无法关闭会话写入句柄，已停止删除", { status: 500 });
      }
      await withTimeout(writer.close(), this.teardownTimeoutMs, "session writer close timeout");
    }
    const retirement = persistence.coordinator?.retirements?.get?.(sessionId);
    if (retirement) {
      await withTimeout(retirement, this.teardownTimeoutMs, "session writer retirement timeout");
    }
    if (persistence.coordinator?.states?.get?.(sessionId)?.owner !== undefined) {
      throw new RecycleError("session-writer-still-owned",
        "会话写入句柄仍被占用，已停止删除", { status: 500 });
    }
  }

  async _assertActivityIdle(sessionId) {
    const activity = await this._probeActivity(sessionId);
    if (activity.errors.length > 0) {
      throw new RecycleError("activity-check-failed",
        "无法确认会话是否正在运行，未执行任何删除", {
          status: 500,
          details: { errors: activity.errors },
        });
    }
    if (activity.reasons.length > 0) {
      throw new RecycleError("session-active",
        "删除组内有会话正在运行，请先停止它并重新打开确认框", {
          status: 409,
          details: { reasons: activity.reasons },
        });
    }
  }

  async _teardownLive(sessionId) {
    let wasLive = false;
    const sessions = this._service("sessions");
    const agents = this._service("agents");
    const session = sessions?.get?.(sessionId);
    const agent = agents?.get?.(sessionId);
    if (session) wasLive = true;
    if (agent) wasLive = true;

    // Re-check immediately before teardown. DSH has no exclusive lifecycle
    // lease here, so this narrows the race instead of offering a transaction.
    await this._assertActivityIdle(sessionId);
    const persistence = this._service("sessionPersistence");
    const initialWriters = this._sessionWriters(persistence, sessionId);
    if (session) {
      if (typeof sessions?.flush === "function") {
        await withTimeout(sessions.flush(session), this.teardownTimeoutMs,
          "session flush timeout");
      }
      // A new turn may have started while flush() was waiting. Abort before
      // detaching anything, and never cancel or wait for the user's work.
      await this._assertActivityIdle(sessionId);
    }

    if (agent) {
      if (typeof agents?.detachEntered === "function") {
        const entry = agents.store?.get?.(sessionId);
        if (entry) agents.detachEntered(entry);
      } else if (typeof agents?.store?.delete === "function") {
        agents.store.delete(sessionId);
      }
    }
    if (session) {
      const entry = sessions?.store?.get?.(sessionId);
      if (entry && typeof entry.detach === "function") {
        const detached = entry.detach();
        await withTimeout(detached, this.teardownTimeoutMs, "session detach timeout");
      }
    }
    await this._closeSessionWriters(persistence, sessionId, initialWriters);
    return { wasLive };
  }

  async _captureWorkspaceState(sessionIds) {
    const registry = this._service("workspaceRegistry");
    if (!registry || typeof registry.list !== "function") {
      throw new RecycleError("workspace-registry-unavailable",
        "无法读取 DSH workspace 状态，未执行任何删除", { status: 500 });
    }
    const ids = new Set(sessionIds);
    const memberships = [];
    for (const workspace of await registry.list()) {
      if (!workspace || !Array.isArray(workspace.sessionIds)) continue;
      for (const sessionId of workspace.sessionIds) {
        if (ids.has(sessionId) && typeof workspace.id === "string") {
          memberships.push({ workspaceId: workspace.id, sessionId });
        }
      }
    }
    const readCollection = async (getter) => {
      try {
        const value = registry[getter];
        if (value === undefined && !(getter in registry)) return [];
        const result = typeof value === "function" ? await value.call(registry) : value;
        if (Array.isArray(result) || result instanceof Set) {
          return [...result].filter((id) => ids.has(id));
        }
        throw new TypeError(`workspaceRegistry.${getter} must return an array or Set`);
      } catch (cause) {
        throw new RecycleError("workspace-state-unavailable",
          "无法读取 DSH workspace 状态，未执行任何删除", { status: 500, cause });
      }
    };
    return {
      memberships,
      archivedSessionIds: await readCollection("archivedSessionIds"),
      pinnedSessionIds: await readCollection("pinnedSessionIds"),
    };
  }

  async _detachWorkspaces(item) {
    const warnings = [];
    const registry = this._service("workspaceRegistry");
    if (!registry) {
      warnings.push("workspace-registry-unavailable");
      return warnings;
    }
    const state = item.workspaceState ?? { memberships: [], archivedSessionIds: [], pinnedSessionIds: [] };
    for (const entry of state.memberships ?? []) {
      try {
        const workspace = registry.get?.(entry.workspaceId) ??
          (await registry.list()).find((candidate) => candidate.id === entry.workspaceId);
        if (!workspace || typeof workspace.detachSession !== "function") {
          warnings.push(`workspace-missing:${entry.workspaceId}`);
          continue;
        }
        await workspace.detachSession(entry.sessionId);
      } catch (error) {
        warnings.push(`workspace-detach-failed:${entry.sessionId}:${errorMessage(error)}`);
      }
    }
    for (const sessionId of state.archivedSessionIds ?? []) {
      try {
        await registry.unarchiveSession(sessionId);
      } catch (error) {
        warnings.push(`workspace-unarchive-failed:${sessionId}:${errorMessage(error)}`);
      }
    }
    for (const sessionId of state.pinnedSessionIds ?? []) {
      try {
        await registry.unpinSession(sessionId);
      } catch (error) {
        warnings.push(`workspace-unpin-failed:${sessionId}:${errorMessage(error)}`);
      }
    }
    return warnings;
  }

  async _reattachWorkspaces(item) {
    const warnings = [];
    const registry = this._service("workspaceRegistry");
    if (!registry) {
      warnings.push("workspace-registry-unavailable");
      return warnings;
    }
    const state = item.workspaceState ?? { memberships: [], archivedSessionIds: [], pinnedSessionIds: [] };
    for (const entry of state.memberships ?? []) {
      try {
        const workspace = registry.get?.(entry.workspaceId) ??
          (await registry.list()).find((candidate) => candidate.id === entry.workspaceId);
        if (!workspace || typeof workspace.attachSession !== "function") {
          warnings.push(`workspace-missing:${entry.workspaceId}`);
          continue;
        }
        await workspace.attachSession(entry.sessionId);
      } catch (error) {
        warnings.push(`workspace-restore-failed:${entry.sessionId}:${errorMessage(error)}`);
      }
    }
    for (const sessionId of state.archivedSessionIds ?? []) {
      try {
        await registry.archiveSession(sessionId);
      } catch (error) {
        warnings.push(`workspace-archive-failed:${sessionId}:${errorMessage(error)}`);
      }
    }
    for (const sessionId of state.pinnedSessionIds ?? []) {
      try {
        await registry.pinSession(sessionId);
      } catch (error) {
        warnings.push(`workspace-pin-failed:${sessionId}:${errorMessage(error)}`);
      }
    }
    return warnings;
  }

  async moveToTrash(sessionId, token, options = {}) {
    return this._enqueue(async () => {
      await this._loadForMutation();
      this._assertPreviewToken(token);
      const plan = await this._buildPlan(sessionId, options);
      if (token !== plan.token) {
        throw new RecycleError("preview-stale",
          "会话内容或删除范围已发生变化，请重新打开确认框", { status: 409 });
      }
      if (!plan.canDelete) {
        throw new RecycleError("deletion-blocked",
          plan.blockers[0]?.message ?? "当前不能删除该会话", {
            status: 409,
            details: { blockers: plan.blockers },
          });
      }

      let workspaceState;
      try {
        workspaceState = await this._captureWorkspaceState(plan.sessionIds);
      } catch (error) {
        if (error instanceof RecycleError) throw error;
        throw new RecycleError("workspace-state-unavailable",
          "无法读取 DSH workspace 状态，未执行任何删除", { status: 500, cause: error });
      }

      const itemId = `r-${randomUUID()}`;
      const wallTime = this.now();
      const item = {
        id: itemId,
        rootId: plan.rootId,
        rootLabel: plan.rootLabel,
        deletedAt: new Date(validRetentionTime(wallTime) ? wallTime : this._now()).toISOString(),
        sessionIds: [...plan.sessionIds],
        members: plan._entries.map((entry) => ({
          sessionId: entry.sessionId,
          origin: entry.origin,
          isRoot: entry.isRoot,
          sizeBytes: entry.sizeBytes,
          relative: entry.relative,
          lifecycle: lifecycleFromHeader(entry.snapshot.header),
        })),
        totalBytes: plan.totalBytes,
        workspaceState,
      };
      if (this.settings.retentionDays !== null && !this._retentionPause(wallTime, this.settings.retentionDays)) {
        item.expiresAt = new Date(
          Date.parse(item.deletedAt) + this.settings.retentionDays * DAY_MS,
        ).toISOString();
        item.retentionPolicyVersion = this.settings.policyVersion;
      }

      await this._assertTrashRoot({ allowMissing: true });
      await this.store.ensureDirs();
      await this._assertTrashRoot({ allowMissing: false });
      const rawItemDir = path.join(this.store.trashDir, itemId);
      await fsp.mkdir(rawItemDir, { recursive: true });
      const itemDir = (await this._assertTrashItemDir(itemId, { allowMissing: false })).path;
      try {
        for (const entry of plan._entries) await this._teardownLive(entry.sessionId);
        // A turn can start again while an earlier member is being torn down.
        // Re-check the whole group after every member has been detached and
        // before writing a journal or moving any directory.
        for (const entry of plan._entries) await this._assertActivityIdle(entry.sessionId);
        const moveJournal = {
          version: JOURNAL_VERSION,
          kind: "move",
          root: plan._root,
          item,
        };
        await this.store.saveJournal(moveJournal);
        this.journal = moveJournal;
      } catch (error) {
        // No session has been moved into this attempt's directory.
        await this._removeTrashItemDir(itemId).catch(() => {});
        throw error;
      }

      const moved = [];
      let committed = false;
      let workspaceWarnings = [];
      try {
        for (const entry of plan._entries) {
          const checked = await assertSessionDirectory(plan._root, entry.dir);
          if (checked.relative !== entry.relative) {
            throw new RecycleError("session-path-changed",
              "会话目录在确认后发生变化，已停止删除", { status: 409 });
          }
          const destination = await assertRestoreDestination(itemDir, entry.relative);
          await fsp.mkdir(path.dirname(destination), { recursive: true });
          await assertRestoreDestination(itemDir, entry.relative);
          await fsp.rename(checked.dir, destination);
          moved.push({ from: checked.dir, to: destination, relative: entry.relative });
          await this._step("move-after-rename", { itemId, sessionId: entry.sessionId });
        }
        const nextManifest = {
          ...this.manifest,
          version: MANIFEST_VERSION,
          revision: (this.manifest.revision ?? 0) + 1,
          items: [...this.manifest.items, item],
          sessionRoot: plan._root,
        };
        await this._persistManifest(nextManifest);
        this.manifest = nextManifest;
        this._rebuildManifestSummary(this.manifest);
        committed = true;
        this._mutationEpoch += 1;
        this._retainedScanCache = null;
        await this._refreshCacheAfterWrite();
        await this._step("move-after-commit", { itemId });
        workspaceWarnings = await this._detachWorkspaces(item);
        await this._step("move-after-workspaces", { itemId });
        if (!workspaceWarnings.includes("workspace-registry-unavailable")) await this._clearJournal();
      } catch (error) {
        if (error?.simulatedCrash === true) throw error;
        if (!committed) {
          let observedManifest;
          try {
            observedManifest = await this.store.load();
          } catch {
            // We cannot tell whether the manifest rename already landed.
            // Rolling the directories back here could lose the only copy of
            // the sessions, so leave the journal in place for recovery.
            this.manifest = undefined;
            throw error;
          }
          this.manifest = observedManifest;
          committed = observedManifest.items.some((candidate) => candidate.id === itemId);
        }
        if (!committed) {
          const rollbackErrors = [];
          for (const move of moved.reverse()) {
            try {
              await fsp.mkdir(path.dirname(move.from), { recursive: true });
              await assertRestoreDestination(plan._root, move.relative);
              await assertRestoreDestination(itemDir, move.relative);
              await fsp.rename(move.to, move.from);
            } catch (rollbackError) {
              rollbackErrors.push(`${move.from}: ${errorMessage(rollbackError)}`);
            }
          }
          if (rollbackErrors.length === 0) {
            await this._removeTrashItemDir(itemId).catch(() => {});
            try {
              await this._clearJournal();
            } catch (clearError) {
              rollbackErrors.push(`journal: ${errorMessage(clearError)}`);
            }
            if (rollbackErrors.length === 0) throw error;
          }
          throw new RecycleError(
            "move-rollback-incomplete",
            "删除未完成且部分会话未能移回原处；请查看回收站后重试",
            { status: 500, cause: error, details: { rollbackErrors } },
          );
        }
        throw error;
      }

      const warnings = workspaceWarnings;
      for (const entry of plan._entries) {
        try {
          this.ctx?.emit?.("api-session/removed", entry.sessionId);
        } catch (error) {
          warnings.push(`session-removed-event-failed:${entry.sessionId}:${errorMessage(error)}`);
        }
      }
      this._rescheduleSweep();
      return { state: await this._snapshot(), itemId, warnings };
    });
  }

  _findTrashItem(id) {
    const index = this.manifest.items.findIndex((item) => item.id === id);
    if (index < 0) {
      throw new RecycleError("trash-item-not-found", "回收站中找不到该会话", { status: 404 });
    }
    return { index, item: this.manifest.items[index] };
  }

  async restore(id) {
    return this._enqueue(async () => {
      await this._loadForMutation();
      this._assertTrashId(id);
      const { item } = this._findTrashItem(id);
      const snapshots = await this._listSnapshots();
      const root = this._resolveSessionRoot(snapshots);
      const itemDir = (await this._assertTrashItemDir(item.id, { allowMissing: false })).path;
      const plans = [];

      await fsp.mkdir(root, { recursive: true });
      for (const member of item.members) {
        const source = resolveStoredRelative(itemDir, member.relative);
        const checked = await assertSessionDirectory(itemDir, source);
        if (checked.relative !== member.relative) {
          throw new RecycleError("invalid-manifest", "回收站清单中的会话路径无效", { status: 500 });
        }
        const destination = await assertRestoreDestination(root, member.relative);
        if (await pathKind(destination) !== "missing") {
          throw new RecycleError("restore-target-exists",
            "原会话位置已有同名目录，已停止恢复", { status: 409 });
        }
        plans.push({ from: checked.dir, to: destination, relative: member.relative, sessionId: member.sessionId });
      }
      const rootReal = await fsp.realpath(root);
      const destinations = new Map(plans.map((move) => [
        move.sessionId,
        path.join(rootReal, ...move.relative.split("/")),
      ]));
      let reusedId = false;
      for (const snapshot of snapshots) {
        const destination = destinations.get(snapshot.header?.id);
        if (!destination) continue;
        const location = snapshot.location;
        if (location?.kind !== "jsonl" || typeof location.path !== "string" ||
            !path.isAbsolute(location.path)) {
          reusedId = true;
          break;
        }
        const locDir = path.dirname(path.resolve(location.path));
        const snapRoot = path.dirname(path.dirname(locDir));
        const snapRootReal = await fsp.realpath(snapRoot).catch(() => snapRoot);
        if (path.join(snapRootReal, path.relative(snapRoot, locDir)) !== destination) {
          reusedId = true;
          break;
        }
      }
      const sessions = this._service("sessions");
      if (reusedId || item.sessionIds.some((sessionId) => sessions?.get?.(sessionId))) {
        throw new RecycleError("restore-session-id-in-use",
          "有会话已使用相同 ID，已停止整组恢复", { status: 409 });
      }

      const restoreJournal = {
        version: JOURNAL_VERSION,
        kind: "restore",
        root,
        item,
      };
      await this.store.saveJournal(restoreJournal);
      this.journal = restoreJournal;
      const moved = [];
      let committed = false;
      let workspaceWarnings = [];
      try {
        for (const move of plans) {
          await fsp.mkdir(path.dirname(move.to), { recursive: true });
          await assertRestoreDestination(root, move.relative);
          if (await pathKind(move.to) !== "missing") {
            throw new RecycleError("restore-target-exists",
              "恢复目标已存在，已停止恢复", { status: 409 });
          }
          await fsp.rename(move.from, move.to);
          moved.push({ from: move.to, to: move.from, relative: move.relative });
          await this._step("restore-after-rename", { itemId: item.id, sessionId: move.from });
        }
        await this._assertRestoredDirectories(root, itemDir, item);
        const nextManifest = {
          ...this.manifest,
          version: MANIFEST_VERSION,
          revision: (this.manifest.revision ?? 0) + 1,
          items: this.manifest.items.filter((candidate) => candidate.id !== item.id),
        };
        await this._persistManifest(nextManifest);
        this.manifest = nextManifest;
        this._rebuildManifestSummary(this.manifest);
        committed = true;
        this._mutationEpoch += 1;
        this._retainedScanCache = null;
        await this._refreshCacheAfterWrite();
        await this._step("restore-after-commit", { itemId: item.id });
        workspaceWarnings = await this._reattachWorkspaces(item);
        await this._step("restore-after-workspaces", { itemId: item.id });
        if (!workspaceWarnings.includes("workspace-registry-unavailable")) await this._clearJournal();
      } catch (error) {
        if (error?.simulatedCrash === true) throw error;
        if (!committed) {
          let observedManifest;
          try {
            observedManifest = await this.store.load({ requireExisting: true });
          } catch {
            // Same ambiguity as moveToTrash: never undo the directory moves
            // when the persisted manifest could already contain the removal.
            this.manifest = undefined;
            throw error;
          }
          this.manifest = observedManifest;
          committed = !observedManifest.items.some((candidate) => candidate.id === item.id);
        }
        if (!committed) {
          const rollbackErrors = [];
          for (const move of moved.reverse()) {
            try {
              await fsp.mkdir(path.dirname(move.to), { recursive: true });
              await assertRestoreDestination(root, move.relative);
              await assertRestoreDestination(itemDir, move.relative);
              await fsp.rename(move.from, move.to);
            } catch (rollbackError) {
              rollbackErrors.push(`${move.to}: ${errorMessage(rollbackError)}`);
            }
          }
          if (rollbackErrors.length === 0) {
            try {
              await this._clearJournal();
            } catch (clearError) {
              rollbackErrors.push(`journal: ${errorMessage(clearError)}`);
            }
            if (rollbackErrors.length === 0) throw error;
          }
          throw new RecycleError(
            "restore-rollback-incomplete",
            "恢复未完成且部分会话未能放回回收站；请查看回收站后重试",
            { status: 500, cause: error, details: { rollbackErrors } },
          );
        }
        throw error;
      }
      const warnings = workspaceWarnings;
      try {
        await this._removeEmptyTrashItem(item);
      } catch (error) {
        warnings.push(`trash-cleanup-failed:${errorMessage(error)}`);
      }
      this._rescheduleSweep();
      return { state: await this._snapshot(), warnings, restored: item.sessionIds };
    });
  }

  async _lifecycleForMember(item, member) {
    if (lifecycleKey(member.lifecycle) !== undefined) return member.lifecycle;
    try {
      const itemDir = (await this._assertTrashItemDir(item.id, { allowMissing: false })).path;
      const directory = resolveStoredRelative(itemDir, member.relative);
      const logs = await collectSessionLogFiles(directory);
      for (const logPath of logs) {
        let record;
        try {
          record = await readFirstSessionLogRecord(logPath);
        } catch {
          continue;
        }
        if (record?.type === "session" && record.id === member.sessionId) {
          return lifecycleFromHeader(record);
        }
      }
    } catch {
      // The caller fails closed when a lifecycle identity cannot be recovered.
    }
    return undefined;
  }

  async _beginProjectionCacheGuards(item, { skipPrune = false } = {}) {
    const cache = this._service("sessionProjectionCache");
    if (!cache) throw new Error("sessionProjectionCache is unavailable");
    if (!skipPrune) pruneProjectionCacheGuards(cache);
    const guards = [];
    try {
      for (const member of item.members) {
        const identity = await this._lifecycleForMember(item, member);
        guards.push(beginProjectionCacheDeletion(cache, member.sessionId, [identity], { skipPrune: true }));
        member.lifecycle = identity;
      }
      return guards;
    } catch (error) {
      for (const guard of guards.reverse()) guard.rollback();
      throw error;
    }
  }

  async _cleanupProjectionCacheFiles(members) {
    const warnings = [];
    if (members.length === 0) return warnings;
    const baseSegments = ["storages", "session_projcache", "sessions"];
    let checkedDir;
    try {
      checkedDir = await assertContainedPath(this.dshHome, baseSegments, {
        allowMissing: true,
        leafKind: "directory",
        code: "unsafe-projection-cache-path",
        message: "投影缓存目录包含符号链接或非目录，已拒绝删除",
      });
    } catch (error) {
      warnings.push(`projection-cache-unsafe-path:${errorMessage(error)}`);
      return warnings;
    }
    if (!checkedDir.exists) return warnings;

    for (const { sessionId, lifecycle } of members) {
      if (!SESSION_ID_PATTERN.test(sessionId)) continue;
      try {
        const checkedFile = await assertContainedPath(
          this.dshHome,
          [...baseSegments, `${sessionId}.json`],
          {
            allowMissing: true,
            leafKind: "file",
            code: "unsafe-projection-cache-path",
            message: "投影缓存文件包含符号链接或非普通文件，已拒绝删除",
          },
        );
        if (!checkedFile.exists) continue;
        const record = JSON.parse(await fsp.readFile(checkedFile.path, "utf8"));
        if (record?.identity && lifecycleKey(record.identity) !== lifecycleKey(lifecycle)) continue;
        await fsp.unlink(checkedFile.path);
      } catch (error) {
        if (error instanceof RecycleError && error.code === "unsafe-projection-cache-path") {
          warnings.push(`projection-cache-not-regular:${sessionId}`);
        } else if (error?.code !== "ENOENT") {
          warnings.push(`projection-cache-delete-failed:${sessionId}:${errorMessage(error)}`);
        }
      }
    }
    return warnings;
  }

  async _rescanForRetainedImages(excludeItemIds, options = {}) {
    const excluded = excludeItemIds instanceof Set
      ? excludeItemIds
      : Array.isArray(excludeItemIds)
        ? new Set(excludeItemIds)
        : excludeItemIds
          ? new Set([excludeItemIds])
          : new Set();
    const manifest = options.manifest ?? this.manifest;
    const root = options.sessionRoot ?? await this._currentSessionRoot();
    const paths = [root];
    for (const item of manifest.items) {
      if (!excluded.has(item.id)) {
        const checked = await this._assertTrashItemDir(item.id, { allowMissing: false });
        paths.push(checked.path);
      }
    }
    const epoch = options.epoch ?? this._mutationEpoch;
    const useCache = options.useCache === true && this._workerActive && this._mutationEpoch === epoch;
    let cache = null;
    if (useCache) {
      cache = this._retainedScanCache;
      if (!cache || cache.epoch !== epoch || cache.sessionRoot !== root) {
        cache = {
          epoch,
          sessionRoot: root,
          sessionFiles: new Map(),
          storageFiles: new Map(),
        };
        this._retainedScanCache = cache;
      }
    }
    const retained = cache
      ? await scanSessionDirectoriesIncremental(paths, cache.sessionFiles)
      : await scanSessionDirectories(paths);
    const checkedStorage = await assertContainedPath(this.dshHome, ["storages"], {
      allowMissing: true,
      leafKind: "directory",
      code: "unsafe-storage",
      message: "DSH storage 目录包含符号链接或非目录，已停止附件引用判断",
    });
    if (checkedStorage.exists) {
      const storage = cache
        ? await scanStorageReferencesIncremental(checkedStorage.path, cache.storageFiles)
        : await scanStorageReferences(checkedStorage.path);
      for (const hash of storage) retained.add(hash);
    }
    return retained;
  }

  async _cleanupProjectionCacheForEntry(item, projectionGuards, { skipPrune = false } = {}) {
    const warnings = [];
    let guards = projectionGuards;
    if (!guards) {
      try {
        guards = await this._beginProjectionCacheGuards(item, { skipPrune });
      } catch (error) {
        warnings.push(`projection-cache-protection-unavailable:${errorMessage(error)}`);
        guards = [];
      }
    }
    const removable = [];
    for (const [index, guard] of guards.entries()) {
      try {
        if (await guard.remove()) removable.push(item.members[index]);
      } catch (error) {
        warnings.push(`projection-cache-row-delete-failed:${errorMessage(error)}`);
      }
    }
    warnings.push(...await this._cleanupProjectionCacheFiles(removable));
    return warnings;
  }

  async _finishPurgeAfterCommit(item, candidates, projectionGuards) {
    const candidateList = [...candidates];
    const warnings = await this._cleanupProjectionCacheForEntry(item, projectionGuards);

    let finalExclusive = candidateList;
    if (candidateList.length > 0) {
      try {
        const afterRemoval = await this._rescanForRetainedImages(item.id);
        finalExclusive = candidateList.filter((hash) => !afterRemoval.has(hash));
      } catch (error) {
        warnings.push(`attachment-final-rescan-failed:${errorMessage(error)}`);
        finalExclusive = [];
      }
    }

    let removed = [];
    if (finalExclusive.length > 0) {
      try {
        const result = await removeExclusiveImageObjects(
          path.join(this.dshHome, "attachments", "v1"),
          finalExclusive,
          { boundaryRoot: this.dshHome },
        );
        removed = result.removed;
        for (const warning of result.warnings) {
          warnings.push(`attachment-delete-failed:${warning.hash}:${warning.error}`);
        }
      } catch (error) {
        warnings.push(`attachment-delete-failed:${errorMessage(error)}`);
      }
    }

    return { removed, warnings };
  }

  async _commitBatchLocked(items, { source, commitId, policyVersion, deferWorker = false } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new RecycleError("empty-purge-batch", "没有可删除的会话", { status: 400 });
    }
    const ids = new Set(items.map((item) => item.id));
    const targetItems = items.map((item) => {
      const found = this.manifest.items.find((candidate) => candidate.id === item.id);
      if (!found) {
        throw new RecycleError("snapshot-stale", "回收站内容在确认后发生变化，请重新打开确认框", {
          status: 409,
        });
      }
      return found;
    });
    for (const item of targetItems) {
      await this._assertTrashItemDir(item.id, { allowMissing: false });
    }
    const existingQueue = await this.store.loadPurgeQueue();
    const guardsByItem = new Map();
    try {
      const cache = this._service("sessionProjectionCache");
      if (cache) pruneProjectionCacheGuards(cache);
      for (const item of targetItems) {
        guardsByItem.set(item.id, await this._beginProjectionCacheGuards(item, { skipPrune: true }));
      }
    } catch (cause) {
      for (const guards of guardsByItem.values()) {
        for (const guard of [...guards].reverse()) guard.rollback();
      }
      throw new RecycleError("projection-cache-protection-unavailable",
        "无法建立投影缓存删除保护，未执行任何删除", { status: 500, cause });
    }

    const journal = {
      version: PURGE_BATCH_JOURNAL_VERSION,
      kind: "purge-batch",
      phase: "ready",
      commitId,
      source,
      items: targetItems,
      createdAt: new Date(this._now()).toISOString(),
      ...(policyVersion !== undefined ? { policyVersion } : {}),
    };
    try {
      await this.store.saveJournal(journal);
    } catch (error) {
      let saved = null;
      try {
        saved = await this.store.loadJournal();
      } catch {
        // Treat as not saved below.
      }
      if (!(saved?.version === PURGE_BATCH_JOURNAL_VERSION && saved.kind === "purge-batch" &&
            saved.phase === "ready" && saved.commitId === commitId)) {
        for (const guards of guardsByItem.values()) {
          for (const guard of [...guards].reverse()) guard.rollback();
        }
        try {
          await this._clearJournal();
        } catch {
          // The journal was never observed as ready.
        }
        throw error;
      }
    }
    this.journal = journal;
    await this._step("purge-batch-after-journal", { commitId });

    const nowIso = new Date(this._now()).toISOString();
    try {
      for (const item of targetItems) {
        if (existingQueue.entries.some((entry) => entry.item.id === item.id)) continue;
        existingQueue.entries.push({
          commitId,
          source,
          item,
          stage: "pending-dir",
          candidates: null,
          attempts: 0,
          createdAt: nowIso,
          nextRetryAt: nowIso,
          lastWarnings: [],
          needsAttention: false,
        });
      }
      await this._persistQueue(existingQueue);
    } catch (error) {
      throw new RecycleError("purge-outcome-unknown",
        "无法确认永久删除结果，请刷新回收站查看状态", { status: 500, cause: error });
    }
    await this._step("purge-batch-after-queue", { commitId });

    const nextManifest = {
      ...this.manifest,
      version: MANIFEST_VERSION,
      revision: (this.manifest.revision ?? 0) + 1,
      items: this.manifest.items.filter((item) => !ids.has(item.id)),
    };
    try {
      await this._persistManifest(nextManifest);
      this.manifest = nextManifest;
      this._rebuildManifestSummary(this.manifest);
      await this._refreshCacheAfterWrite();
    } catch (error) {
      let observed;
      try {
        observed = await this.store.load();
      } catch {
        throw new RecycleError("purge-outcome-unknown",
          "无法确认永久删除结果，请刷新回收站查看状态", { status: 500, cause: error });
      }
      if (observed.items.some((item) => ids.has(item.id))) {
        throw new RecycleError("purge-outcome-unknown",
          "无法确认永久删除结果，请刷新回收站查看状态", { status: 500, cause: error });
      }
      this.manifest = observed;
      this._statusCache.manifestSig = null;
      this._rebuildManifestSummary(this.manifest);
      await this._refreshCacheAfterWrite();
    }
    this._mutationEpoch += 1;
    this._retainedScanCache = null;
    for (const [id, guards] of guardsByItem) this._itemGuards.set(id, guards);
    await this._step("purge-batch-after-manifest", { commitId });
    try {
      await this._clearJournal();
    } catch (error) {
      console.warn("[dsh-session-record-recycle] 批量删除已提交但清理 journal 失败，将由恢复流程处理", error);
    }
    if (!deferWorker) this._scheduleWorker();
    this._rescheduleSweep();
    return {
      commitId,
      removedIds: targetItems.map((item) => item.id),
      removedSessions: targetItems.reduce((sum, item) => sum + item.sessionIds.length, 0),
      removedBytes: targetItems.reduce((sum, item) => sum + (item.totalBytes ?? 0), 0),
      revision: this.manifest.revision,
    };
  }

  _planSummary(plan) {
    const items = [...plan.ids].map((id) => plan.snapshots.get(id));
    return {
      planId: plan.planId,
      scope: plan.scope,
      sealed: plan.sealed,
      itemCount: plan.ids.size,
      sessionCount: items.reduce((sum, item) => sum + (item?.sessionIds?.length ?? 0), 0),
      bytes: items.reduce((sum, item) => sum + (item?.totalBytes ?? 0), 0),
    };
  }

  _assertPlanUsable(plan, nowMs) {
    if (!plan) {
      throw new RecycleError("plan-not-found", "删除计划不存在或已过期，请重新打开确认框", {
        status: 409,
      });
    }
    if (plan.expiresAtMs <= nowMs) {
      this._plans.delete(plan.planId);
      throw new RecycleError("plan-expired", "删除计划已过期，请重新打开确认框", { status: 409 });
    }
  }

  async purgeBatchPlan(body = {}) {
    return this._enqueue(async () => {
      if (this.managementPending) {
        throw new RecycleError("plugin-management-pending", "正在禁用或卸载插件，请稍后重试", { status: 409 });
      }
      await this._loadForMutation();
      const nowMs = this._now();
      for (const [id, plan] of this._plans) {
        if (plan.expiresAtMs <= nowMs) this._plans.delete(id);
      }
      const action = body.action;
      if (action === "start") {
        const scope = body.scope;
        if (scope !== "all" && scope !== "selected") {
          throw new RecycleError("invalid-argument", "删除范围无效", { status: 400 });
        }
        const planId = randomUUID();
        const plan = {
          planId,
          scope,
          ids: new Set(),
          snapshots: new Map(),
          sealed: false,
          createdAtMs: nowMs,
          expiresAtMs: nowMs + this.planTtlMs,
        };
        if (scope === "all") {
          for (const item of this.manifest.items) {
            plan.ids.add(item.id);
            plan.snapshots.set(item.id, structuredClone(item));
          }
          plan.sealed = true;
        }
        this._plans.set(planId, plan);
        return this._planSummary(plan);
      }
      const plan = this._plans.get(body.planId);
      this._assertPlanUsable(plan, nowMs);
      if (action === "add") {
        if (plan.scope !== "selected" || plan.sealed) {
          throw new RecycleError("plan-not-editable", "该删除计划不可继续添加条目", { status: 409 });
        }
        if (!Array.isArray(body.ids) || body.ids.length === 0) {
          throw new RecycleError("invalid-argument", "待删除条目列表无效", { status: 400 });
        }
        for (const id of body.ids) {
          this._assertTrashId(id);
          const { item } = this._findTrashItem(id);
          plan.ids.add(id);
          plan.snapshots.set(id, structuredClone(item));
        }
        return this._planSummary(plan);
      }
      if (action === "seal") {
        if (plan.ids.size === 0) {
          throw new RecycleError("empty-purge-selection", "没有选中可删除的会话", { status: 400 });
        }
        for (const id of plan.ids) {
          const current = this.manifest.items.find((item) => item.id === id);
          if (!current ||
              JSON.stringify(current) !== JSON.stringify(plan.snapshots.get(id))) {
            throw new RecycleError("snapshot-stale", "回收站内容在确认前发生变化，请重新选择", {
              status: 409,
            });
          }
        }
        plan.sealed = true;
        return this._planSummary(plan);
      }
      throw new RecycleError("invalid-argument", "不支持的删除计划操作", { status: 400 });
    });
  }

  async confirmPurgeBatch(planId, requestId) {
    return this._enqueue(async () => {
      if (this.managementPending) {
        throw new RecycleError("plugin-management-pending", "正在禁用或卸载插件，请稍后重试", { status: 409 });
      }
      if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 200) {
        throw new RecycleError("invalid-request-id", "请求标识无效", { status: 400 });
      }
      if (this._recentCommits.has(requestId)) return this._recentCommits.get(requestId);
      await this._loadForMutation();
      const nowMs = this._now();
      const plan = this._plans.get(planId);
      this._assertPlanUsable(plan, nowMs);
      if (!plan.sealed) {
        throw new RecycleError("plan-not-sealed", "删除计划尚未完成，请重新打开确认框", { status: 409 });
      }
      const items = [];
      for (const id of plan.ids) {
        const current = this.manifest.items.find((item) => item.id === id);
        if (!current ||
            JSON.stringify(current) !== JSON.stringify(plan.snapshots.get(id))) {
          throw new RecycleError("snapshot-stale", "回收站内容在确认后发生变化，请重新打开确认框", {
            status: 409,
          });
        }
        items.push(current);
      }
      const result = await this._commitBatchLocked(items, {
        source: "manual",
        commitId: randomUUID(),
      });
      this._plans.delete(planId);
      const response = { ...result, cleanup: await this._cleanupStatus() };
      this._recentCommits.set(requestId, response);
      while (this._recentCommits.size > 100) {
        const oldest = this._recentCommits.keys().next().value;
        this._recentCommits.delete(oldest);
      }
      return response;
    });
  }

  async cleanupStatus() {
    if (this.disposed) {
      throw new RecycleError("recycle-unloading",
        "会话回收站插件正在卸载或重载，请稍后重试", { status: 503 });
    }
    const canUseFastPath = this.manifest && this.settings &&
      this._statusCache.manifestSummary &&
      this._statusCache.queueSummary &&
      this._storeMethodIntact("load") &&
      this._storeMethodIntact("loadSettings") &&
      this._storeMethodIntact("loadPurgeQueue") &&
      this._storeMethodIntact("loadJournal");
    if (canUseFastPath) {
      try {
        const sigs = await this._readDataFileSigs();
        const cache = this._statusCache;
        if (sigs.journal === "ENOENT" &&
            sigs.manifest === cache.manifestSig &&
            sigs.queue === cache.queueSig &&
            sigs.settings === cache.settingsSig) {
          return this._buildCleanupPayload();
        }
      } catch {
        // Fall through to the serial path, which preserves the previous
        // error and fail-closed semantics for unreadable data files.
      }
    }
    if (this._statusRefreshPromise) return this._statusRefreshPromise;
    const refresh = this._enqueue(async () => {
      await this._load();
      const canCacheQueue = this._storeMethodIntact("loadPurgeQueue");
      let sigs = null;
      if (canCacheQueue) {
        try {
          sigs = await this._readDataFileSigs();
        } catch {
          sigs = null;
        }
      }
      if (!canCacheQueue || !this._statusCache.queueSummary || !sigs ||
          this._statusCache.queueSig !== sigs.queue) {
        const queue = await this.store.loadPurgeQueue();
        this._rebuildQueueSummary(queue);
      }
      await this._refreshCacheAfterWrite();
      return this._buildCleanupPayload();
    }).finally(() => {
      if (this._statusRefreshPromise === refresh) this._statusRefreshPromise = null;
    });
    this._statusRefreshPromise = refresh;
    return refresh;
  }

  async purge(id) {
    return this._enqueue(async () => {
      if (this.managementPending) {
        throw new RecycleError("plugin-management-pending", "正在禁用或卸载插件，请稍后重试", { status: 409 });
      }
      await this._loadForMutation();
      this._assertTrashId(id);
      const { item } = this._findTrashItem(id);
      await this._commitBatchLocked([item], {
        source: "manual",
        commitId: randomUUID(),
      });
      return {
        state: await this._snapshot(),
        itemId: id,
        removedImageCount: 0,
        skippedImageCount: 0,
        warnings: [],
        cleanupPending: true,
      };
    });
  }

  _knownPause() {
    const cached = this._lastClockPause;
    if (cached && cached.policyVersion === this.settings.policyVersion &&
        (cached.epoch === this.settings.clockEpoch ||
          (Object.hasOwn(cached, "attemptedEpoch") && cached.attemptedEpoch === this.settings.clockEpoch))) {
      return cached.pause;
    }
    if (this.settings.watermarkRetryEventId) {
      return { reason: "clock-watermark-persist-failed", eventId: this.settings.watermarkRetryEventId };
    }
    return this.settings.clockPause;
  }

  _currentClockAnchor() {
    return this._clockAnchor?.epoch === this.settings.clockEpoch ? this._clockAnchor : null;
  }

  _highWater() {
    return Math.max(this.settings.clockHighWaterMs, this._currentClockAnchor()?.highWaterMs ?? 0);
  }

  _clockFault(now, mono) {
    if (!validRetentionTime(now)) return { reason: "invalid-time" };
    const anchor = this._currentClockAnchor();
    const high = this._highWater();
    let earliest = high - CLOCK_ROLLBACK_TOLERANCE_MS;
    let latest = high ? high + MAX_TRUSTED_FORWARD_JUMP_MS : Infinity;
    if (anchor) {
      const expected = anchor.wallMs + (mono - anchor.monoMs);
      earliest = Math.max(earliest, expected - CLOCK_ROLLBACK_TOLERANCE_MS);
      latest = Math.min(latest, expected + MONOTONIC_FORWARD_TOLERANCE_MS);
    } else {
      // The detecting process is gone. Keep its safe boundary until the
      // owner corrects the wall clock or explicitly recalibrates.
      const pause = this.settings.clockPause;
      if (pause?.reason === "clock-jump") latest = Math.min(latest, pause.boundaryMs);
      if (pause?.reason === "clock-rollback") earliest = Math.max(earliest, pause.boundaryMs);
    }
    if (now < earliest) return { reason: "clock-rollback", boundaryMs: earliest };
    if (now > latest) return { reason: "clock-jump", boundaryMs: latest };
    return null;
  }

  _eventId(reason) {
    return this._knownPause()?.eventId ?? pauseEventId(reason, this.settings.clockEpoch,
      this.settings.clockHighWaterMs, this.settings.policyVersion);
  }

  _retentionPause(now, days) {
    if (this.settingsError) {
      const warning = this._settingsReadError?.code === "invalid-settings" ? PAUSE_WARNINGS["invalid-settings"]
        : "无法安全读取自动清理设置，自动清理已暂停，请检查设置文件";
      return { pauseReason: "invalid-settings", warning, pauseEventId: pauseEventId("invalid-settings", this.settingsError) };
    }
    if (days === null) return null;
    const fault = this._clockFault(now, this.monotonicNow()) ??
      (this.settings.retentionDays !== null ? this._knownPause() : null);
    if (!fault) return null;
    return { pauseReason: fault.reason, warning: PAUSE_WARNINGS[fault.reason],
      pauseEventId: this._eventId(fault.reason) };
  }

  _acceptClock(now, mono, highWaterMs) {
    this._clockAnchor = { wallMs: now, monoMs: mono, highWaterMs, epoch: this.settings.clockEpoch };
    this._lastClockPause = null;
  }

  async _checkRetentionClock(now) {
    const mono = this.monotonicNow();
    const settings = this.settings;
    const fault = this._clockFault(now, mono);
    const previous = this._knownPause();
    if (fault) {
      const pause = { ...fault, eventId: this._eventId(fault.reason) };
      this._lastClockPause = { pause, policyVersion: settings.policyVersion, epoch: settings.clockEpoch };
      // An unreadable clock cannot supersede a known jump boundary on disk.
      if (settings.clockPause?.reason !== pause.reason && !(fault.reason === "invalid-time" && settings.clockPause)) {
        const updated = { ...settings, clockPause: pause };
        try {
          await this._persistSettings(updated);
          this.settings = updated;
          await this._refreshCacheAfterWrite();
        } catch (error) {
          console.warn("[dsh-session-record-recycle] 无法保存时钟暂停记录", error);
        }
      }
      return fault.reason;
    }

    const high = Math.max(now, this._highWater());
    if (previous || !settings.clockHighWaterMs || high - settings.clockHighWaterMs > WATERMARK_INTERVAL_MS) {
      const updated = { ...settings, clockHighWaterMs: high };
      if (previous) {
        delete updated.clockPause;
        delete updated.watermarkRetryEventId;
        updated.clockEpoch = randomUUID();
      }
      try {
        await this._persistSettings(updated);
        this.settings = updated;
        await this._refreshCacheAfterWrite();
      } catch {
        const reason = "clock-watermark-persist-failed";
        const eventId = this._eventId(reason);
        this._lastClockPause = {
          pause: { reason, eventId }, policyVersion: settings.policyVersion,
          epoch: settings.clockEpoch, attemptedEpoch: updated.clockEpoch,
        };
        // A failure may happen after rename. Re-publish the previous trusted
        // watermark with the retry notice if storage accepts a subsequent write.
        const paused = { ...settings, watermarkRetryEventId: eventId };
        try {
          await this._persistSettings(paused);
          this.settings = paused;
          await this._refreshCacheAfterWrite();
        } catch (error) {
          console.warn("[dsh-session-record-recycle] 无法保存水位重试记录", error);
        }
        return reason;
      }
    }
    this._acceptClock(now, mono, high);
    return null;
  }

  async previewRetentionSettings({ retentionDays } = {}) {
    return this._enqueue(async () => {
      await this._load();
      assertRetentionDays(retentionDays);
      const now = this.now();
      const pause = this._retentionPause(now, retentionDays);
      const alreadyOverdueCount = retentionDays === null || !validRetentionTime(now) ? 0
        : this.manifest.items.filter((item) => Date.parse(item.deletedAt) + retentionDays * DAY_MS <= now).length;
      return { retentionDays, existingCount: this.manifest.items.length, alreadyOverdueCount,
        recoveryRequired: Boolean(pause), ...pause };
    });
  }

  _manifestForSettings(settings, applyToExisting) {
    let items;
    if (settings.retentionDays === null) {
      if (!this.manifest.items.some(hasRetentionFields)) return null;
      items = this.manifest.items.map(withoutDeadline);
    } else {
      if (!applyToExisting || !this.manifest.items.length) return null;
      const expiresAt = new Date(Date.parse(settings.appliedAt) + settings.retentionDays * DAY_MS).toISOString();
      items = this.manifest.items.map((item) => ({
        ...item, expiresAt, retentionPolicyVersion: settings.policyVersion,
      }));
    }
    return { ...this.manifest, revision: this.manifest.revision + 1, items };
  }

  async _applyRetentionJournal(journal) {
    const { manifest, settings, commitId } = journal;
    if (!manifest && ((journal.operation === "recalibrate" && this.manifest.items.length > 0) ||
        (settings.retentionDays === null && this.manifest.items.some(hasRetentionFields)))) {
      throw new RecycleError("invalid-journal", "保留期事务缺少用于重置已有期限的清单", { status: 500 });
    }
    if (manifest) {
      // Retention authorizes changing deadlines only. A missing/replaced
      // manifest must never be repopulated with unrelated session paths.
      if (!isDeepStrictEqual(this.manifest, manifest) &&
          (manifest.revision !== this.manifest.revision + 1 || manifest.sessionRoot !== this.manifest.sessionRoot ||
           !isDeepStrictEqual(manifest.items.map(withoutDeadline), this.manifest.items.map(withoutDeadline)))) {
        throw new RecycleError("journal-recovery-ambiguous",
          "回收站清单与保留期事务不一致，已保留日志和会话", { status: 409 });
      }
      await this._persistManifest(manifest);
      this.manifest = manifest;
      this._rebuildManifestSummary(this.manifest);
      this._mutationEpoch += 1;
      this._retainedScanCache = null;
      await this._refreshCacheAfterWrite();
      await this._step("retention-after-manifest", { commitId });
    }
    await this._persistSettings(settings);
    await this._step("retention-after-settings", { commitId });
    try {
      await this._clearJournal();
    } catch (error) {
      // Directory fsync can fail after unlink. Leave the ready record for replay.
      if (!await this.store.loadJournal()) await this.store.saveJournal(journal);
      throw error;
    }
    this.settings = settings;
    this.settingsError = null;
    this._settingsReadError = null;
    this._lastClockPause = null;
    await this._refreshCacheAfterWrite();
  }

  async _commitRetention(operation, settings, applyToExisting) {
    const journal = {
      version: JOURNAL_VERSION, kind: "retention", phase: "ready", commitId: randomUUID(),
      operation, createdAt: settings.appliedAt ?? new Date().toISOString(),
      settings, manifest: this._manifestForSettings(settings, applyToExisting),
    };
    await this.store.saveJournal(journal);
    this.journal = journal;
    await this._step("retention-after-journal", { commitId: journal.commitId });
    await this._applyRetentionJournal(journal);
    this._rescheduleSweep();
  }

  async updateRetentionSettings({ retentionDays, applyToExisting = false } = {}) {
    return this._enqueue(async () => {
      await this._loadForMutation();
      assertRetentionDays(retentionDays);
      if (typeof applyToExisting !== "boolean") {
        throw new RecycleError("invalid-argument", "applyToExisting 必须是布尔值", { status: 400 });
      }
      if (this.settingsError) {
        throw new RecycleError("invalid-settings", "回收站设置文件损坏，请先重置为一直保留", { status: 409 });
      }
      const now = this.now();
      const mono = this.monotonicNow();
      const current = this.settings;
      const pause = this._retentionPause(now, retentionDays);
      if (pause) {
        throw new RecycleError("retention-paused", "自动清理已暂停，请先核对系统时间并重新计时", { status: 409 });
      }
      const settings = { ...current, retentionDays, policyVersion: current.policyVersion + 1,
        appliedAt: validRetentionTime(now) ? new Date(now).toISOString() : current.appliedAt };
      delete settings.clockPause;
      delete settings.watermarkRetryEventId;
      if (retentionDays !== null) {
        settings.clockHighWaterMs = Math.max(this._highWater(), now);
      } else {
        // Preserve evidence even when the owner disables during a jump first
        // noticed by a read-only preview, before the next scheduled sweep.
        const fault = this._clockFault(now, mono);
        if (fault) settings.clockPause = { ...fault, eventId: randomUUID() };
      }
      await this._commitRetention("settings", settings, applyToExisting);
      if (retentionDays !== null) this._acceptClock(now, mono, settings.clockHighWaterMs);
      const state = await this._snapshot();
      return { retention: state.retention, state };
    });
  }

  async recoverRetention(body = {}) {
    const { action, eventId, retentionDays } = body ?? {};
    const recalibrate = action === "recalibrate";
    const fields = recalibrate ? ["action", "eventId", "retentionDays"] : ["action"];
    if ((!recalibrate && action !== "reset-settings") || Object.keys(body).some((key) => !fields.includes(key)) ||
        (recalibrate && (typeof eventId !== "string" || !eventId.length || eventId.length > 300 ||
          (retentionDays !== undefined && ![7, 14, 30].includes(retentionDays))))) {
      throw new RecycleError("invalid-argument", "保留期恢复参数无效", { status: 400 });
    }
    return this._enqueue(async () => {
      await this._loadForMutation();
      const now = this.now();
      const mono = this.monotonicNow();
      const days = recalibrate ? retentionDays ?? this.settings.retentionDays : null;
      if (recalibrate) {
        if (this.settingsError) {
          throw new RecycleError("invalid-settings", "回收站设置损坏，请先重置为一直保留", { status: 409 });
        }
        // In manual mode an explicit day selection recovers the paused
        // prospective policy identified by /settings/preview.
        const pause = this._retentionPause(now, days);
        if (!pause) {
          throw new RecycleError("retention-not-paused", "当前保留期策略无需重新计时", { status: 409 });
        }
        if (eventId !== pause.pauseEventId) {
          throw new RecycleError("stale-retention-event", "暂停事件已变更，请刷新回收站后重试", { status: 409 });
        }
      } else if (!this.settingsError) {
        throw new RecycleError("settings-valid", "回收站设置正常，无需重置", { status: 409 });
      }
      if (!validRetentionTime(now)) {
        throw new RecycleError("invalid-time", PAUSE_WARNINGS["invalid-time"], { status: 409 });
      }
      if (!recalibrate) {
        if (this._settingsReadError?.code !== "invalid-settings") throw this._settingsReadError;
        await this.store.backupCorruptSettings();
      }
      const settings = { ...defaultSettings(), retentionDays: days,
        policyVersion: this.settings.policyVersion + 1, appliedAt: new Date(now).toISOString(),
        clockHighWaterMs: now, clockEpoch: randomUUID() };
      await this._commitRetention(action, settings, true);
      this._acceptClock(now, mono, now);
      const state = await this._snapshot();
      return { action, zeroDeleted: true, retention: state.retention, state };
    });
  }

  _dueRetentionItems(now) {
    if (!validRetentionTime(now)) return [];
    return this.manifest.items.filter((item) => hasValidDeadline(item) &&
      Date.parse(item.deletedAt) <= now + FUTURE_TIMESTAMP_TOLERANCE_MS && Date.parse(item.expiresAt) <= now);
  }

  async checkRetentionExpiry(now) {
    if (this.disposed) {
      throw new RecycleError("recycle-unloading",
        "会话回收站插件正在卸载或重载，请稍后重试", { status: 503 });
    }
    const aggregate = {
      removedIds: [],
      removedSessions: 0,
      removedBytes: 0,
      revision: null,
      commitId: null,
      commitIds: [],
      chunks: 0,
    };
    let terminalReason = null;
    for (;;) {
      if (this.disposed) {
        terminalReason = "disposed";
        break;
      }
      let step;
      try {
        step = await this._enqueue(async () => {
          if (this.disposed) return { stop: true, reason: "disposed" };
          if (this.managementPending) return { stop: true, reason: "management-pending" };
          await this._load();
          if (this.journal) return { stop: true, reason: "transaction-pending" };
          if (this.settingsError) return { stop: true, reason: "invalid-settings" };
          if (this.settings.retentionDays === null) return { stop: true, reason: "disabled" };
          const wall = now === undefined ? this.now() : now;
          const reason = await this._checkRetentionClock(wall);
          if (reason) return { stop: true, reason };
          const due = this._dueRetentionItems(wall);
          if (due.length === 0) return { stop: true, reason: null };
          due.sort((a, b) =>
            Date.parse(a.expiresAt) - Date.parse(b.expiresAt) || a.id.localeCompare(b.id));
          const chunk = due.slice(0, this.retentionCommitChunkSize);
          const committed = await this._commitBatchLocked(chunk, {
            source: "expired",
            commitId: randomUUID(),
            policyVersion: this.settings.policyVersion,
            deferWorker: true,
          });
          return {
            stop: due.length <= chunk.length,
            reason: null,
            committed,
          };
        });
      } catch (error) {
        if (aggregate.removedIds.length > 0 && !this.disposed) {
          this._scheduleWorker();
          this._rescheduleSweep();
        }
        throw error;
      }
      if (step.committed) {
        aggregate.removedIds.push(...step.committed.removedIds);
        aggregate.removedSessions += step.committed.removedSessions;
        aggregate.removedBytes += step.committed.removedBytes;
        aggregate.revision = step.committed.revision;
        aggregate.commitId = step.committed.commitId;
        aggregate.commitIds.push(step.committed.commitId);
        aggregate.chunks += 1;
      }
      if (step.stop) {
        terminalReason = step.reason;
        break;
      }
      await yieldEventLoop();
    }
    if (aggregate.removedIds.length > 0) {
      if (!this.disposed) {
        this._scheduleWorker();
        this._rescheduleSweep();
      }
      return {
        expired: aggregate.removedIds.length,
        commitId: aggregate.commitId,
        removedIds: aggregate.removedIds,
        removedSessions: aggregate.removedSessions,
        removedBytes: aggregate.removedBytes,
        revision: aggregate.revision,
        chunks: aggregate.chunks,
        commitIds: aggregate.commitIds,
        ...(terminalReason ? { stoppedReason: terminalReason } : {}),
      };
    }
    return { expired: 0, reason: terminalReason };
  }

  async confirmPendingRetentionExpiry() {
    return { expired: 0, state: await this.state() };
  }
}

export function createSessionRecycleService(ctx, options = {}) {
  return new SessionRecycleService(ctx, options);
}
