import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { RecycleError } from "./errors.js";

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
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.manifestPath = path.join(this.dataDir, "manifest.json");
    this.journalPath = path.join(this.dataDir, "journal.json");
    this.cleanupBacklogPath = path.join(this.dataDir, "cleanup-backlog.json");
    this.trashDir = path.join(this.dataDir, "trash");
  }

  async load({ requireExisting = false } = {}) {
    let text;
    try {
      text = await fsp.readFile(this.manifestPath, "utf8");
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
    await fsp.mkdir(this.trashDir, { recursive: true });
  }

  async save(manifest) {
    assertManifest(manifest, this.manifestPath);
    await writeDurableJson(this.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "manifest");
  }

  async loadJournal() {
    let text;
    try {
      text = await fsp.readFile(this.journalPath, "utf8");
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
    await writeDurableJson(this.journalPath, `${JSON.stringify(journal, null, 2)}\n`, "journal");
  }

  async clearJournal() {
    await fsp.rm(this.journalPath, { force: true });
    await syncDirectory(this.dataDir);
  }

  async loadCleanupBacklog() {
    let text;
    try {
      text = await fsp.readFile(this.cleanupBacklogPath, "utf8");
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
    await writeDurableJson(
      this.cleanupBacklogPath,
      `${JSON.stringify(backlog, null, 2)}\n`,
      "cleanup-backlog",
    );
  }
}

export { CLEANUP_BACKLOG_VERSION, JOURNAL_VERSION, MANIFEST_VERSION, PURGE_JOURNAL_VERSION };
