import fsp from "node:fs/promises";
import path from "node:path";
import { RecycleError } from "./errors.js";

function strictlyInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Validate every path segment strictly below `baseInput` (resolved via realpath
 * so OS path aliases such as macOS /var -> /private/var or a symlinked DSH_HOME
 * are accepted as the boundary). Rejects any intermediate or leaf symlink,
 * unexpected file type, or traversal outside `baseReal`.
 */
export async function assertContainedPath(baseInput, segments, options = {}) {
  const {
    allowMissing = false,
    leafKind = "any",
    code = "unsafe-path",
    message = "目标路径包含符号链接或越界，已拒绝操作",
    missingBaseMessage = "无法访问基础目录",
  } = options;

  if (typeof baseInput !== "string" || baseInput.length === 0 ||
      !Array.isArray(segments) || segments.length === 0 ||
      segments.some((segment) => typeof segment !== "string" || segment.length === 0 ||
        segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\"))) {
    throw new RecycleError(code, message, { status: 409 });
  }

  let baseReal;
  try {
    baseReal = await fsp.realpath(path.resolve(baseInput));
  } catch (cause) {
    if (allowMissing && cause?.code === "ENOENT") {
      return { exists: false, root: null, path: null };
    }
    throw new RecycleError(code, missingBaseMessage, { status: 409, cause });
  }

  const baseStat = await fsp.lstat(baseReal).catch((cause) => {
    throw new RecycleError(code, missingBaseMessage, { status: 409, cause });
  });
  if (!baseStat.isDirectory()) {
    throw new RecycleError(code, message, { status: 409 });
  }

  let current = baseReal;
  for (let index = 0; index < segments.length; index += 1) {
    const isLeaf = index === segments.length - 1;
    current = path.join(current, segments[index]);
    let stat;
    try {
      stat = await fsp.lstat(current);
    } catch (cause) {
      if (allowMissing && cause?.code === "ENOENT") {
        return { exists: false, root: baseReal, path: null };
      }
      throw new RecycleError(code, message, { status: 409, cause });
    }
    if (stat.isSymbolicLink()) {
      throw new RecycleError(code, message, { status: 409 });
    }
    if (!isLeaf) {
      if (!stat.isDirectory()) {
        throw new RecycleError(code, message, { status: 409 });
      }
      continue;
    }
    if (leafKind === "directory" && !stat.isDirectory()) {
      throw new RecycleError(code, message, { status: 409 });
    }
    if (leafKind === "file" && !stat.isFile()) {
      throw new RecycleError(code, message, { status: 409 });
    }
  }

  let realTarget;
  try {
    realTarget = await fsp.realpath(current);
  } catch (cause) {
    if (allowMissing && cause?.code === "ENOENT") {
      return { exists: false, root: baseReal, path: null };
    }
    throw new RecycleError(code, message, { status: 409, cause });
  }
  const relative = path.relative(baseReal, realTarget);
  const resolvedParts = relative.split(path.sep);
  if (!strictlyInside(baseReal, realTarget) || resolvedParts.length !== segments.length) {
    throw new RecycleError(code, message, { status: 409 });
  }
  return { exists: true, root: baseReal, path: realTarget };
}

/**
 * Validate that a session directory is a real, non-symlink directory at
 * exactly `<session root>/<project dir>/<encoded session id>`.
 */
export async function assertSessionDirectory(rootInput, dirInput) {
  if (typeof rootInput !== "string" || rootInput.length === 0 ||
      typeof dirInput !== "string" || dirInput.length === 0) {
    throw new RecycleError("unsafe-session-path", "会话目录路径无效", { status: 409 });
  }
  const root = path.resolve(rootInput);
  const dir = path.resolve(dirInput);

  let rootReal;
  let dirReal;
  try {
    rootReal = await fsp.realpath(root);
  } catch (cause) {
    throw new RecycleError("session-root-unavailable", "无法访问 DSH 会话目录", {
      status: 500,
      cause,
    });
  }
  try {
    dirReal = await fsp.realpath(dir);
  } catch (cause) {
    throw new RecycleError("session-directory-unavailable", "会话目录不存在或不可访问", {
      status: 409,
      cause,
    });
  }
  if (!strictlyInside(rootReal, dirReal)) {
    throw new RecycleError("unsafe-session-path", "会话目录位于 DSH 会话根目录之外，已拒绝操作", {
      status: 409,
    });
  }

  const relative = path.relative(rootReal, dirReal);
  const parts = relative.split(path.sep);
  if (parts.length !== 2 || parts.some((part) => !part || part === "." || part === "..")) {
    throw new RecycleError("unsafe-session-path", "会话目录层级不符合 DSH 的存储布局，已拒绝操作", {
      status: 409,
    });
  }

  const parentDir = path.dirname(dir);
  const parentStat = await fsp.lstat(parentDir).catch((cause) => {
    throw new RecycleError("session-directory-unavailable", "无法读取会话父目录信息", {
      status: 409,
      cause,
    });
  });
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new RecycleError("unsafe-session-path", "会话父目录包含链接或非目录，已拒绝操作", {
      status: 409,
    });
  }
  const original = await fsp.lstat(dir).catch((cause) => {
    throw new RecycleError("session-directory-unavailable", "无法读取会话目录信息", {
      status: 409,
      cause,
    });
  });
  if (original.isSymbolicLink() || !original.isDirectory()) {
    throw new RecycleError("unsafe-session-path", "会话目录不是普通目录，已拒绝操作", {
      status: 409,
    });
  }
  const realStat = await fsp.lstat(dirReal);
  if (realStat.isSymbolicLink() || !realStat.isDirectory()) {
    throw new RecycleError("unsafe-session-path", "会话目录经过链接解析后不是普通目录，已拒绝操作", {
      status: 409,
    });
  }
  return {
    root: rootReal,
    dir: dirReal,
    relative: parts.join("/"),
  };
}

/**
 * Resolve one of our own stored relative paths without trusting its value.
 * The path is relative to the session root and uses POSIX separators.
 */
export function resolveStoredRelative(root, relative) {
  if (typeof relative !== "string" || relative.length === 0 || relative.includes("\\")) {
    throw new RecycleError("invalid-manifest", "回收站清单中的会话路径无效", { status: 500 });
  }
  const parts = relative.split("/");
  if (parts.length !== 2 || parts.some((part) => !part || part === "." || part === "..")) {
    throw new RecycleError("invalid-manifest", "回收站清单中的会话路径越过了允许的层级", {
      status: 500,
    });
  }
  const absoluteRoot = path.resolve(root);
  const target = path.resolve(absoluteRoot, ...parts);
  if (!strictlyInside(absoluteRoot, target)) {
    throw new RecycleError("invalid-manifest", "回收站清单中的会话路径无效", { status: 500 });
  }
  return target;
}

/**
 * Validate the destination of a restore. `resolveStoredRelative` only checks
 * the literal relative path; a symlink at the existing project directory can
 * still redirect the rename outside the session root.
 */
export async function assertRestoreDestination(rootInput, relative) {
  const root = path.resolve(rootInput);
  const target = resolveStoredRelative(root, relative);
  let rootReal;
  try {
    rootReal = await fsp.realpath(root);
  } catch (cause) {
    throw new RecycleError("session-root-unavailable", "无法访问 DSH 会话目录", {
      status: 500,
      cause,
    });
  }
  const parent = path.dirname(target);
  let parentStat;
  try {
    parentStat = await fsp.lstat(parent);
  } catch (cause) {
    if (cause?.code !== "ENOENT") {
      throw new RecycleError("restore-target-unavailable", "无法读取恢复目标目录", {
        status: 500,
        cause,
      });
    }
  }
  if (parentStat) {
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new RecycleError("unsafe-session-path",
        "恢复目标路径包含链接或非目录，已拒绝恢复", { status: 409 });
    }
    const parentReal = await fsp.realpath(parent);
    if (path.dirname(parentReal) !== rootReal) {
      throw new RecycleError("unsafe-session-path",
        "恢复目标路径位于 DSH 会话根目录之外，已拒绝恢复", { status: 409 });
    }
  }
  return target;
}

export function assertImageObjectPath(attachmentsRoot, hash) {
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new RecycleError("invalid-attachment-hash", "图片对象哈希无效", { status: 400 });
  }
  const objects = path.resolve(attachmentsRoot, "objects");
  const candidate = path.join(objects, hash.slice(0, 2), hash);
  if (!strictlyInside(objects, candidate)) {
    throw new RecycleError("unsafe-attachment-path", "图片对象路径越界", { status: 409 });
  }
  return { objects, candidate };
}
