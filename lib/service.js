import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { RecycleError } from "./errors.js";
import { buildDeletionGroup, planTokenFor } from "./graph.js";
import {
  collectSessionLogFiles,
  isSessionLogFilename,
  readFirstSessionLogRecord,
  scanSessionDirectories,
  scanStorageReferences,
  removeExclusiveImageObjects,
} from "./attachments.js";
import {
  assertContainedPath,
  assertRestoreDestination,
  assertSessionDirectory,
  resolveStoredRelative,
} from "./path-guard.js";
import { JOURNAL_VERSION, ManifestStore, PURGE_JOURNAL_VERSION } from "./manifest.js";
import { beginProjectionCacheDeletion, lifecycleFromHeader, lifecycleKey } from "./projection-cache.js";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;
const PREVIEW_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const TRASH_ID_PATTERN = /^r-[a-zA-Z0-9-]{1,100}$/;
const DEFAULT_SESSION_ROOT_NAME = "sessions";
const RECYCLE_DATA_DIR_NAME = "session-recycle";
const CLEANUP_RETRY_BASE_MS = 30_000;
const CLEANUP_RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const CLEANUP_RETRY_TICK_MS = 60_000;
const CLEANUP_RETRY_MAX_ATTEMPTS = 10;
const CLEANUP_COALESCE_MS = 50;
const CLEANUP_WARNING_LIMIT = 30;
const CLEANUP_WARNING_CHARS = 600;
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

function cleanupWarningsForBacklog(warnings) {
  return warnings
    .slice(0, CLEANUP_WARNING_LIMIT)
    .map((warning) => String(warning).slice(0, CLEANUP_WARNING_CHARS));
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
    this.manifest = null;
    this.journal = undefined;
    this.queue = Promise.resolve();
    this.disposed = false;
    this.managementPending = false;
    this.cleanupPending = false;
    this.lastPurgeCleanup = null;
    this.cleanupRetryTimer = null;
    this._cleanupCoalesceTimer = null;
    this._pendingPurgeCleanups = [];
    this.cleanupCoalesceMs = Number.isFinite(options.cleanupCoalesceMs) && options.cleanupCoalesceMs >= 0
      ? Math.floor(options.cleanupCoalesceMs)
      : CLEANUP_COALESCE_MS;
    this.cleanupRetryBaseMs = Number.isFinite(options.cleanupRetryBaseMs) && options.cleanupRetryBaseMs >= 1
      ? Math.floor(options.cleanupRetryBaseMs)
      : CLEANUP_RETRY_BASE_MS;
    this.cleanupRetryMaxMs = Number.isFinite(options.cleanupRetryMaxMs) && options.cleanupRetryMaxMs >= 1
      ? Math.max(this.cleanupRetryBaseMs, Math.floor(options.cleanupRetryMaxMs))
      : CLEANUP_RETRY_MAX_MS;
    this.cleanupRetryTickMs = Number.isFinite(options.cleanupRetryTickMs) && options.cleanupRetryTickMs >= 1
      ? Math.floor(options.cleanupRetryTickMs)
      : CLEANUP_RETRY_TICK_MS;
    this.cleanupRetryMaxAttempts = Number.isInteger(options.cleanupRetryMaxAttempts) &&
      options.cleanupRetryMaxAttempts >= 1
      ? options.cleanupRetryMaxAttempts
      : CLEANUP_RETRY_MAX_ATTEMPTS;
  }

  async _load() {
    // Another instance may have committed or recovered the previous operation.
    this.journal = await this.store.loadJournal();
    const kind = this.journal?.kind;
    this.manifest = await this.store.load({ requireExisting: kind === "restore" || kind === "purge" });
    if (this.journal) await this._recoverJournal();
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
      await this._runPendingPurgeCleanups();
      if (this.managementPending) {
        throw new RecycleError("plugin-management-pending", "正在禁用或卸载插件，请稍后重试", { status: 409 });
      }
      if (option !== "keep") {
        await this._loadForMutation();
        if (this.manifest.items.length > 0) {
          throw new RecycleError("trash-not-empty", "回收站还有会话，请刷新后处理剩余条目", { status: 409 });
        }
        if (option === "purge") {
          const { status } = await this._cleanupStatus();
          if (status !== "idle" && status !== "complete") {
            throw new RecycleError("cleanup-not-complete",
              "后台清理尚未完成，请等待清理后重试，或打开回收站查看状态", { status: 409 });
          }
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
    }
  }

  async _step(name, detail) {
    if (this.onStep) await this.onStep(name, detail);
  }

  async _clearJournal() {
    await this.store.clearJournal();
    this.journal = null;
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
    this._triggerPendingPurgeCleanupsNow();
    this.disposed = true;
    this.stopCleanupRetries();
    return this.queue;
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
        await this.store.save(next);
        this.manifest = next;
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
    if (this.cleanupPending) return { status: "running" };
    try {
      const { entries } = await this.store.loadCleanupBacklog();
      if (entries.length > 0) {
        const nextRetryAt = entries.reduce((earliest, entry) =>
          Date.parse(entry.nextRetryAt) < Date.parse(earliest) ? entry.nextRetryAt : earliest,
          entries[0].nextRetryAt);
        return { status: "retry-pending", pendingCount: entries.length, nextRetryAt };
      }
      if (this.lastPurgeCleanup?.warnings.length) return { status: "unavailable" };
      return { status: this.lastPurgeCleanup ? "complete" : "idle" };
    } catch {
      // The recycle bin is still usable if its separate cleanup queue is unreadable.
      return { status: "unavailable" };
    }
  }

  async _snapshot() {
    const items = [...this.manifest.items]
      .sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)))
      .map((item) => ({
        id: item.id,
        rootId: item.rootId,
        rootLabel: item.rootLabel,
        deletedAt: item.deletedAt,
        sessionCount: item.sessionIds.length,
        sessionIds: [...item.sessionIds],
        sizeBytes: item.totalBytes ?? 0,
      }));
    return {
      trash: items,
      totalItems: items.length,
      totalSessions: items.reduce((sum, item) => sum + item.sessionCount, 0),
      totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
      cleanup: await this._cleanupStatus(),
    };
  }

  async state() {
    // purge 提交后会在后台持续做全量引用扫描。此时 manifest 已经落盘，
    // 直接读内存快照，不要把回收站面板/Toast 的读取也堵在扫描后面。
    if (!this.disposed && this.cleanupPending && this.manifest) return this._snapshot();
    return this._enqueue(async () => {
      await this._runPendingPurgeCleanups();
      await this._load();
      return this._snapshot();
    });
  }

  async waitForPendingCleanup() {
    this._triggerPendingPurgeCleanupsNow();
    await this.queue;
    return this.lastPurgeCleanup;
  }

  _clearCleanupCoalesceTimer() {
    if (this._cleanupCoalesceTimer) clearTimeout(this._cleanupCoalesceTimer);
    this._cleanupCoalesceTimer = null;
  }

  _schedulePurgeCleanup() {
    this._clearCleanupCoalesceTimer();
    const delay = this.cleanupCoalesceMs;
    this._cleanupCoalesceTimer = setTimeout(() => {
      this._cleanupCoalesceTimer = null;
      if (this._pendingPurgeCleanups.length === 0) return;
      this._enqueue(() => this._runPendingPurgeCleanups()).catch((error) => {
        console.warn("[dsh-session-record-recycle] 合并后台清理失败", error);
      });
    }, delay);
    this._cleanupCoalesceTimer.unref?.();
  }

  _triggerPendingPurgeCleanupsNow() {
    this._clearCleanupCoalesceTimer();
    if (this._pendingPurgeCleanups.length === 0 || this.disposed) return;
    this._enqueue(() => this._runPendingPurgeCleanups()).catch((error) => {
      console.warn("[dsh-session-record-recycle] 立即触发后台清理失败", error);
    });
  }

  startCleanupRetries() {
    if (this.cleanupRetryTimer) return;
    this.cleanupRetryTimer = setInterval(() => {
      this.retryCleanupBacklog().catch((error) => {
        console.warn("[dsh-session-record-recycle] 清理重试定时检查失败", error);
      });
    }, this.cleanupRetryTickMs);
    this.cleanupRetryTimer.unref?.();
    // 启动后先检查一次，接上上一次进程退出时留下的重试队列或 journal。
    this.retryCleanupBacklog().catch((error) => {
      console.warn("[dsh-session-record-recycle] 启动清理检查失败", error);
    });
  }

  stopCleanupRetries() {
    if (this.cleanupRetryTimer) clearInterval(this.cleanupRetryTimer);
    this.cleanupRetryTimer = null;
    this._clearCleanupCoalesceTimer();
  }

  _cleanupRetryDelay(attempts) {
    const exponent = Math.max(0, Math.min(30, attempts - 1));
    return Math.min(this.cleanupRetryBaseMs * (2 ** exponent), this.cleanupRetryMaxMs);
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
    const now = Date.now();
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

  /**
   * Retry previously committed-but-unfinished image cleanup. Never touches
   * session logs or manifests again; only idempotent cache/image cleanup.
   */
  async retryCleanupBacklog(now = Date.now()) {
    return this._enqueue(async () => {
      await this._runPendingPurgeCleanups();
      await this._load();
      const backlog = await this.store.loadCleanupBacklog();
      const exhausted = backlog.entries.filter((entry) => entry.attempts > this.cleanupRetryMaxAttempts);
      if (exhausted.length > 0) {
        backlog.entries = backlog.entries.filter((entry) => entry.attempts <= this.cleanupRetryMaxAttempts);
        await this.store.saveCleanupBacklog(backlog);
        for (const entry of exhausted) {
          console.warn(
            `[dsh-session-record-recycle] 清理重试已达上限（${this.cleanupRetryMaxAttempts} 次），不再继续处理 ${entry.item.id}`,
            entry.lastWarnings ?? [],
          );
        }
      }
      const due = backlog.entries.filter((entry) => Date.parse(entry.nextRetryAt) <= now);
      if (due.length === 0) return;
      this.cleanupPending = true;
      try {
        if (due.length === 1) {
          const entry = due[0];
          let warnings;
          let removedCount = 0;
          try {
            const finished = await this._finishPurgeAfterCommit(entry.item, entry.candidates);
            warnings = finished.warnings;
            removedCount = finished.removed.length;
          } catch (error) {
            warnings = [`cleanup-retry-failed:${errorMessage(error)}`];
          }

          if (warnings.length === 0) {
            backlog.entries = backlog.entries.filter((candidate) => candidate.item.id !== entry.item.id);
            this.lastPurgeCleanup = {
              itemId: entry.item.id,
              removedImageCount: removedCount,
              skippedImageCount: entry.candidates.length - removedCount,
              warnings: [],
            };
          } else {
            const attempts = entry.attempts + 1;
            if (attempts > this.cleanupRetryMaxAttempts) {
              backlog.entries = backlog.entries.filter((candidate) => candidate.item.id !== entry.item.id);
              this.lastPurgeCleanup = {
                itemId: entry.item.id,
                removedImageCount: removedCount,
                skippedImageCount: entry.candidates.length - removedCount,
                warnings: [],
              };
              console.warn(
                `[dsh-session-record-recycle] 清理重试已达上限（${this.cleanupRetryMaxAttempts} 次），不再继续处理 ${entry.item.id}`,
                warnings,
              );
            } else {
              const retryAt = new Date(now + this._cleanupRetryDelay(attempts)).toISOString();
              const nextEntry = {
                ...entry,
                attempts,
                nextRetryAt: retryAt,
                lastWarnings: cleanupWarningsForBacklog(warnings),
              };
              backlog.entries = backlog.entries.map((candidate) =>
                candidate.item.id === entry.item.id ? nextEntry : candidate);
              console.warn(
                `[dsh-session-record-recycle] 清理重试仍失败，将于 ${retryAt} 再试`,
                warnings,
              );
            }
          }
          await this.store.saveCleanupBacklog(backlog);
        } else {
          const batch = due.map((entry) => ({
            item: entry.item,
            candidates: entry.candidates,
            projectionGuards: null,
            parkedInBacklog: true,
            cacheCleaned: false,
            cacheWarnings: [],
            backlogEntry: entry,
          }));
          await this._finishBatchPurgeAfterCommit(batch, { now, isRetry: true, clearJournal: false });
        }
      } finally {
        if (this._pendingPurgeCleanups.length === 0) this.cleanupPending = false;
      }
    });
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
      await this._runPendingPurgeCleanups();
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
      await this._runPendingPurgeCleanups();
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
      const item = {
        id: itemId,
        rootId: plan.rootId,
        rootLabel: plan.rootLabel,
        deletedAt: new Date().toISOString(),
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
          items: [...this.manifest.items, item],
          sessionRoot: plan._root,
        };
        await this.store.save(nextManifest);
        this.manifest = nextManifest;
        committed = true;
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
      await this._runPendingPurgeCleanups();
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
          items: this.manifest.items.filter((candidate) => candidate.id !== item.id),
        };
        await this.store.save(nextManifest);
        this.manifest = nextManifest;
        committed = true;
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

  async _beginProjectionCacheGuards(item) {
    const cache = this._service("sessionProjectionCache");
    if (!cache) throw new Error("sessionProjectionCache is unavailable");
    const guards = [];
    try {
      for (const member of item.members) {
        const identity = await this._lifecycleForMember(item, member);
        guards.push(beginProjectionCacheDeletion(cache, member.sessionId, [identity]));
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

  async _rescanForRetainedImages(excludeItemIds) {
    const excluded = excludeItemIds instanceof Set
      ? excludeItemIds
      : Array.isArray(excludeItemIds)
        ? new Set(excludeItemIds)
        : excludeItemIds
          ? new Set([excludeItemIds])
          : new Set();
    const root = await this._currentSessionRoot();
    const paths = [root];
    for (const item of this.manifest.items) {
      if (!excluded.has(item.id)) {
        const checked = await this._assertTrashItemDir(item.id, { allowMissing: false });
        paths.push(checked.path);
      }
    }
    const retained = await scanSessionDirectories(paths);
    const checkedStorage = await assertContainedPath(this.dshHome, ["storages"], {
      allowMissing: true,
      leafKind: "directory",
      code: "unsafe-storage",
      message: "DSH storage 目录包含符号链接或非目录，已停止附件引用判断",
    });
    if (checkedStorage.exists) {
      const storage = await scanStorageReferences(checkedStorage.path);
      for (const hash of storage) retained.add(hash);
    }
    return retained;
  }

  async _cleanupProjectionCacheForEntry(item, projectionGuards) {
    const warnings = [];
    let guards = projectionGuards;
    if (!guards) {
      try {
        guards = await this._beginProjectionCacheGuards(item);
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

  async _parkPendingPurgeCleanupsForNextPurge() {
    this._clearCleanupCoalesceTimer();
    if (this._pendingPurgeCleanups.length === 0) return;

    const toPark = this._pendingPurgeCleanups.filter((entry) => !entry.parkedInBacklog);
    if (toPark.length === 0) return;

    const now = new Date().toISOString();
    const backlog = await this.store.loadCleanupBacklog();
    let backlogDirty = false;
    const completedIds = new Set();

    for (const entry of toPark) {
      if (!entry.cacheCleaned) {
        entry.cacheWarnings = await this._cleanupProjectionCacheForEntry(entry.item, entry.projectionGuards);
        entry.cacheCleaned = true;
      }
      if (entry.candidates.length === 0 && entry.cacheWarnings.length === 0) {
        completedIds.add(entry.item.id);
        continue;
      }
      const previous = backlog.entries.find((candidate) => candidate.item.id === entry.item.id);
      const parkedEntry = {
        item: entry.item,
        candidates: [...new Set(entry.candidates)],
        attempts: previous?.attempts ?? 0,
        createdAt: previous?.createdAt ?? now,
        nextRetryAt: now,
        lastWarnings: cleanupWarningsForBacklog(entry.cacheWarnings),
      };
      backlog.entries = [
        ...backlog.entries.filter((candidate) => candidate.item.id !== entry.item.id),
        parkedEntry,
      ];
      entry.parkedInBacklog = true;
      backlogDirty = true;
    }

    if (backlogDirty) await this.store.saveCleanupBacklog(backlog);
    await this._clearJournal();
    if (completedIds.size > 0) {
      this._pendingPurgeCleanups = this._pendingPurgeCleanups.filter((entry) => !completedIds.has(entry.item.id));
    }
  }

  async _finishBatchPurgeAfterCommit(batch, { now = Date.now(), isRetry = false, clearJournal = true } = {}) {
    const perEntryWarnings = new Map();
    const allCandidates = new Set();

    for (const entry of batch) {
      const warnings = entry.cacheCleaned
        ? [...(entry.cacheWarnings ?? [])]
        : await this._cleanupProjectionCacheForEntry(entry.item, entry.projectionGuards);
      entry.cacheCleaned = true;
      entry.cacheWarnings = warnings;
      perEntryWarnings.set(entry.item.id, [...warnings]);
      for (const hash of entry.candidates) allCandidates.add(hash);
    }

    let finalExclusive = [...allCandidates];
    let rescanWarning = null;
    if (allCandidates.size > 0) {
      try {
        const excludedIds = new Set(batch.map((entry) => entry.item.id));
        const retained = await this._rescanForRetainedImages(excludedIds);
        finalExclusive = [...allCandidates].filter((hash) => !retained.has(hash));
      } catch (error) {
        rescanWarning = `attachment-final-rescan-failed:${errorMessage(error)}`;
        finalExclusive = [];
      }
    }

    const removedSet = new Set();
    const perHashWarnings = new Map();
    let globalDeleteWarning = null;
    if (finalExclusive.length > 0) {
      try {
        const result = await removeExclusiveImageObjects(
          path.join(this.dshHome, "attachments", "v1"),
          finalExclusive,
          { boundaryRoot: this.dshHome },
        );
        for (const hash of result.removed) removedSet.add(hash);
        for (const warning of result.warnings) {
          const list = perHashWarnings.get(warning.hash) ?? [];
          list.push(`attachment-delete-failed:${warning.hash}:${warning.error}`);
          perHashWarnings.set(warning.hash, list);
        }
      } catch (error) {
        globalDeleteWarning = `attachment-delete-failed:${errorMessage(error)}`;
      }
    }

    const allWarnings = [];
    const backlog = await this.store.loadCleanupBacklog();
    let backlogChanged = false;
    const nowIso = new Date(now).toISOString();

    for (const entry of batch) {
      const warnings = perEntryWarnings.get(entry.item.id);
      if (entry.candidates.length > 0) {
        if (rescanWarning) warnings.push(rescanWarning);
        if (globalDeleteWarning) warnings.push(globalDeleteWarning);
        for (const hash of entry.candidates) {
          const hashWarns = perHashWarnings.get(hash);
          if (hashWarns) warnings.push(...hashWarns);
        }
      }
      if (warnings.length === 0) {
        const beforeLen = backlog.entries.length;
        backlog.entries = backlog.entries.filter((candidate) => candidate.item.id !== entry.item.id);
        if (backlog.entries.length !== beforeLen) backlogChanged = true;
      } else {
        const previous = backlog.entries.find((candidate) => candidate.item.id === entry.item.id)
          ?? entry.backlogEntry;
        const attempts = (previous?.attempts ?? 0) + 1;
        if (attempts > this.cleanupRetryMaxAttempts) {
          const beforeLen = backlog.entries.length;
          backlog.entries = backlog.entries.filter((candidate) => candidate.item.id !== entry.item.id);
          if (backlog.entries.length !== beforeLen) backlogChanged = true;
          console.warn(
            `[dsh-session-record-recycle] 清理重试已达上限（${this.cleanupRetryMaxAttempts} 次），不再继续处理 ${entry.item.id}`,
            warnings,
          );
          continue;
        }
        for (const warning of warnings) pushUnique(allWarnings, warning);
        const retryAt = new Date(now + this._cleanupRetryDelay(attempts)).toISOString();
        const nextEntry = {
          item: entry.item,
          candidates: [...new Set(entry.candidates)],
          attempts,
          createdAt: previous?.createdAt ?? nowIso,
          nextRetryAt: retryAt,
          lastWarnings: cleanupWarningsForBacklog(warnings),
        };
        backlog.entries = [
          ...backlog.entries.filter((candidate) => candidate.item.id !== entry.item.id),
          nextEntry,
        ];
        backlogChanged = true;
        if (isRetry) {
          console.warn(
            `[dsh-session-record-recycle] 清理重试仍失败，将于 ${retryAt} 再试`,
            warnings,
          );
        }
      }
    }

    if (backlogChanged) await this.store.saveCleanupBacklog(backlog);
    if (clearJournal) await this._clearJournal();
    if (!isRetry && allWarnings.length > 0) {
      console.warn("[dsh-session-record-recycle] 后台清理警告", allWarnings);
    }

    this.lastPurgeCleanup = {
      itemId: batch[batch.length - 1].item.id,
      itemIds: batch.map((entry) => entry.item.id),
      removedImageCount: removedSet.size,
      skippedImageCount: allCandidates.size - removedSet.size,
      warnings: allWarnings,
    };
  }

  async _runPendingPurgeCleanups() {
    this._clearCleanupCoalesceTimer();
    const batch = this._pendingPurgeCleanups.splice(0);
    if (batch.length === 0) return;

    this.cleanupPending = true;
    try {
      if (batch.length === 1 && !batch[0].parkedInBacklog) {
        const entry = batch[0];
        try {
          const finished = await this._finishPurgeAfterCommit(
            entry.item,
            entry.candidates,
            entry.projectionGuards,
          );
          this.lastPurgeCleanup = {
            itemId: entry.item.id,
            removedImageCount: finished.removed.length,
            skippedImageCount: entry.candidates.length - finished.removed.length,
            warnings: finished.warnings,
          };
          if (finished.warnings.length === 0) {
            await this._clearJournal();
          } else {
            await this._rememberCleanupFailure(entry.item, entry.candidates, finished.warnings);
            await this._clearJournal();
            console.warn("[dsh-session-record-recycle] 后台清理警告", finished.warnings);
          }
        } catch (error) {
          const warning = `background-cleanup-failed:${errorMessage(error)}`;
          this.lastPurgeCleanup = {
            itemId: entry.item.id,
            removedImageCount: 0,
            skippedImageCount: entry.candidates.length,
            warnings: [warning],
          };
          console.warn("[dsh-session-record-recycle] 后台清理未完成，将在下次加载时重试", error);
          try {
            await this._rememberCleanupFailure(entry.item, entry.candidates, [warning]);
            await this._clearJournal();
          } catch (persistError) {
            console.warn(
              "[dsh-session-record-recycle] 清理失败且无法写入自动重试队列，保留 journal",
              persistError,
            );
          }
        }
      } else {
        try {
          await this._finishBatchPurgeAfterCommit(batch);
        } catch (error) {
          const warning = `background-cleanup-failed:${errorMessage(error)}`;
          const allCandidates = new Set(batch.flatMap((entry) => entry.candidates));
          this.lastPurgeCleanup = {
            itemId: batch[batch.length - 1].item.id,
            itemIds: batch.map((entry) => entry.item.id),
            removedImageCount: 0,
            skippedImageCount: allCandidates.size,
            warnings: [warning],
          };
          console.warn("[dsh-session-record-recycle] 后台清理未完成，将在下次加载时重试", error);
          try {
            for (const entry of batch) {
              await this._rememberCleanupFailure(entry.item, entry.candidates, [warning]);
            }
            await this._clearJournal();
          } catch (persistError) {
            console.warn(
              "[dsh-session-record-recycle] 清理失败且无法写入自动重试队列，保留 journal",
              persistError,
            );
          }
        }
      }
    } finally {
      if (this._pendingPurgeCleanups.length === 0) this.cleanupPending = false;
    }
  }

  async purge(id) {
    let resolveEarly;
    let rejectEarly;
    const response = new Promise((resolve, reject) => {
      resolveEarly = resolve;
      rejectEarly = reject;
    });

    const run = this._enqueue(async () => {
      let item;
      let candidateList;
      let projectionGuards;
      let journalMayBeReady = false;
      try {
        await this._parkPendingPurgeCleanupsForNextPurge();
        await this._loadForMutation();
        this._assertTrashId(id);
        ({ item } = this._findTrashItem(id));
        const itemDir = (await this._assertTrashItemDir(item.id, { allowMissing: false })).path;

        let candidates;
        try {
          candidates = await scanSessionDirectories([itemDir]);
        } catch (error) {
          throw new RecycleError("attachment-reference-scan-failed",
            "无法扫描会话内的附件引用，未删除任何数据", {
              status: 409,
              cause: error,
            });
        }

        for (const member of item.members) {
          if (lifecycleKey(member.lifecycle) === undefined) {
            member.lifecycle = await this._lifecycleForMember(item, member);
          }
        }

        candidateList = [...candidates];
        const purgeJournal = {
          version: PURGE_JOURNAL_VERSION,
          kind: "purge",
          phase: "ready",
          root: await this._currentSessionRoot(),
          item,
          candidates: candidateList,
        };

        try {
          projectionGuards = await this._beginProjectionCacheGuards(item);
        } catch (error) {
          throw new RecycleError("projection-cache-protection-unavailable",
            "无法建立投影缓存删除保护，未执行任何删除", { status: 500, cause: error });
        }
        try {
          journalMayBeReady = true;
          await this.store.saveJournal(purgeJournal);
        } catch (error) {
          let saved = null;
          try {
            saved = await this.store.loadJournal();
          } catch {
            // Below we roll the guards back and leave the sessions in place.
          }
          if (!(saved?.version === PURGE_JOURNAL_VERSION && saved.kind === "purge" && saved.phase === "ready" &&
                saved?.item?.id === item.id)) {
            for (const guard of projectionGuards.reverse()) guard.rollback();
            try {
              await this._clearJournal();
              journalMayBeReady = false;
            } catch {
              // The journal was never observed as ready. Recovery will not
              // delete anything for a journal without the ready marker.
            }
            throw error;
          }
        }
        this.journal = purgeJournal;

        await this._removeTrashItemDir(item.id);
        await this._step("purge-after-dir-remove", { itemId: item.id });
        const nextManifest = {
          ...this.manifest,
          items: this.manifest.items.filter((candidate) => candidate.id !== item.id),
        };
        await this.store.save(nextManifest);
        this.manifest = nextManifest;
        await this._step("purge-after-commit", { itemId: item.id });
      } catch (error) {
        if (this._pendingPurgeCleanups.length > 0) this._schedulePurgeCleanup();
        rejectEarly(journalMayBeReady && error?.simulatedCrash !== true
          ? new RecycleError("purge-outcome-unknown",
            "无法确认永久删除结果，请刷新回收站查看状态", { status: 500, cause: error })
          : error);
        return;
      }

      // The manifest no longer exposes the session and the directory is gone.
      // Return to the UI now; coalesce consecutive purge commits so a batch
      // clear shares one retained-reference scan instead of scanning N times.
      this._pendingPurgeCleanups.push({
        item,
        candidates: candidateList,
        projectionGuards,
        parkedInBacklog: false,
        cacheCleaned: false,
        cacheWarnings: [],
      });
      this.cleanupPending = true;
      this._schedulePurgeCleanup();
      resolveEarly({
        state: await this._snapshot(),
        removedImageCount: 0,
        skippedImageCount: candidateList.length,
        warnings: [],
        cleanupPending: true,
      });
    });
    run.catch(rejectEarly);
    return response;
  }
}

export function createSessionRecycleService(ctx, options = {}) {
  return new SessionRecycleService(ctx, options);
}
