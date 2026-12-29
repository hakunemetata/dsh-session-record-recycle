import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { RecycleError } from "./errors.js";
import { assertContainedPath } from "./path-guard.js";

const LEGACY_MANIFEST_VERSION = 1;
const MANIFEST_VERSION = 2;
const JOURNAL_VERSION = 1;
const PURGE_JOURNAL_VERSION = 2;
const PURGE_BATCH_JOURNAL_VERSION = 3;
const CLEANUP_BACKLOG_VERSION = 1;
const PURGE_QUEUE_VERSION = 1;
const SETTINGS_VERSION = 1;
const JOURNAL_KINDS = new Set(["move", "restore", "purge"]);
const PURGE_SOURCES = new Set(["manual", "expired", "legacy-backlog"]);
const RETENTION_DAY_VALUES = new Set([7, 14, 30]);
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,120}$/;

/**
 * fsync must happen after the atomic rename as well as before it: otherwise
 * a power loss can revert the directory entry even though file data is safe.
 * Some filesystems do not support fsync-on-directory; only those explicit
 * unsupported errors are ignored.
 */
async function syncDirectory(directory) {
  let handle;
  try {
    handle = await fsp.open(directory, "r");
    await handle.sync();
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EPERM", "EISDIR", "EBADF"].includes(error?.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function writeDurableJson(filePath, text, tempLabel, { exclusive = false } = {}) {
  const directory = path.dirname(filePath);
  await fsp.mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, `.${tempLabel}.${process.pid}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fsp.open(tempPath, "wx", 0o600);
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (exclusive) {
      // Publish the fully synced backup without replacing a previous one.
      await fsp.link(tempPath, filePath);
      await fsp.unlink(tempPath);
    } else {
      await fsp.rename(tempPath, filePath);
    }
    await syncDirectory(directory);
  } catch (error) {
    await handle?.close().catch(() => {});
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function emptyManifest() {
  return { version: MANIFEST_VERSION, revision: 0, items: [] };
}

function hasValidDeadline(item) {
  return typeof item.expiresAt === "string" && Number.isFinite(Date.parse(item.expiresAt)) &&
    Number.isInteger(item.retentionPolicyVersion) && item.retentionPolicyVersion >= 0;
}

// Already authorized manual operations do not depend on a retention deadline.
// Keep the existing field validation on persisted automatic-deletion records.
function malformedExpiredRecord(item) {
  return (Object.hasOwn(item, "expiresAt") || Object.hasOwn(item, "retentionPolicyVersion")) && !hasValidDeadline(item);
}

function assertManifestItem(item, filePath) {
  if (!item || typeof item !== "object" || typeof item.id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(item.id) ||
      !Array.isArray(item.members) || item.members.length === 0 ||
      !Array.isArray(item.sessionIds) || item.sessionIds.length === 0) {
    throw new RecycleError("invalid-manifest", "回收站清单中存在无效条目，已停止操作", {
      status: 500,
    });
  }
  if (typeof item.rootId !== "string" ||
      !item.sessionIds.includes(item.rootId) ||
      new Set(item.sessionIds).size !== item.sessionIds.length ||
      item.members.length !== item.sessionIds.length ||
      typeof item.deletedAt !== "string" || !Number.isFinite(Date.parse(item.deletedAt)) ||
      typeof item.rootLabel !== "string" ||
      !Number.isFinite(item.totalBytes) || item.totalBytes < 0) {
    throw new RecycleError("invalid-manifest", "回收站清单中存在无效条目，已停止操作", {
      status: 500,
    });
  }
  const memberIds = new Set();
  let rootCount = 0;
  for (const member of item.members) {
    const relative = member?.relative;
    if (!member || typeof member !== "object" ||
        typeof member.sessionId !== "string" || !item.sessionIds.includes(member.sessionId) ||
        memberIds.has(member.sessionId) ||
        !Number.isFinite(member.sizeBytes) || member.sizeBytes < 0 ||
        typeof member.isRoot !== "boolean" ||
        typeof relative !== "string" || relative.length === 0 || path.isAbsolute(relative) ||
        relative.split(/[\\/]/).includes("..") ||
        (member.origin !== null && member.origin !== undefined &&
          !["subagent", "side", "rewind"].includes(member.origin)) ||
        (member.lifecycle !== undefined && (typeof member.lifecycle !== "object" ||
          member.lifecycle === null))) {
      throw new RecycleError("invalid-manifest", "回收站清单中存在无效成员，已停止操作", {
        status: 500,
      });
    }
    memberIds.add(member.sessionId);
    if (member.isRoot) {
      rootCount += 1;
      if (member.sessionId !== item.rootId) {
        throw new RecycleError("invalid-manifest", "回收站清单的根会话标记无效，已停止操作", {
          status: 500,
        });
      }
    }
  }
  if (rootCount !== 1 || memberIds.size !== item.sessionIds.length) {
    throw new RecycleError("invalid-manifest", "回收站清单的成员映射无效，已停止操作", {
      status: 500,
    });
  }
  return item;
}

function assertManifest(value, filePath) {
  if (!value || typeof value !== "object" ||
      (value.version !== LEGACY_MANIFEST_VERSION && value.version !== MANIFEST_VERSION) ||
      !Array.isArray(value.items)) {
    throw new RecycleError("invalid-manifest", "回收站清单格式无效，已停止操作", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  if (value.version === MANIFEST_VERSION &&
      (!Number.isInteger(value.revision) || value.revision < 0)) {
    throw new RecycleError("invalid-manifest", "回收站清单修订号无效，已停止操作", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  const itemIds = new Set();
  for (const item of value.items) {
    assertManifestItem(item, filePath);
    if (itemIds.has(item.id)) {
      throw new RecycleError("invalid-manifest", "回收站清单中存在重复条目，已停止操作", {
        status: 500,
      });
    }
    itemIds.add(item.id);
  }
  if (value.sessionRoot !== undefined &&
      (typeof value.sessionRoot !== "string" || !path.isAbsolute(value.sessionRoot))) {
    throw new RecycleError("invalid-manifest", "回收站清单的会话根目录无效，已停止操作", {
      status: 500,
    });
  }
  return value;
}

/**
 * A journal is written before a multi-rename operation. Every member carries
 * its relative path, so a later process can tell which moves happened and
 * either finish a committed operation or put everything back.
 */
function assertJournal(journal, filePath) {
  if (!journal || typeof journal !== "object") {
    throw new RecycleError("invalid-journal", "回收站事务日志无效，已停止操作", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  if (journal.kind === "retention") {
    try {
      if (journal.version !== JOURNAL_VERSION || journal.phase !== "ready" ||
          typeof journal.commitId !== "string" || !COMMIT_ID_PATTERN.test(journal.commitId) ||
          !["settings", "recalibrate", "reset-settings"].includes(journal.operation) ||
          typeof journal.createdAt !== "string" || !Number.isFinite(Date.parse(journal.createdAt))) {
        throw new Error("invalid retention transaction");
      }
      const settings = assertSettings(journal.settings, filePath);
      if (settings.policyVersion < 1 ||
          (journal.operation === "reset-settings" && settings.retentionDays !== null) ||
          (journal.operation === "recalibrate" && settings.retentionDays === null)) {
        throw new Error("invalid retention operation");
      }
      if (journal.manifest !== null) {
        const manifest = assertManifest(journal.manifest, filePath);
        if (manifest.version !== MANIFEST_VERSION) throw new Error("invalid manifest version");
        for (const item of manifest.items) {
          const valid = settings.retentionDays === null
            ? item.expiresAt === undefined && item.retentionPolicyVersion === undefined
            : item.retentionPolicyVersion === settings.policyVersion &&
              typeof item.expiresAt === "string" && settings.appliedAt !== null &&
              Date.parse(item.expiresAt) === Date.parse(settings.appliedAt) + settings.retentionDays * 86_400_000;
          if (!valid) throw new Error("invalid retention deadline");
        }
      }
    } catch (cause) {
      throw new RecycleError("invalid-journal", "回收站保留期事务日志无效，已停止操作", {
        status: 500, cause,
      });
    }
    return journal;
  }
  if (journal.kind === "purge-batch") {
    if (journal.version !== PURGE_BATCH_JOURNAL_VERSION || journal.phase !== "ready" ||
        typeof journal.commitId !== "string" || !COMMIT_ID_PATTERN.test(journal.commitId) ||
        !PURGE_SOURCES.has(journal.source) ||
        typeof journal.createdAt !== "string" || !Number.isFinite(Date.parse(journal.createdAt)) ||
        !Array.isArray(journal.items) || journal.items.length === 0 ||
        (journal.policyVersion !== undefined &&
          (!Number.isInteger(journal.policyVersion) || journal.policyVersion < 0))) {
      throw new RecycleError("invalid-journal", "回收站批量删除日志无效，已停止操作", {
        status: 500,
        details: { file: path.basename(filePath) },
      });
    }
    assertManifest({ version: MANIFEST_VERSION, revision: 0, items: journal.items }, filePath);
    if (journal.source === "expired" && journal.items.some(malformedExpiredRecord)) {
      throw new RecycleError("invalid-journal", "自动清理日志的期限无效，已停止操作", { status: 500 });
    }
    return journal;
  }
  const currentPurge = journal.kind === "purge" && journal.version === PURGE_JOURNAL_VERSION;
  if ((!currentPurge && journal.version !== JOURNAL_VERSION) || !JOURNAL_KINDS.has(journal.kind)) {
    throw new RecycleError("invalid-journal", "回收站事务日志无效，已停止操作", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  assertManifestItem(journal.item, filePath);
  if (typeof journal.root !== "string" || !path.isAbsolute(journal.root)) {
    throw new RecycleError("invalid-journal", "回收站事务日志缺少有效会话根目录", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  if (journal.kind === "purge") {
    const { phase, candidates } = journal;
    // Released version 1 never recorded a phase. Also accept the markers
    // written by development builds that used version 1.
    if (phase !== "ready" && (currentPurge || (phase !== undefined && phase !== "preparing"))) {
      throw new RecycleError("invalid-journal", "无法识别彻底删除的事务阶段，已停止操作", { status: 500 });
    }
    if (!Array.isArray(candidates) ||
        candidates.some((hash) => typeof hash !== "string" || !HASH_PATTERN.test(hash))) {
      throw new RecycleError("invalid-journal", "回收站事务日志的图片候选列表无效", {
        status: 500,
        details: { file: path.basename(filePath) },
      });
    }
  }
  return journal;
}

function emptyCleanupBacklog() {
  return { version: CLEANUP_BACKLOG_VERSION, entries: [] };
}

/**
 * A failed post-commit cleanup is deliberately not tied to the transaction
 * journal: new move/restore/purge operations need to keep working while an
 * older cleanup waits for its next retry.
 */
function assertCleanupBacklog(value, filePath) {
  if (!value || typeof value !== "object" || value.version !== CLEANUP_BACKLOG_VERSION ||
      !Array.isArray(value.entries)) {
    throw new RecycleError("invalid-cleanup-backlog", "清理重试队列格式无效", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  const itemIds = new Set();
  for (const entry of value.entries) {
    if (!entry || typeof entry !== "object" || !entry.item ||
        typeof entry.item.id !== "string" || itemIds.has(entry.item.id) ||
        !Array.isArray(entry.candidates) ||
        entry.candidates.some((hash) => typeof hash !== "string" || !HASH_PATTERN.test(hash)) ||
        !Number.isInteger(entry.attempts) || entry.attempts < 0 ||
        typeof entry.createdAt !== "string" || !Number.isFinite(Date.parse(entry.createdAt)) ||
        typeof entry.nextRetryAt !== "string" || !Number.isFinite(Date.parse(entry.nextRetryAt)) ||
        (entry.lastWarnings !== undefined &&
          (!Array.isArray(entry.lastWarnings) ||
            entry.lastWarnings.some((warning) => typeof warning !== "string")))) {
      throw new RecycleError("invalid-cleanup-backlog", "清理重试队列包含无效条目", {
        status: 500,
      });
    }
    assertManifestItem(entry.item, filePath);
    itemIds.add(entry.item.id);
  }
  return value;
}

function emptyPurgeQueue() {
  return { version: PURGE_QUEUE_VERSION, entries: [] };
}

function assertPurgeQueue(value, filePath) {
  if (!value || typeof value !== "object" || value.version !== PURGE_QUEUE_VERSION ||
      !Array.isArray(value.entries)) {
    throw new RecycleError("invalid-purge-queue", "回收站清理队列格式无效，已停止操作", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  const itemIds = new Set();
  for (const entry of value.entries) {
    if (!entry || typeof entry !== "object" ||
        typeof entry.commitId !== "string" || !COMMIT_ID_PATTERN.test(entry.commitId) ||
        !PURGE_SOURCES.has(entry.source) ||
        (entry.stage !== "pending-dir" && entry.stage !== "pending-cleanup") ||
        (entry.stage === "pending-dir" && entry.candidates !== null) ||
        (entry.stage === "pending-cleanup" && !Array.isArray(entry.candidates)) ||
        (Array.isArray(entry.candidates) &&
          entry.candidates.some((hash) => typeof hash !== "string" || !HASH_PATTERN.test(hash))) ||
        !Number.isInteger(entry.attempts) || entry.attempts < 0 ||
        typeof entry.createdAt !== "string" || !Number.isFinite(Date.parse(entry.createdAt)) ||
        typeof entry.nextRetryAt !== "string" || !Number.isFinite(Date.parse(entry.nextRetryAt)) ||
        (entry.lastWarnings !== undefined &&
          (!Array.isArray(entry.lastWarnings) ||
            entry.lastWarnings.some((warning) => typeof warning !== "string"))) ||
        (entry.needsAttention !== undefined && typeof entry.needsAttention !== "boolean")) {
      throw new RecycleError("invalid-purge-queue", "回收站清理队列包含无效条目，已停止操作", {
        status: 500,
        details: { file: path.basename(filePath) },
      });
    }
    assertManifestItem(entry.item, filePath);
    if (entry.source === "expired" && malformedExpiredRecord(entry.item)) {
      throw new RecycleError("invalid-purge-queue", "自动清理队列的期限无效，已停止操作", { status: 500 });
    }
    if (itemIds.has(entry.item.id)) {
      throw new RecycleError("invalid-purge-queue", "回收站清理队列包含重复条目，已停止操作", {
        status: 500,
        details: { file: path.basename(filePath) },
      });
    }
    itemIds.add(entry.item.id);
  }
  return value;
}

function defaultSettings() {
  return {
    version: SETTINGS_VERSION,
    retentionDays: null,
    policyVersion: 0,
    appliedAt: null,
    clockHighWaterMs: 0,
  };
}

function assertSettings(value, filePath) {
  if (!value || typeof value !== "object" || value.version !== SETTINGS_VERSION ||
      (value.retentionDays !== null && !RETENTION_DAY_VALUES.has(value.retentionDays)) ||
      !Number.isInteger(value.policyVersion) || value.policyVersion < 0 ||
      (value.appliedAt !== null &&
        (typeof value.appliedAt !== "string" || !Number.isFinite(Date.parse(value.appliedAt)))) ||
      !Number.isFinite(value.clockHighWaterMs) || value.clockHighWaterMs < 0) {
    throw new RecycleError("invalid-settings", "回收站设置格式无效，已停止操作", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  if (value.clockPause !== undefined) {
    const pause = value.clockPause;
    if (!pause || !["invalid-time", "clock-jump", "clock-rollback"].includes(pause.reason) ||
        typeof pause.eventId !== "string" || !COMMIT_ID_PATTERN.test(pause.eventId) ||
        (pause.reason !== "invalid-time" && !Number.isFinite(pause.boundaryMs))) {
      throw new RecycleError("invalid-settings", "回收站设置中的时钟暂停记录无效", { status: 500 });
    }
  }
  if ([value.clockEpoch, value.watermarkRetryEventId].some((id) =>
    id !== undefined && (typeof id !== "string" || !COMMIT_ID_PATTERN.test(id)))) {
    throw new RecycleError("invalid-settings", "回收站设置中的时钟基准无效", { status: 500 });
  }
  return value;
}

/**
 * Owns the single manifest file and the trash directory. Mutating methods are
 * serialized by the session recycle service; this class only guarantees an
 * atomic rename for each snapshot it writes.
 */
export class ManifestStore {
  constructor(dataDir, options = {}) {
    this.dataDir = path.resolve(dataDir);
    this.boundaryRoot = typeof options.boundaryRoot === "string" && options.boundaryRoot.length > 0
      ? path.resolve(options.boundaryRoot)
      : null;
    this.manifestPath = path.join(this.dataDir, "manifest.json");
    this.manifestBackupPath = path.join(this.dataDir, "manifest.v1.bak");
    this.journalPath = path.join(this.dataDir, "journal.json");
    this.cleanupBacklogPath = path.join(this.dataDir, "cleanup-backlog.json");
    this.cleanupBacklogBackupPath = path.join(this.dataDir, "cleanup-backlog.v1.bak");
    this.purgeQueuePath = path.join(this.dataDir, "purge-queue.json");
    this.settingsPath = path.join(this.dataDir, "settings.json");
    this.trashDir = path.join(this.dataDir, "trash");
  }

  async _assertSafeDataDir({ allowMissing = false } = {}) {
    if (this.boundaryRoot) {
      const relative = path.relative(this.boundaryRoot, this.dataDir);
      const inside = relative.length > 0 && relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      if (inside) {
        const checked = await assertContainedPath(this.boundaryRoot, relative.split(path.sep), {
          allowMissing,
          leafKind: "directory",
          code: "unsafe-session-path",
          message: "回收站数据目录包含符号链接或非目录，已拒绝操作",
        });
        return checked.exists ? checked.path : null;
      }
    }

    let stat;
    try {
      stat = await fsp.lstat(this.dataDir);
    } catch (error) {
      if (allowMissing && error?.code === "ENOENT") return null;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new RecycleError("unsafe-session-path", "回收站数据目录包含符号链接或非目录，已拒绝操作", {
        status: 409,
      });
    }
    return fsp.realpath(this.dataDir);
  }

  async _assertSafeFile(filename, { allowMissing = true } = {}) {
    const safeDir = await this._assertSafeDataDir({ allowMissing });
    if (!safeDir) return { exists: false, dir: null, path: null };
    const checked = await assertContainedPath(safeDir, [filename], {
      allowMissing,
      leafKind: "file",
      code: "unsafe-session-path",
      message: "回收站数据文件包含符号链接或非普通文件，已拒绝操作",
    });
    return {
      exists: checked.exists,
      dir: safeDir,
      path: checked.exists ? checked.path : path.join(safeDir, filename),
    };
  }

  async _ensureSafeFileForWrite(filename) {
    let safeDir = await this._assertSafeDataDir({ allowMissing: true });
    if (!safeDir) {
      await fsp.mkdir(this.dataDir, { recursive: true });
      safeDir = await this._assertSafeDataDir({ allowMissing: false });
    }
    const checked = await assertContainedPath(safeDir, [filename], {
      allowMissing: true,
      leafKind: "file",
      code: "unsafe-session-path",
      message: "回收站数据文件包含符号链接或非普通文件，已拒绝操作",
    });
    return checked.exists ? checked.path : path.join(safeDir, filename);
  }

  async load({ requireExisting = false } = {}) {
    const safe = await this._assertSafeFile("manifest.json", { allowMissing: true });
    if (!safe.exists) {
      if (requireExisting) {
        throw new RecycleError("journal-recovery-ambiguous",
          "未完成的操作缺少回收站清单，已保留事务日志和数据", { status: 409 });
      }
      return emptyManifest();
    }
    let text;
    try {
      text = await fsp.readFile(safe.path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (requireExisting) {
          throw new RecycleError("journal-recovery-ambiguous",
            "未完成的操作缺少回收站清单，已保留事务日志和数据", { status: 409, cause: error });
        }
        return emptyManifest();
      }
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new RecycleError("invalid-manifest", "无法解析回收站清单，已停止操作", {
        status: 500,
        cause,
      });
    }
    return assertManifest(parsed, this.manifestPath);
  }

  async ensureDirs() {
    let safeDir = await this._assertSafeDataDir({ allowMissing: true });
    if (!safeDir) {
      await fsp.mkdir(this.dataDir, { recursive: true });
      safeDir = await this._assertSafeDataDir({ allowMissing: false });
    }
    const checkedTrash = await assertContainedPath(safeDir, ["trash"], {
      allowMissing: true,
      leafKind: "directory",
      code: "unsafe-session-path",
      message: "回收站目录包含符号链接或非目录，已拒绝操作",
    });
    if (!checkedTrash.exists) {
      await fsp.mkdir(path.join(safeDir, "trash"), { recursive: true });
    }
  }

  async save(manifest) {
    assertManifest(manifest, this.manifestPath);
    const targetPath = await this._ensureSafeFileForWrite("manifest.json");
    await writeDurableJson(targetPath, `${JSON.stringify(manifest, null, 2)}\n`, "manifest");
  }

  async backupManifestV1() {
    const safe = await this._assertSafeFile("manifest.json", { allowMissing: true });
    if (!safe.exists) return;
    const text = await fsp.readFile(safe.path, "utf8");
    const backup = await this._assertSafeFile("manifest.v1.bak", { allowMissing: true });
    if (backup.exists) return;
    const targetPath = await this._ensureSafeFileForWrite("manifest.v1.bak");
    await writeDurableJson(targetPath, text, "manifest-v1-backup");
  }

  async loadJournal() {
    const safe = await this._assertSafeFile("journal.json", { allowMissing: true });
    if (!safe.exists) return null;
    let text;
    try {
      text = await fsp.readFile(safe.path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new RecycleError("invalid-journal", "无法解析回收站事务日志，已停止操作", {
        status: 500,
        cause,
      });
    }
    return assertJournal(parsed, this.journalPath);
  }

  async saveJournal(journal) {
    assertJournal(journal, this.journalPath);
    const targetPath = await this._ensureSafeFileForWrite("journal.json");
    await writeDurableJson(targetPath, `${JSON.stringify(journal, null, 2)}\n`, "journal");
  }

  async clearJournal() {
    const safe = await this._assertSafeFile("journal.json", { allowMissing: true });
    if (!safe.dir) return;
    if (safe.exists) await fsp.rm(safe.path, { force: true });
    await syncDirectory(safe.dir);
  }

  async loadCleanupBacklog() {
    const safe = await this._assertSafeFile("cleanup-backlog.json", { allowMissing: true });
    if (!safe.exists) return emptyCleanupBacklog();
    let text;
    try {
      text = await fsp.readFile(safe.path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return emptyCleanupBacklog();
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new RecycleError("invalid-cleanup-backlog", "无法解析清理重试队列", {
        status: 500,
        cause,
      });
    }
    return assertCleanupBacklog(parsed, this.cleanupBacklogPath);
  }

  async saveCleanupBacklog(backlog) {
    assertCleanupBacklog(backlog, this.cleanupBacklogPath);
    const targetPath = await this._ensureSafeFileForWrite("cleanup-backlog.json");
    await writeDurableJson(
      targetPath,
      `${JSON.stringify(backlog, null, 2)}\n`,
      "cleanup-backlog",
    );
  }

  async retireCleanupBacklog() {
    const safe = await this._assertSafeFile("cleanup-backlog.json", { allowMissing: true });
    if (!safe.exists) return;
    const text = await fsp.readFile(safe.path, "utf8");
    const backup = await this._assertSafeFile("cleanup-backlog.v1.bak", { allowMissing: true });
    if (!backup.exists) {
      const targetPath = await this._ensureSafeFileForWrite("cleanup-backlog.v1.bak");
      await writeDurableJson(targetPath, text, "cleanup-backlog-v1-backup");
    }
    await fsp.rm(safe.path, { force: true });
    await syncDirectory(safe.dir);
  }

  async loadPurgeQueue() {
    const safe = await this._assertSafeFile("purge-queue.json", { allowMissing: true });
    if (!safe.exists) return emptyPurgeQueue();
    let text;
    try {
      text = await fsp.readFile(safe.path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return emptyPurgeQueue();
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new RecycleError("invalid-purge-queue", "无法解析回收站清理队列，已停止操作", {
        status: 500,
        cause,
      });
    }
    return assertPurgeQueue(parsed, this.purgeQueuePath);
  }

  async savePurgeQueue(queue) {
    assertPurgeQueue(queue, this.purgeQueuePath);
    const targetPath = await this._ensureSafeFileForWrite("purge-queue.json");
    await writeDurableJson(
      targetPath,
      `${JSON.stringify(queue, null, 2)}\n`,
      "purge-queue",
    );
  }

  async loadSettings() {
    const safe = await this._assertSafeFile("settings.json", { allowMissing: true });
    if (!safe.exists) return defaultSettings();
    let text;
    try {
      text = await fsp.readFile(safe.path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return defaultSettings();
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new RecycleError("invalid-settings", "无法解析回收站设置，已停止操作", {
        status: 500,
        cause,
      });
    }
    return assertSettings(parsed, this.settingsPath);
  }

  async backupCorruptSettings() {
    const source = await this._assertSafeFile("settings.json", { allowMissing: false });
    const backup = await this._assertSafeFile("settings.corrupt.bak");
    if (backup.exists) return;
    const bytes = await fsp.readFile(source.path);
    try {
      await writeDurableJson(backup.path, bytes, "settings-backup", { exclusive: true });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      await this._assertSafeFile("settings.corrupt.bak", { allowMissing: false });
    }
  }

  async saveSettings(settings) {
    assertSettings(settings, this.settingsPath);
    const targetPath = await this._ensureSafeFileForWrite("settings.json");
    await writeDurableJson(
      targetPath,
      `${JSON.stringify(settings, null, 2)}\n`,
      "settings",
    );
  }
}

export {
  CLEANUP_BACKLOG_VERSION,
  JOURNAL_VERSION,
  LEGACY_MANIFEST_VERSION,
  MANIFEST_VERSION,
  PURGE_BATCH_JOURNAL_VERSION,
  PURGE_JOURNAL_VERSION,
  PURGE_QUEUE_VERSION,
  SETTINGS_VERSION,
  defaultSettings,
  hasValidDeadline,
};
