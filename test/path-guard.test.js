import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertImageObjectPath,
  assertSessionDirectory,
  resolveStoredRelative,
} from "../lib/path-guard.js";
import { assertRecycleError } from "./helpers.js";

async function tempRoot(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dsh-recycle-path-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return root;
}

test("assertSessionDirectory 接受严格两层普通目录并返回规范 relative", async (t) => {
  const root = await tempRoot(t);
  const sessionRoot = path.join(root, "sessions");
  const dir = path.join(sessionRoot, "project-key", "session-id");
  await fsp.mkdir(dir, { recursive: true });
  const result = await assertSessionDirectory(sessionRoot, dir);
  assert.equal(result.root, await fsp.realpath(sessionRoot));
  assert.equal(result.dir, await fsp.realpath(dir));
  assert.equal(result.relative, "project-key/session-id");
});

test("assertSessionDirectory 拒绝太浅、太深、根外和不存在目录", async (t) => {
  const root = await tempRoot(t);
  const sessionRoot = path.join(root, "sessions");
  await fsp.mkdir(path.join(sessionRoot, "only-one"), { recursive: true });
  await fsp.mkdir(path.join(sessionRoot, "p", "id", "too-deep"), { recursive: true });
  await fsp.mkdir(path.join(root, "outside"), { recursive: true });

  await assert.rejects(
    assertSessionDirectory(sessionRoot, path.join(sessionRoot, "only-one")),
    assertRecycleError("unsafe-session-path"),
  );
  await assert.rejects(
    assertSessionDirectory(sessionRoot, path.join(sessionRoot, "p", "id", "too-deep")),
    assertRecycleError("unsafe-session-path"),
  );
  await assert.rejects(
    assertSessionDirectory(sessionRoot, path.join(root, "outside")),
    assertRecycleError("unsafe-session-path"),
  );
  await assert.rejects(
    assertSessionDirectory(sessionRoot, path.join(sessionRoot, "p", "missing")),
    assertRecycleError("session-directory-unavailable"),
  );
  await assert.rejects(
    assertSessionDirectory(path.join(root, "no-root"), path.join(root, "no-root", "p", "id")),
    assertRecycleError("session-root-unavailable"),
  );
});

test("assertSessionDirectory 拒绝目录本身是 symlink，即使是根内目标", async (t) => {
  const root = await tempRoot(t);
  const sessionRoot = path.join(root, "sessions");
  const realDir = path.join(sessionRoot, "real-project", "real-id");
  const linkDir = path.join(sessionRoot, "linked-project", "linked-id");
  await fsp.mkdir(realDir, { recursive: true });
  await fsp.mkdir(path.dirname(linkDir), { recursive: true });
  await fsp.symlink(realDir, linkDir);

  await assert.rejects(
    assertSessionDirectory(sessionRoot, linkDir),
    assertRecycleError("unsafe-session-path"),
  );
});

test("assertSessionDirectory 拒绝指向根外的 symlink", async (t) => {
  const root = await tempRoot(t);
  const sessionRoot = path.join(root, "sessions");
  const outside = path.join(root, "outside", "p", "id");
  const linkDir = path.join(sessionRoot, "p", "id");
  await fsp.mkdir(outside, { recursive: true });
  await fsp.mkdir(path.dirname(linkDir), { recursive: true });
  await fsp.symlink(outside, linkDir);

  await assert.rejects(
    assertSessionDirectory(sessionRoot, linkDir),
    assertRecycleError("unsafe-session-path"),
  );
});

test("resolveStoredRelative 只接受严格两段的 POSIX 相对路径", () => {
  const root = path.resolve("/tmp/dsh-test-root");
  assert.equal(resolveStoredRelative(root, "project/session"), path.join(root, "project", "session"));
  for (const value of ["", "one", "a/b/c", "a/../b", "/a/b", "a\\b", "a//b", "."]) {
    assert.throws(
      () => resolveStoredRelative(root, value),
      assertRecycleError("invalid-manifest"),
      `应拒绝 ${JSON.stringify(value)}`,
    );
  }
  assert.throws(() => resolveStoredRelative(root, null), assertRecycleError("invalid-manifest"));
});

test("assertImageObjectPath 返回规范的 content-addressed 路径并校验哈希", () => {
  const hash = "a".repeat(64);
  const root = path.resolve("/tmp/attachments/v1");
  assert.deepEqual(assertImageObjectPath(root, hash), {
    objects: path.join(root, "objects"),
    candidate: path.join(root, "objects", "aa", hash),
  });
  assert.throws(
    () => assertImageObjectPath(root, "deadbeef"),
    assertRecycleError("invalid-attachment-hash"),
  );
  assert.throws(
    () => assertImageObjectPath(root, hash.toUpperCase()),
    assertRecycleError("invalid-attachment-hash"),
  );
});
