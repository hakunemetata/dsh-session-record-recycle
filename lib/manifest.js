import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { RecycleError } from "./errors.js";
import { assertContainedPath } from "./path-guard.js";

const MANIFEST_VERSION = 1;
const JOURNAL_VERSION = 1;
const PURGE_JOURNAL_VERSION = 2;
const CLEANUP_BACKLOG_VERSION = 1;
const JOURNAL_KINDS = new Set(["move", "restore", "purge"]);
const HASH_PATTERN = /^[0-9a-f]{64}$/;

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

async function writeDurableJson(filePath, text, tempLabel) {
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
    await fsp.rename(tempPath, filePath);
    await syncDirectory(directory);
  } catch (error) {
    await handle?.close().catch(() => {});
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function emptyManifest() {
  return { version: MANIFEST_VERSION, items: [] };
}

function assertManifest(value, filePath) {
  if (!value || typeof value !== "object" || value.version !== MANIFEST_VERSION ||
      !Array.isArray(value.items)) {
    throw new RecycleError("invalid-manifest", "回收站清单格式无效，已停止操作", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  const itemIds = new Set();
  for (const item of value.items) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(item.id) ||
        !Array.isArray(item.members) || item.members.length === 0 ||
        !Array.isArray(item.sessionIds) || item.sessionIds.length === 0) {
      throw new RecycleError("invalid-manifest", "回收站清单中存在无效条目，已停止操作", {
        status: 500,
      });
    }
    if (itemIds.has(item.id) || typeof item.rootId !== "string" ||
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
    itemIds.add(item.id);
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
  const currentPurge = journal?.kind === "purge" && journal.version === PURGE_JOURNAL_VERSION;
  if (!journal || typeof journal !== "object" || (!currentPurge && journal.version !== JOURNAL_VERSION) ||
      !JOURNAL_KINDS.has(journal.kind)) {
    throw new RecycleError("invalid-journal", "回收站事务日志无效，已停止操作", {
      status: 500,
      details: { file: path.basename(filePath) },
    });
  }
  assertManifest({ version: MANIFEST_VERSION, items: [journal.item] }, filePath);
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
    assertManifest({ version: MANIFEST_VERSION, items: [entry.item] }, filePath);
    itemIds.add(entry.item.id);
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
    this.journalPath = path.join(this.dataDir, "journal.json");
    this.cleanupBacklogPath = path.join(this.dataDir, "cleanup-backlog.json");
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
}

export { CLEANUP_BACKLOG_VERSION, JOURNAL_VERSION, MANIFEST_VERSION, PURGE_JOURNAL_VERSION };
