import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { RecycleError } from "./errors.js";
import { assertImageObjectPath } from "./path-guard.js";

const SESSION_LOG_NAME = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/;
const HASH_TOKEN = /(?<![0-9a-f])(?:sha256:)?([0-9a-f]{64})(?![0-9a-f])/g;

export function isSessionLogFilename(name) {
  return SESSION_LOG_NAME.test(name);
}

export function collectAttachmentHashesFromValue(value, output) {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectAttachmentHashesFromValue(item, output);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "attachmentId" && typeof child === "string") {
      const match = /^(?:sha256:)?([0-9a-f]{64})$/.exec(child);
      if (match) output.add(match[1]);
      continue;
    }
    if (child !== null && typeof child === "object") {
      collectAttachmentHashesFromValue(child, output);
    }
  }
}

export function collectAttachmentHashesFromText(text, label = "session log") {
  const output = new Set();
  let lineNumber = 0;
  for (const line of text.split(/\r?\n/)) {
    lineNumber += 1;
    if (line.trim() === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (cause) {
      throw new RecycleError(
        "session-log-unreadable",
        `无法解析 ${label} 的第 ${lineNumber} 行，已停止附件引用判断`,
        { status: 409, cause },
      );
    }
    collectAttachmentHashesFromValue(parsed, output);
  }
  return output;
}

export function decodeSessionLog(buffer, label = "session log") {
  try {
    if (label.endsWith(".zstd")) {
      return zlib.zstdDecompressSync(buffer).toString("utf8");
    }
    return buffer.toString("utf8");
  } catch (cause) {
    throw new RecycleError("session-log-unreadable", `无法解压 ${label}`, {
      status: 409,
      cause,
    });
  }
}

/**
 * Enumerate every standard JSONL generation below a directory. Symlinks make
 * the set ambiguous and fail closed instead of being followed.
 */
export async function collectSessionLogFiles(rootDir) {
  const found = [];
  const visit = async (dir) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new RecycleError("unsafe-session-tree", "会话目录中包含链接，无法确认完整引用范围", {
          status: 409,
        });
      }
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile() && isSessionLogFilename(entry.name)) {
        found.push(full);
      }
    }
  };
  await visit(rootDir);
  found.sort();
  return found;
}

export async function scanSessionDirectories(directories) {
  const hashes = new Set();
  for (const directory of directories) {
    const logs = await collectSessionLogFiles(directory);
    for (const log of logs) {
      const buffer = await fsp.readFile(log);
      const text = decodeSessionLog(buffer, log);
      for (const hash of collectAttachmentHashesFromText(text, log)) hashes.add(hash);
    }
  }
  return hashes;
}

/**
 * Projection/storage files are derived data, but they can contain a cached
 * copy of a still-referenced image. Treat any hash-like token in these JSON
 * files as a retention signal. This deliberately over-retains.
 */
export async function scanStorageReferences(storageRoot) {
  const hashes = new Set();
  let rootStat;
  try {
    rootStat = await fsp.lstat(storageRoot);
  } catch (error) {
    if (error?.code === "ENOENT") return hashes;
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new RecycleError("unsafe-storage", "DSH storage 目录不是普通目录，已停止附件引用判断", {
      status: 409,
    });
  }
  const visit = async (dir) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new RecycleError("unsafe-storage",
          "DSH storage 中存在符号链接，无法安全确认附件引用", { status: 409 });
      }
      if (entry.isDirectory()) {
        await visit(full);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        const text = await fsp.readFile(full, "utf8");
        for (const match of text.matchAll(HASH_TOKEN)) hashes.add(match[1]);
      }
    }
  };
  await visit(storageRoot);
  return hashes;
}

/**
 * Remove only candidate image objects whose bytes still hash to their
 * content address. Shared-file names and request-image variants are never
 * passed to this function.
 */
export async function removeExclusiveImageObjects(attachmentsRoot, hashes) {
  const removed = [];
  const warnings = [];
  let objectsRoot;
  try {
    objectsRoot = await fsp.realpath(path.resolve(attachmentsRoot, "objects"));
  } catch (error) {
    if (error?.code === "ENOENT") return { removed, warnings };
    throw error;
  }

  for (const hash of [...hashes].sort()) {
    const { candidate } = assertImageObjectPath(attachmentsRoot, hash);
    let stat;
    try {
      stat = await fsp.lstat(candidate);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      warnings.push({ hash, error: error?.message ?? String(error) });
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      warnings.push({ hash, error: "not a regular file" });
      continue;
    }
    try {
      const real = await fsp.realpath(candidate);
      const relative = path.relative(objectsRoot, real);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        warnings.push({ hash, error: "outside attachments objects root" });
        continue;
      }
      const data = await fsp.readFile(real);
      const digest = createHash("sha256").update(data).digest("hex");
      if (digest !== hash) {
        warnings.push({ hash, error: "content digest mismatch" });
        continue;
      }
      await fsp.unlink(real);
      removed.push(hash);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      warnings.push({ hash, error: error?.message ?? String(error) });
    }
  }
  return { removed, warnings };
}
