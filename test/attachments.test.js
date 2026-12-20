import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  collectAttachmentHashesFromText,
  collectAttachmentHashesFromValue,
  collectSessionLogFiles,
  decodeSessionLog,
  isSessionLogFilename,
  removeExclusiveImageObjects,
  scanSessionDirectories,
  scanStorageReferences,
} from "../lib/attachments.js";
import {
  addImageObject,
  assertRecycleError,
  exists,
  hashOf,
  imageReference,
} from "./helpers.js";

async function tempDir(t, prefix = "dsh-recycle-attachments-") {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return root;
}

test("isSessionLogFilename 仅接受标准 JSONL 及 zstd 后代", () => {
  for (const name of [
    "session.jsonl",
    "session.v4.jsonl",
    "session.v12.jsonl.zstd",
    "session.v4.jsonl.zstd",
  ]) {
    assert.equal(isSessionLogFilename(name), true, name);
  }
  for (const name of [
    "session.v4.json",
    "session.v4.jsonl.gz",
    "session.v4.jsonl.zst",
    "session.v4.jsonl.bak",
    "other-session.jsonl",
    "not-session.v4.jsonl.zstd",
  ]) {
    assert.equal(isSessionLogFilename(name), false, name);
  }
});

test("引用收集只认键名 attachmentId 的合法 64 位哈希，并递归嵌套结构", () => {
  const first = "1".repeat(64);
  const second = "2".repeat(64);
  const out = new Set();
  collectAttachmentHashesFromValue(
    {
      content: [
        { attachment: { attachmentId: `sha256:${first}` } },
        { attachment: { attachmentId: second } },
        { attachment: { attachmentId: "deadbeef" } },
        { other: "attachmentId" },
        { path: first },
      ],
    },
    out,
  );
  assert.deepEqual([...out].sort(), [first, second].sort());
});

test("collectAttachmentHashesFromText 跳过空行、解析每行并拒绝坏行", () => {
  const hash = "a".repeat(64);
  const text = `\n${imageReference(hash)}\r\n\n${JSON.stringify({ x: 1 })}\n`;
  assert.deepEqual([...collectAttachmentHashesFromText(text)], [hash]);
  assert.deepEqual([...collectAttachmentHashesFromText("  \n\n")], []);
  assert.throws(
    () => collectAttachmentHashesFromText('{"ok":true}\n{broken', "fixture.jsonl"),
    assertRecycleError("session-log-unreadable"),
  );
});

test("decodeSessionLog 支持普通 JSONL 与 zstd，坏压缩数据报错", () => {
  const text = '{"ok":true}\n';
  assert.equal(decodeSessionLog(Buffer.from(text), "session.v4.jsonl"), text);
  const compressed = zlib.zstdCompressSync(Buffer.from(text, "utf8"));
  assert.equal(decodeSessionLog(compressed, "session.v4.jsonl.zstd"), text);
  assert.throws(
    () => decodeSessionLog(Buffer.from("not zstd"), "session.v4.jsonl.zstd"),
    assertRecycleError("session-log-unreadable"),
  );
});

test("collectSessionLogFiles 递归收集所有代际日志、忽略非日志文件并排序", async (t) => {
  const root = await tempDir(t);
  await fsp.mkdir(path.join(root, "b", "nested"), { recursive: true });
  await fsp.writeFile(path.join(root, "a.jsonl"), "x");
  await fsp.writeFile(path.join(root, "session.v4.jsonl"), "x");
  await fsp.writeFile(path.join(root, "session.v4.jsonl.tmp"), "x");
  await fsp.writeFile(path.join(root, "b", "nested", "session.v3.jsonl.zstd"), "x");
  await fsp.writeFile(path.join(root, "b", "notes.txt"), "x");

  const files = await collectSessionLogFiles(root);
  assert.deepEqual(files, [
    path.join(root, "b", "nested", "session.v3.jsonl.zstd"),
    path.join(root, "session.v4.jsonl"),
  ].sort());
});

test("collectSessionLogFiles 遇到任何 symlink 都 fail closed", async (t) => {
  const root = await tempDir(t);
  await fsp.writeFile(path.join(root, "target.txt"), "x");
  await fsp.symlink(path.join(root, "target.txt"), path.join(root, "linked.txt"));
  await assert.rejects(
    collectSessionLogFiles(root),
    assertRecycleError("unsafe-session-tree"),
  );
});

test("scanSessionDirectories 合并多个目录并解压 zstd 引用", async (t) => {
  const root = await tempDir(t);
  const firstHash = "c".repeat(64);
  const secondHash = "d".repeat(64);
  const first = path.join(root, "first");
  const second = path.join(root, "second", "nested");
  await fsp.mkdir(first, { recursive: true });
  await fsp.mkdir(second, { recursive: true });
  await fsp.writeFile(path.join(first, "session.v4.jsonl"), `${imageReference(firstHash)}\n`);
  await fsp.writeFile(
    path.join(second, "session.v4.jsonl.zstd"),
    zlib.zstdCompressSync(Buffer.from(`${imageReference(secondHash)}\n`, "utf8")),
  );

  const hashes = await scanSessionDirectories([first, path.join(root, "second")]);
  assert.deepEqual([...hashes].sort(), [firstHash, secondHash].sort());
});

test("scanStorageReferences 仅在 .json 中以宽松正则收集哈希，遇 symlink fail closed", async (t) => {
  const root = await tempDir(t);
  const storageRoot = path.join(root, "storages");
  const first = "e".repeat(64);
  const second = "f".repeat(64);
  const third = "3".repeat(64);
  await fsp.mkdir(path.join(storageRoot, "nested"), { recursive: true });
  await fsp.writeFile(
    path.join(storageRoot, "nested", "cache.json"),
    `${JSON.stringify({ uid: first, attachmentId: `sha256:${second}` })}\n`,
  );
  await fsp.writeFile(path.join(storageRoot, "ignored.txt"), third);
  await fsp.symlink(
    path.join(storageRoot, "nested", "cache.json"),
    path.join(storageRoot, "linked.json"),
  );

  await assert.rejects(
    scanStorageReferences(storageRoot),
    assertRecycleError("unsafe-storage"),
  );
  assert.deepEqual([...(await scanStorageReferences(path.join(root, "missing")))], []);

  await fsp.rm(path.join(storageRoot, "linked.json"));
  const hashes = await scanStorageReferences(storageRoot);
  assert.deepEqual([...hashes].sort(), [first, second].sort());

  const linkRoot = path.join(root, "storage-link");
  await fsp.symlink(storageRoot, linkRoot);
  await assert.rejects(
    scanStorageReferences(linkRoot),
    assertRecycleError("unsafe-storage"),
  );
});

test("removeExclusiveImageObjects 只删内容与文件名一致的候选图片对象", async (t) => {
  const root = await tempDir(t);
  const first = await addImageObject({ dshHome: root }, "first-image");
  const second = await addImageObject({ dshHome: root }, "second-image");
  // addImageObject 返回的是 <dshHome>/attachments/v1（dshHome 此处就是 root）。
  assert.equal(first.objectPath.startsWith(path.join(root, "attachments", "v1")), true);

  const result = await removeExclusiveImageObjects(
    path.join(root, "attachments", "v1"),
    [first.hash, second.hash, "0".repeat(64)],
  );
  assert.deepEqual(result.removed.sort(), [first.hash, second.hash].sort());
  assert.deepEqual(result.warnings, []);
  assert.equal(await exists(first.objectPath), false);
  assert.equal(await exists(second.objectPath), false);
});

test("removeExclusiveImageObjects 对错哈希、目录、symlink 给出警告且不删", async (t) => {
  const root = await tempDir(t);
  const attachmentsRoot = path.join(root, "attachments", "v1");
  const wrongHash = hashOf("expected-bytes");
  const wrongPath = path.join(attachmentsRoot, "objects", wrongHash.slice(0, 2), wrongHash);
  await fsp.mkdir(path.dirname(wrongPath), { recursive: true });
  await fsp.writeFile(wrongPath, "tampered-bytes");

  const dirHash = hashOf("dir-hash");
  const dirPath = path.join(attachmentsRoot, "objects", dirHash.slice(0, 2), dirHash);
  await fsp.mkdir(dirPath, { recursive: true });

  const linkHash = hashOf("link-hash");
  const linkPath = path.join(attachmentsRoot, "objects", linkHash.slice(0, 2), linkHash);
  await fsp.mkdir(path.dirname(linkPath), { recursive: true });
  await fsp.symlink(wrongPath, linkPath);

  const result = await removeExclusiveImageObjects(
    attachmentsRoot,
    [wrongHash, dirHash, linkHash, "9".repeat(64)],
  );
  assert.deepEqual(result.removed, []);
  assert.equal(result.warnings.length, 3);
  assert.ok(result.warnings.some((warning) => warning.error.includes("digest")));
  assert.ok(result.warnings.some((warning) => warning.error.includes("regular")));
  assert.equal(await exists(wrongPath), true);
  assert.equal(await exists(dirPath), true);
});

test("removeExclusiveImageObjects 在没有 objects 目录时返回空结果", async (t) => {
  const root = await tempDir(t);
  const result = await removeExclusiveImageObjects(path.join(root, "attachments"), ["a".repeat(64)]);
  assert.deepEqual(result, { removed: [], warnings: [] });
});
