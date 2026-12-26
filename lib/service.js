import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { RecycleError } from "./errors.js";
import { buildDeletionGroup, planTokenFor } from "./graph.js";
import {
  collectSessionLogFiles,
  decodeSessionLog,
  isSessionLogFilename,
  scanSessionDirectories,
  scanStorageReferences,
  removeExclusiveImageObjects,
} from "./attachments.js";
import { assertRestoreDestination, assertSessionDirectory, resolveStoredRelative } from "./path-guard.js";
import { JOURNAL_VERSION, ManifestStore } from "./manifest.js";
import { beginProjectionCacheDeletion, lifecycleFromHeader, lifecycleKey } from "./projection-cache.js";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/;
const PREVIEW_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const TRASH_ID_PATTERN = /^r-[a-zA-Z0-9-]{1,100}$/;
const DEFAULT_SESSION_ROOT_NAME = "sessions";
const RECYCLE_DATA_DIR_NAME = "session-recycle";
const CLEANUP_RETRY_BASE_MS = 30_000;
const CLEANUP_RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const CLEANUP_RETRY_TICK_MS = 60_000;
const CLEANUP_WARNING_LIMIT = 30;
const CLEANUP_WARNING_CHARS = 600;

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
    this.store = options.store ?? new ManifestStore(path.join(this.dshHome, RECYCLE_DATA_DIR_NAME));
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
    this.cleanupPending = false;
    this.lastPurgeCleanup = null;
    this.cleanupRetryTimer = null;
    this.cleanupRetryBaseMs = Number.isFinite(options.cleanupRetryBaseMs) && options.cleanupRetryBaseMs >= 1
      ? Math.floor(options.cleanupRetryBaseMs)
      : CLEANUP_RETRY_BASE_MS;
    this.cleanupRetryMaxMs = Number.isFinite(options.cleanupRetryMaxMs) && options.cleanupRetryMaxMs >= 1
      ? Math.max(this.cleanupRetryBaseMs, Math.floor(options.cleanupRetryMaxMs))
      : CLEANUP_RETRY_MAX_MS;
    this.cleanupRetryTickMs = Number.isFinite(options.cleanupRetryTickMs) && options.cleanupRetryTickMs >= 1
      ? Math.floor(options.cleanupRetryTickMs)
      : CLEANUP_RETRY_TICK_MS;
  }

  async _load() {
    if (!this.manifest) {
      const manifest = await this.store.load();
      this.manifest = manifest;
    }
    if (this.journal === undefined) this.journal = await this.store.loadJournal();
    if (this.journal) await this._recoverJournal();
  }

  async _loadForMutation() {
    await this._load();
    // A committed move/restore can still be waiting for workspace accounting.
    // Keep state readable, but never overwrite the only recovery journal.
    if (this.journal) {
      throw new RecycleError("workspace-registry-unavailable",
        "上次操作正在等待工作区服务恢复，请稍后重试", { status: 503 });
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
    const run = this.queue.then(operation);
    this.queue = run.catch(() => {});
    return run;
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
    const trashDir = path.join(this.store.trashDir, item.id);
    // Rollback removes the empty item directory before clearing the journal.
    // In that gap every member must already be back at its original path.
    const trashRootKind = await pathKind(trashDir);
    if (trashRootKind === "other") {
      throw new RecycleError("unsafe-session-path", "回收站条目目录无效，已停止回滚", { status: 409 });
    }
    for (const member of item.members) {
      const original = await assertRestoreDestination(root, member.relative);
      const trashed = trashRootKind === "missing"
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
    await fsp.rm(trashDir, { recursive: true, force: true }).catch(() => {});
    await this._clearJournal();
  }

  async _recoverRestoreJournal(journal) {
    const item = journal.item;
    const stillTrashed = this.manifest.items.some((candidate) => candidate.id === item.id);
    const trashDir = path.join(this.store.trashDir, item.id);
    if (!stillTrashed) {
      // The restore committed. Re-apply workspace accounting in case the
      // previous process stopped immediately after the manifest rename.
      const warnings = await this._reattachWorkspaces(item);
      if (warnings.includes("workspace-registry-unavailable")) return;
      await fsp.rm(trashDir, { recursive: true, force: true }).catch(() => {});
      await this._clearJournal();
      return;
    }
    const root = await this._rollbackRoot(journal);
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

  async _recoverPurgeJournal(journal) {
    if (journal.phase !== "ready") {
      // The persistent projection-cache guards are in-memory only. If this
      // journal was written before the guards were established, the process
      // cannot have reached the irreversible delete step.
      await this._clearJournal();
      return;
    }
    const item = journal.item;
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
        // Only a journal written after the guards were established means the
        // user has reached the permanent-delete step. Finish that transaction.
        await fsp.rm(path.join(this.store.trashDir, item.id), { recursive: true, force: true });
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

  _snapshot() {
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
    };
  }

  async state() {
    // purge 提交后会在后台持续做全量引用扫描。此时 manifest 已经落盘，
    // 直接读内存快照，不要把回收站面板/Toast 的读取也堵在扫描后面。
    if (this.cleanupPending && this.manifest) return this._snapshot();
    return this._enqueue(async () => {
      await this._load();
      return this._snapshot();
    });
  }

  async waitForPendingCleanup() {
    await this.queue;
    return this.lastPurgeCleanup;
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
  }

  _cleanupRetryDelay(attempts) {
    const exponent = Math.max(0, Math.min(30, attempts - 1));
    return Math.min(this.cleanupRetryBaseMs * (2 ** exponent), this.cleanupRetryMaxMs);
  }

  async _rememberCleanupFailure(item, candidates, warnings) {
    const backlog = await this.store.loadCleanupBacklog();
    const previous = backlog.entries.find((entry) => entry.item.id === item.id);
    const attempts = Math.min(999, (previous?.attempts ?? 0) + 1);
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
      await this._load();
      const backlog = await this.store.loadCleanupBacklog();
      let changed = false;
      for (const entry of [...backlog.entries]) {
        const dueAt = Date.parse(entry.nextRetryAt);
        if (Number.isFinite(dueAt) && dueAt > now) continue;

        let warnings = [];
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
          changed = true;
          continue;
        }

        const attempts = Math.min(999, entry.attempts + 1);
        const retryAt = new Date(now + this._cleanupRetryDelay(attempts)).toISOString();
        const nextEntry = {
          ...entry,
          attempts,
          nextRetryAt: retryAt,
          lastWarnings: cleanupWarningsForBacklog(warnings),
        };
        backlog.entries = backlog.entries.map((candidate) =>
          candidate.item.id === entry.item.id ? nextEntry : candidate);
        changed = true;
        console.warn(
          `[dsh-session-record-recycle] 清理重试仍失败，将于 ${retryAt} 再试`,
          warnings,
        );
      }
      if (changed) await this.store.saveCleanupBacklog(backlog);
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

      const itemDir = path.join(this.store.trashDir, itemId);
      await this.store.ensureDirs();
      await fsp.mkdir(itemDir, { recursive: true });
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
        await fsp.rm(itemDir, { recursive: true, force: true }).catch(() => {});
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
          const destination = resolveStoredRelative(itemDir, entry.relative);
          await fsp.mkdir(path.dirname(destination), { recursive: true });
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
            await fsp.rm(itemDir, { recursive: true, force: true }).catch(() => {});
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
      return { state: this._snapshot(), itemId, warnings };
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
      const root = await this._currentSessionRoot();
      const itemDir = path.join(this.store.trashDir, item.id);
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
        plans.push({ from: checked.dir, to: destination, relative: member.relative });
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
            observedManifest = await this.store.load();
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
        await fsp.rm(itemDir, { recursive: true, force: true });
      } catch (error) {
        warnings.push(`trash-cleanup-failed:${errorMessage(error)}`);
      }
      return { state: this._snapshot(), warnings, restored: item.sessionIds };
    });
  }

  async _lifecycleForMember(item, member) {
    if (lifecycleKey(member.lifecycle) !== undefined) return member.lifecycle;
    const itemDir = path.join(this.store.trashDir, item.id);
    try {
      const directory = resolveStoredRelative(itemDir, member.relative);
      const logs = await collectSessionLogFiles(directory);
      for (const logPath of logs) {
        let text;
        try {
          text = decodeSessionLog(await fsp.readFile(logPath), logPath);
        } catch {
          continue;
        }
        let record;
        try {
          const firstLine = text.split("\n").find((line) => line.trim().length > 0) ?? "";
          record = JSON.parse(firstLine);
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
    const directory = path.join(this.dshHome, "storages", "session_projcache", "sessions");
    for (const { sessionId, lifecycle } of members) {
      if (!SESSION_ID_PATTERN.test(sessionId)) continue;
      const file = path.join(directory, `${sessionId}.json`);
      try {
        const stat = await fsp.lstat(file);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          warnings.push(`projection-cache-not-regular:${sessionId}`);
          continue;
        }
        const record = JSON.parse(await fsp.readFile(file, "utf8"));
        if (record?.identity && lifecycleKey(record.identity) !== lifecycleKey(lifecycle)) continue;
        await fsp.unlink(file);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          warnings.push(`projection-cache-delete-failed:${sessionId}:${errorMessage(error)}`);
        }
      }
    }
    return warnings;
  }

  async _rescanForRetainedImages(excludeItemId) {
    const root = await this._currentSessionRoot();
    const paths = [root];
    for (const item of this.manifest.items) {
      if (item.id !== excludeItemId) paths.push(path.join(this.store.trashDir, item.id));
    }
    const retained = await scanSessionDirectories(paths);
    const storage = await scanStorageReferences(path.join(this.dshHome, "storages"));
    for (const hash of storage) retained.add(hash);
    return retained;
  }

  async _finishPurgeAfterCommit(item, candidates, projectionGuards) {
    const candidateList = [...candidates];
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

  async purge(id) {
    let resolveEarly;
    let rejectEarly;
    const response = new Promise((resolve, reject) => {
      resolveEarly = resolve;
      rejectEarly = reject;
    });

    const run = this.queue.then(async () => {
      let item;
      let candidateList;
      let projectionGuards;
      try {
        await this._loadForMutation();
        this._assertTrashId(id);
        ({ item } = this._findTrashItem(id));
        const itemDir = path.join(this.store.trashDir, item.id);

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
          version: JOURNAL_VERSION,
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
          await this.store.saveJournal(purgeJournal);
        } catch (error) {
          let saved = null;
          try {
            saved = await this.store.loadJournal();
          } catch {
            // Below we roll the guards back and leave the sessions in place.
          }
          if (!(saved?.kind === "purge" && saved?.phase === "ready" &&
                saved?.item?.id === item.id)) {
            for (const guard of projectionGuards.reverse()) guard.rollback();
            try {
              await this._clearJournal();
            } catch {
              // The journal was never observed as ready. Recovery will not
              // delete anything for a journal without the ready marker.
            }
            throw error;
          }
        }
        this.journal = purgeJournal;

        await fsp.rm(itemDir, { recursive: true, force: true });
        await this._step("purge-after-dir-remove", { itemId: item.id });
        const nextManifest = {
          ...this.manifest,
          items: this.manifest.items.filter((candidate) => candidate.id !== item.id),
        };
        await this.store.save(nextManifest);
        this.manifest = nextManifest;
        await this._step("purge-after-commit", { itemId: item.id });
      } catch (error) {
        rejectEarly(error);
        return;
      }

      // The manifest no longer exposes the session and the directory is gone.
      // Return to the UI now; the two expensive full-reference scans and the
      // exclusive image-object removal continue in this same queue task.
      this.cleanupPending = true;
      resolveEarly({
        state: this._snapshot(),
        removedImageCount: 0,
        skippedImageCount: candidateList.length,
        warnings: [],
        cleanupPending: true,
      });

      try {
        const finished = await this._finishPurgeAfterCommit(item, candidateList, projectionGuards);
        this.lastPurgeCleanup = {
          itemId: item.id,
          removedImageCount: finished.removed.length,
          skippedImageCount: candidateList.length - finished.removed.length,
          warnings: finished.warnings,
        };
        if (finished.warnings.length === 0) {
          await this._clearJournal();
        } else {
          await this._rememberCleanupFailure(item, candidateList, finished.warnings);
          await this._clearJournal();
          console.warn("[dsh-session-record-recycle] 后台清理警告", finished.warnings);
        }
      } catch (error) {
        this.lastPurgeCleanup = {
          itemId: item.id,
          removedImageCount: 0,
          skippedImageCount: candidateList.length,
          warnings: [`background-cleanup-failed:${errorMessage(error)}`],
        };
        console.warn("[dsh-session-record-recycle] 后台清理未完成，将在下次加载时重试", error);
        try {
          await this._rememberCleanupFailure(
            item,
            candidateList,
            [`background-cleanup-failed:${errorMessage(error)}`],
          );
          await this._clearJournal();
        } catch (persistError) {
          console.warn(
            "[dsh-session-record-recycle] 清理失败且无法写入自动重试队列，保留 journal",
            persistError,
          );
        }
      } finally {
        this.cleanupPending = false;
      }
    });
    this.queue = run.catch(() => {});
    return response;
  }
}

export function createSessionRecycleService(ctx, options = {}) {
  return new SessionRecycleService(ctx, options);
}
