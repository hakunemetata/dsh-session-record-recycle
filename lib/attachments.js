import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { RecycleError } from "./errors.js";
import { assertContainedPath, assertImageObjectPath } from "./path-guard.js";

const zstdDecompressAsync = promisify(zlib.zstdDecompress);
let multiFrameZstdStreamPromise = null;

function canStreamMultiFrameZstd() {
  if (multiFrameZstdStreamPromise) return multiFrameZstdStreamPromise;
  multiFrameZstdStreamPromise = (async () => {
    try {
      const probe = Buffer.concat([
        zlib.zstdCompressSync(Buffer.from("a")),
        zlib.zstdCompressSync(Buffer.from("b")),
      ]);
      const dec = zlib.createZstdDecompress();
      const chunks = [];
      const done = new Promise((resolve, reject) => {
        dec.on("data", (chunk) => chunks.push(chunk));
        dec.on("end", resolve);
        dec.on("error", reject);
      });
      dec.end(probe);
      await done;
      return Buffer.concat(chunks).toString("utf8") === "ab";
    } catch {
      return false;
    }
  })();
  return multiFrameZstdStreamPromise;
}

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
      const frames = splitZstdFrames(buffer);
      if (frames.length === 0) return "";
      return Buffer.concat(frames.map((frame) => zlib.zstdDecompressSync(frame))).toString("utf8");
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
  const rootStat = await fsp.lstat(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new RecycleError("unsafe-session-tree", "会话目录不是普通目录或包含符号链接，无法确认完整引用范围", {
      status: 409,
    });
  }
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

function splitZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (offset + 4 > buffer.length) throw new Error("truncated zstd frame magic");
    const magic = buffer.readUInt32LE(offset);
    offset += 4;
    if (magic >= 0x184D2A50 && magic <= 0x184D2A5F) {
      if (offset + 4 > buffer.length) throw new Error("truncated skippable frame size");
      const size = buffer.readUInt32LE(offset);
      offset += 4 + size;
      if (offset > buffer.length) throw new Error("truncated skippable frame");
      continue;
    }
    if (magic !== 0xFD2FB528) throw new Error("invalid zstd frame magic");
    if (offset >= buffer.length) throw new Error("truncated zstd header");
    const fhd = buffer[offset];
    offset += 1;
    const singleSegment = (fhd >> 5) & 1;
    const checksumFlag = (fhd >> 2) & 1;
    const dictIdFlag = fhd & 3;
    const fcsFlag = (fhd >> 6) & 3;
    const windowBytes = singleSegment ? 0 : 1;
    const dictBytes = [0, 1, 2, 4][dictIdFlag];
    const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
    offset += windowBytes + dictBytes + fcsBytes;
    if (offset > buffer.length) throw new Error("truncated zstd header fields");
    for (;;) {
      if (offset + 3 > buffer.length) throw new Error("truncated zstd block header");
      const bh = buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16);
      offset += 3;
      const lastBlock = bh & 1;
      const blockType = (bh >> 1) & 3;
      const blockSize = bh >>> 3;
      if (blockType === 3) throw new Error("reserved zstd block type");
      offset += blockType === 1 ? 1 : blockSize;
      if (offset > buffer.length) throw new Error("truncated zstd block data");
      if (lastBlock === 1) break;
    }
    if (checksumFlag) {
      offset += 4;
      if (offset > buffer.length) throw new Error("truncated zstd checksum");
    }
    frames.push(buffer.subarray(start, offset));
  }
  return frames;
}

async function streamSessionLogLines(filePath, onRecord) {
  const isZstd = filePath.endsWith(".zstd");
  if (isZstd && !(await canStreamMultiFrameZstd())) {
    // Node 22.x ZstdDecompress stops after the first frame in a concatenated
    // multi-frame .jsonl.zstd file. Split RFC 8878 frame boundaries and
    // decompress each frame asynchronously so no frames are silently skipped.
    const raw = await fsp.readFile(filePath);
    let frames;
    try {
      frames = splitZstdFrames(raw);
    } catch (cause) {
      throw new RecycleError("session-log-unreadable", `无法解压 ${filePath}`, {
        status: 409,
        cause,
      });
    }
    const decoder = new StringDecoder("utf8");
    let remainder = "";
    let lineNumber = 0;
    let stoppedEarly = false;
    const processLine = (rawLine) => {
      lineNumber += 1;
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim() === "") return true;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (cause) {
        throw new RecycleError(
          "session-log-unreadable",
          `无法解析 ${filePath} 的第 ${lineNumber} 行，已停止附件引用判断`,
          { status: 409, cause },
        );
      }
      return onRecord(parsed, lineNumber) !== false;
    };
    for (const frame of frames) {
      let decompressed;
      try {
        decompressed = await zstdDecompressAsync(frame);
      } catch (cause) {
        throw new RecycleError("session-log-unreadable", `无法解压 ${filePath}`, {
          status: 409,
          cause,
        });
      }
      const text = remainder + decoder.write(decompressed);
      let start = 0;
      let newlineIndex = text.indexOf("\n", start);
      while (newlineIndex !== -1) {
        if (!processLine(text.slice(start, newlineIndex))) {
          stoppedEarly = true;
          break;
        }
        start = newlineIndex + 1;
        newlineIndex = text.indexOf("\n", start);
      }
      remainder = text.slice(start);
      if (stoppedEarly) break;
    }
    if (!stoppedEarly) {
      const finalText = remainder + decoder.end();
      if (finalText.length > 0) processLine(finalText);
    }
    return;
  }

  const fileStream = fs.createReadStream(filePath);
  const decoderStream = isZstd ? zlib.createZstdDecompress() : null;
  const source = decoderStream ? fileStream.pipe(decoderStream) : fileStream;

  // Propagate file read errors cleanly when piped through zstd.
  let readError = null;
  if (decoderStream) {
    fileStream.on("error", (error) => {
      readError = error;
      decoderStream.destroy(error);
    });
  }

  const decoder = new StringDecoder("utf8");
  let remainder = "";
  let lineNumber = 0;
  let stoppedEarly = false;

  const processLine = (rawLine) => {
    lineNumber += 1;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim() === "") return true;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (cause) {
      throw new RecycleError(
        "session-log-unreadable",
        `无法解析 ${filePath} 的第 ${lineNumber} 行，已停止附件引用判断`,
        { status: 409, cause },
      );
    }
    return onRecord(parsed, lineNumber) !== false;
  };

  try {
    for await (const chunk of source) {
      const text = remainder + decoder.write(chunk);
      let start = 0;
      let newlineIndex = text.indexOf("\n", start);
      while (newlineIndex !== -1) {
        if (!processLine(text.slice(start, newlineIndex))) {
          stoppedEarly = true;
          break;
        }
        start = newlineIndex + 1;
        newlineIndex = text.indexOf("\n", start);
      }
      remainder = text.slice(start);
      if (stoppedEarly) break;
    }
    if (!stoppedEarly) {
      const finalText = remainder + decoder.end();
      if (finalText.length > 0) processLine(finalText);
    }
  } catch (cause) {
    if (cause instanceof RecycleError) throw cause;
    if (readError) throw readError;
    if (isZstd) {
      throw new RecycleError("session-log-unreadable", `无法解压 ${filePath}`, {
        status: 409,
        cause,
      });
    }
    throw cause;
  } finally {
    if (decoderStream && !decoderStream.destroyed) decoderStream.destroy();
    if (!fileStream.destroyed) fileStream.destroy();
  }
}

export async function scanSessionLogFile(filePath, output = new Set()) {
  await streamSessionLogLines(filePath, (parsed) => {
    collectAttachmentHashesFromValue(parsed, output);
  });
  return output;
}

export async function readFirstSessionLogRecord(filePath) {
  let first = undefined;
  await streamSessionLogLines(filePath, (parsed) => {
    first = parsed;
    return false;
  });
  return first;
}

export async function scanSessionDirectories(directories) {
  const hashes = new Set();
  for (const directory of directories) {
    const logs = await collectSessionLogFiles(directory);
    for (const log of logs) {
      await scanSessionLogFile(log, hashes);
    }
  }
  return hashes;
}

async function fileSignature(filePath) {
  const stat = await fsp.lstat(filePath, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new RecycleError("unsafe-session-tree", "会话文件不是普通文件或包含符号链接，无法确认完整引用范围", {
      status: 409,
    });
  }
  return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * Same result as scanSessionDirectories(), but reuses per-file hash lists while
 * the file's inode/size/mtime/ctime signature is unchanged. The cache is an
 * in-memory object owned by the caller and must not outlive its trust window.
 */
export async function scanSessionDirectoriesIncremental(directories, cache) {
  const hashes = new Set();
  const seen = new Set();
  for (const directory of directories) {
    const logs = await collectSessionLogFiles(directory);
    for (const log of logs) {
      seen.add(log);
      const sig = await fileSignature(log);
      const cached = cache.get(log);
      let entry = cached;
      if (!entry || entry.sig !== sig) {
        const fileHashes = new Set();
        await scanSessionLogFile(log, fileHashes);
        entry = { sig, hashes: [...fileHashes] };
        cache.set(log, entry);
      }
      for (const hash of entry.hashes) hashes.add(hash);
    }
  }
  for (const key of [...cache.keys()]) {
    if (!seen.has(key)) cache.delete(key);
  }
  return hashes;
}

async function scanJsonFileTokens(filePath, hashes) {
  const stream = fs.createReadStream(filePath);
  const decoder = new StringDecoder("utf8");
  let tail = "";
  try {
    for await (const chunk of stream) {
      const window = tail + decoder.write(chunk);
      for (const match of window.matchAll(HASH_TOKEN)) hashes.add(match[1]);
      // Keep enough trailing characters so a `sha256:<64-hex>` token split
      // across chunk boundaries is still matched in the next window.
      tail = window.length > 72 ? window.slice(-72) : window;
    }
    const end = decoder.end();
    if (end.length > 0) {
      const window = tail + end;
      for (const match of window.matchAll(HASH_TOKEN)) hashes.add(match[1]);
    }
  } finally {
    if (!stream.destroyed) stream.destroy();
  }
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
        await scanJsonFileTokens(full, hashes);
      }
    }
  };
  await visit(storageRoot);
  return hashes;
}

/**
 * Same result as scanStorageReferences(), but reuses parsed hash tokens for
 * unchanged storage JSON files. Directory and file symlink checks stay
 * fail-closed on every enumeration, not only on a cache miss.
 */
export async function scanStorageReferencesIncremental(storageRoot, cache) {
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
  const seen = new Set();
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
        seen.add(full);
        const stat = await fsp.lstat(full, { bigint: true });
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new RecycleError("unsafe-storage",
            "DSH storage 中存在符号链接，无法安全确认附件引用", { status: 409 });
        }
        const sig = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
        let cached = cache.get(full);
        if (!cached || cached.sig !== sig) {
          const fileHashes = new Set();
          await scanJsonFileTokens(full, fileHashes);
          cached = { sig, hashes: [...fileHashes] };
          cache.set(full, cached);
        }
        for (const hash of cached.hashes) hashes.add(hash);
      }
    }
  };
  await visit(storageRoot);
  for (const key of [...cache.keys()]) {
    if (!seen.has(key)) cache.delete(key);
  }
  return hashes;
}

async function resolveSafeObjectsRoot(attachmentsRoot, boundaryRoot) {
  const resolvedAttachments = path.resolve(attachmentsRoot);
  if (typeof boundaryRoot === "string" && boundaryRoot.length > 0) {
    const resolvedBoundary = path.resolve(boundaryRoot);
    const relative = path.relative(resolvedBoundary, resolvedAttachments);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new RecycleError("unsafe-attachment-path", "附件目录位于 DSH_HOME 之外，已拒绝删除", {
        status: 409,
      });
    }
    const checked = await assertContainedPath(
      resolvedBoundary,
      [...relative.split(path.sep), "objects"],
      {
        allowMissing: true,
        leafKind: "directory",
        code: "unsafe-attachment-path",
        message: "附件目录路径包含符号链接或非目录，已拒绝删除",
      },
    );
    return checked.exists ? checked.path : null;
  }

  let rootStat;
  try {
    rootStat = await fsp.lstat(resolvedAttachments);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new RecycleError("unsafe-attachment-path", "附件根目录包含符号链接或非目录，已拒绝删除", {
      status: 409,
    });
  }
  const checked = await assertContainedPath(resolvedAttachments, ["objects"], {
    allowMissing: true,
    leafKind: "directory",
    code: "unsafe-attachment-path",
    message: "附件对象目录包含符号链接或非目录，已拒绝删除",
  });
  return checked.exists ? checked.path : null;
}

/**
 * Remove only candidate image objects whose bytes still hash to their
 * content address. Shared-file names and request-image variants are never
 * passed to this function.
 */
export async function removeExclusiveImageObjects(attachmentsRoot, hashes, options = {}) {
  const removed = [];
  const warnings = [];
  const objectsRoot = await resolveSafeObjectsRoot(attachmentsRoot, options.boundaryRoot);
  if (!objectsRoot) return { removed, warnings };

  for (const hash of [...hashes].sort()) {
    assertImageObjectPath(attachmentsRoot, hash);
    const shard = hash.slice(0, 2);
    const shardDir = path.join(objectsRoot, shard);
    let shardStat;
    try {
      shardStat = await fsp.lstat(shardDir);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      warnings.push({ hash, error: error?.message ?? String(error) });
      continue;
    }
    if (shardStat.isSymbolicLink() || !shardStat.isDirectory()) {
      warnings.push({ hash, error: "shard parent is not a regular directory" });
      continue;
    }

    const candidate = path.join(shardDir, hash);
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
      const parts = relative.split(path.sep);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || parts.length !== 2) {
        warnings.push({ hash, error: "outside attachments objects root" });
        continue;
      }
      const digest = await new Promise((resolve, reject) => {
        const hash = createHash("sha256");
        const stream = fs.createReadStream(real);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(hash.digest("hex")));
      });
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
