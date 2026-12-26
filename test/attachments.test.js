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
  readFirstSessionLogRecord,
  removeExclusiveImageObjects,
  scanSessionDirectories,
  scanSessionLogFile,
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

test("decodeSessionLog 支持普通 JSONL、单帧与多帧 zstd，坏数据或截断帧报错", () => {
  const text = '{"ok":true}\n';
  assert.equal(decodeSessionLog(Buffer.from(text), "session.v4.jsonl"), text);
  const compressed = zlib.zstdCompressSync(Buffer.from(text, "utf8"));
  assert.equal(decodeSessionLog(compressed, "session.v4.jsonl.zstd"), text);

  const part1 = '{"line":1}\n';
  const part2 = '{"line":2,"msg":"多帧内容"}\n';
  const part3 = '{"line":3}\n';
  const multiFrame = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(part1, "utf8")),
    zlib.zstdCompressSync(Buffer.from(part2, "utf8")),
    zlib.zstdCompressSync(Buffer.from(part3, "utf8")),
  ]);
  assert.equal(decodeSessionLog(multiFrame, "session.v4.jsonl.zstd"), part1 + part2 + part3);

  assert.throws(
    () => decodeSessionLog(Buffer.from("not zstd"), "session.v4.jsonl.zstd"),
    assertRecycleError("session-log-unreadable"),
  );
  assert.throws(
    () => decodeSessionLog(multiFrame.subarray(0, multiFrame.length - 3), "session.v4.jsonl.zstd"),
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

test("collectSessionLogFiles 遇到任何 symlink（含根目录本身）都 fail closed", async (t) => {
  const root = await tempDir(t);
  await fsp.writeFile(path.join(root, "target.txt"), "x");
  await fsp.symlink(path.join(root, "target.txt"), path.join(root, "linked.txt"));
  await assert.rejects(
    collectSessionLogFiles(root),
    assertRecycleError("unsafe-session-tree"),
  );

  const realDir = path.join(root, "real-dir");
  const linkDir = path.join(root, "link-dir");
  await fsp.mkdir(realDir, { recursive: true });
  await fsp.symlink(realDir, linkDir, "dir");
  await assert.rejects(
    collectSessionLogFiles(linkDir),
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

test("scanSessionLogFile 流式解压多帧 zstd、处理超 chunk 边界、拒绝坏帧与截断帧", async (t) => {
  const root = await tempDir(t);
  const h1 = "1".repeat(64);
  const h2 = "2".repeat(64);
  const h3 = "3".repeat(64);

  // 多帧串联 zstd，包含大于 64KB chunk 的单行和跨帧内容
  const bigPad = "中".repeat(40_000);
  const frame1 = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "session", id: "s1", createdAt: 100 })}\n${imageReference(h1)}\n`, "utf8"));
  const frame2 = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "message", text: bigPad, attachment: { attachmentId: `sha256:${h2}` } })}\n`, "utf8"));
  const frame3 = zlib.zstdCompressSync(Buffer.from(`${imageReference(h3)}\r\n`, "utf8"));
  const multiPath = path.join(root, "session.v4.jsonl.zstd");
  await fsp.writeFile(multiPath, Buffer.concat([frame1, frame2, frame3]));

  const hashes = await scanSessionLogFile(multiPath);
  assert.deepEqual([...hashes].sort(), [h1, h2, h3]);

  const header = await readFirstSessionLogRecord(multiPath);
  assert.equal(header.type, "session");
  assert.equal(header.id, "s1");

  // 坏 zstd 数据报错
  const corruptPath = path.join(root, "corrupt.jsonl.zstd");
  await fsp.writeFile(corruptPath, "not-valid-zstd");
  await assert.rejects(scanSessionLogFile(corruptPath), assertRecycleError("session-log-unreadable"));

  // 截断的 zstd 帧报错
  const truncPath = path.join(root, "trunc.jsonl.zstd");
  await fsp.writeFile(truncPath, frame1.subarray(0, frame1.length - 3));
  await assert.rejects(scanSessionLogFile(truncPath), assertRecycleError("session-log-unreadable"));

  // 多帧内含损坏 JSON 行报错并指明行号
  const badJsonPath = path.join(root, "badjson.jsonl.zstd");
  await fsp.writeFile(badJsonPath, Buffer.concat([
    frame1,
    zlib.zstdCompressSync(Buffer.from("{broken-json\n", "utf8")),
  ]));
  await assert.rejects(scanSessionLogFile(badJsonPath), assertRecycleError("session-log-unreadable"));
});

test("scanStorageReferences 流式扫描跨 64KB chunk 边界的哈希 token 不漏检", async (t) => {
  const root = await tempDir(t);
  const storageRoot = path.join(root, "storages");
  await fsp.mkdir(storageRoot, { recursive: true });
  const boundaryHash = "b".repeat(64);
  // 故意把哈希放在 65536 字节边界正中间
  const prefix = "a".repeat(65520);
  await fsp.writeFile(
    path.join(storageRoot, "big.json"),
    JSON.stringify({ pad: prefix, ref: `sha256:${boundaryHash}` }),
    "utf8",
  );
  const hashes = await scanStorageReferences(storageRoot);
  assert.equal(hashes.has(boundaryHash), true);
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

test("removeExclusiveImageObjects 拒绝父级目录（attachments/v1/objects/分片）为符号链接，不删外部文件", async (t) => {
  const root = await tempDir(t);
  const home = path.join(root, "home");
  const outside = path.join(root, "outside");
  const payload = Buffer.from("external-image-payload");
  const hash = hashOf(payload);
  const shard = hash.slice(0, 2);

  // 1) attachments 父目录是符号链接
  const outsideV1Objects = path.join(outside, "v1", "objects", shard);
  const outsideFile1 = path.join(outsideV1Objects, hash);
  await fsp.mkdir(outsideV1Objects, { recursive: true });
  await fsp.writeFile(outsideFile1, payload);
  await fsp.mkdir(home, { recursive: true });
  await fsp.symlink(outside, path.join(home, "attachments"), "dir");

  await assert.rejects(
    removeExclusiveImageObjects(path.join(home, "attachments", "v1"), [hash], { boundaryRoot: home }),
    assertRecycleError("unsafe-attachment-path"),
  );
  assert.equal(await exists(outsideFile1), true);

  // 2) objects 分片目录是符号链接
  await fsp.rm(path.join(home, "attachments"));
  const objectsDir = path.join(home, "attachments", "v1", "objects");
  await fsp.mkdir(objectsDir, { recursive: true });
  await fsp.symlink(outsideV1Objects, path.join(objectsDir, shard), "dir");

  const result = await removeExclusiveImageObjects(
    path.join(home, "attachments", "v1"),
    [hash],
    { boundaryRoot: home },
  );
  assert.deepEqual(result.removed, []);
  assert.equal(result.warnings.length, 1);
  assert.equal(await exists(outsideFile1), true);
});
