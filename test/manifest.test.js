import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ManifestStore, defaultSettings } from "../lib/manifest.js";
import { assertRecycleError } from "./helpers.js";

async function tempDataDir(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dsh-recycle-manifest-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  return path.join(root, "data");
}

function exampleItem(id = "r-test-item", overrides = {}) {
  return {
    id,
    rootId: "root",
    rootLabel: "示例会话",
    deletedAt: "2026-12-20T00:00:00.000Z",
    sessionIds: ["root"],
    members: [{
      sessionId: "root",
      origin: null,
      isRoot: true,
      sizeBytes: 10,
      relative: "project/root",
    }],
    totalBytes: 10,
    workspaceState: { memberships: [], archivedSessionIds: [], pinnedSessionIds: [] },
    ...overrides,
  };
}

function exampleBacklogEntry(id = "r-cleanup-item", overrides = {}) {
  return {
    item: exampleItem(id),
    candidates: ["a".repeat(64)],
    attempts: 1,
    createdAt: "2026-12-20T00:00:00.000Z",
    nextRetryAt: "2026-12-20T00:00:30.000Z",
    lastWarnings: ["cleanup-warning"],
    ...overrides,
  };
}

test("ManifestStore：不存在时返回空版本 2 清单", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  assert.deepEqual(await store.load(), { version: 2, revision: 0, items: [] });
});

test("ManifestStore：接受旧版及新版 purge journal，保留无法识别的版本或阶段", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  await store.ensureDirs();
  const journal = { version: 1, kind: "purge", item: exampleItem(), root: path.resolve("sessions"), candidates: [] };
  for (const fields of [{}, { phase: "preparing" }, { phase: "ready" }, { version: 2, phase: "ready" }]) {
    const entry = { ...journal, ...fields };
    await store.saveJournal(entry);
    assert.deepEqual(await store.loadJournal(), entry);
  }
  for (const fields of [{ phase: null }, { phase: "unknown" }, { version: 2 }, { version: 3, phase: "ready" }]) {
    const text = JSON.stringify({ ...journal, ...fields });
    await fsp.writeFile(store.journalPath, text);
    await assert.rejects(store.loadJournal(), assertRecycleError("invalid-journal"));
    assert.equal(await fsp.readFile(store.journalPath, "utf8"), text);
  }
});

test("ManifestStore：接受 v2 manifest 与批量 purge journal，保留可选保留期字段", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  await store.ensureDirs();
  const item = exampleItem("r-expiring", {
    expiresAt: "2027-01-04T00:00:00.000Z",
    retentionPolicyVersion: 2,
  });
  const manifest = { version: 2, revision: 3, items: [item] };
  await store.save(manifest);
  assert.deepEqual(await store.load(), manifest);
  const journal = {
    version: 3,
    kind: "purge-batch",
    phase: "ready",
    commitId: "commit-1",
    source: "manual",
    createdAt: "2026-12-28T00:00:00.000Z",
    items: [item],
  };
  await store.saveJournal(journal);
  assert.deepEqual(await store.loadJournal(), journal);
  await assert.rejects(
    store.saveJournal({ ...journal, phase: "preparing" }),
    assertRecycleError("invalid-journal"),
  );
  await assert.rejects(
    store.saveJournal({ ...journal, source: "other" }),
    assertRecycleError("invalid-journal"),
  );
});

test("ManifestStore：保留异常期限供单条隔离，仍拒绝无效 deletedAt", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  const valid = exampleItem("r-valid");
  await store.save({ version: 2, revision: 1, items: [valid] });
  const badItems = [
    { ...valid, expiresAt: "2027-01-04T00:00:00.000Z" },
    { ...valid, retentionPolicyVersion: 1 },
    { ...valid, expiresAt: "not-a-date", retentionPolicyVersion: 1 },
    { ...valid, expiresAt: "2027-01-04T00:00:00.000Z", retentionPolicyVersion: -1 },
  ];
  for (const item of badItems) {
    const manifest = { version: 2, revision: 2, items: [item] };
    await store.save(manifest);
    assert.deepEqual(await store.load(), manifest);
  }
  await assert.rejects(store.save({ version: 2, revision: 2, items: [{ ...valid, deletedAt: "bad" }] }),
    assertRecycleError("invalid-manifest"));
});

test("ManifestStore：purge queue 往返、坏队列与符号链接保护", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  const queue = {
    version: 1,
    entries: [{
      commitId: "commit-1",
      source: "manual",
      item: exampleItem("r-queue"),
      stage: "pending-dir",
      candidates: null,
      attempts: 0,
      createdAt: "2026-12-28T00:00:00.000Z",
      nextRetryAt: "2026-12-28T00:00:00.000Z",
      lastWarnings: [],
      needsAttention: false,
    }],
  };
  await store.savePurgeQueue(queue);
  assert.deepEqual(await store.loadPurgeQueue(), queue);
  const hash = "b".repeat(64);
  const cleaned = {
    ...queue,
    entries: [{ ...queue.entries[0], stage: "pending-cleanup", candidates: [hash] }],
  };
  await store.savePurgeQueue(cleaned);
  assert.deepEqual(await store.loadPurgeQueue(), cleaned);
  const invalid = [
    { version: 2, entries: [] },
    { version: 1, entries: [{ ...queue.entries[0], stage: "pending-cleanup", candidates: null }] },
    { version: 1, entries: [{ ...queue.entries[0], stage: "pending-dir", candidates: [] }] },
    { version: 1, entries: [{ ...queue.entries[0], source: "bad" }] },
    { version: 1, entries: [{ ...queue.entries[0], candidates: ["bad"] }] },
    { version: 1, entries: [queue.entries[0], queue.entries[0]] },
  ];
  for (const value of invalid) {
    await assert.rejects(store.savePurgeQueue(value), (error) =>
      error?.code === "invalid-purge-queue" || error?.code === "invalid-manifest");
  }
});

test("ManifestStore：settings 默认值、往返与坏设置拒绝", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  assert.deepEqual(await store.loadSettings(), {
    version: 1,
    retentionDays: null,
    policyVersion: 0,
    appliedAt: null,
    clockHighWaterMs: 0,
  });
  const settings = {
    version: 1,
    retentionDays: 14,
    policyVersion: 2,
    appliedAt: "2026-12-28T00:00:00.000Z",
    clockHighWaterMs: 1798416000000,
  };
  await store.saveSettings(settings);
  assert.deepEqual(await store.loadSettings(), settings);
  for (const retentionDays of [0, 1, 8, "14", true]) {
    await assert.rejects(
      store.saveSettings({ ...settings, retentionDays }),
      assertRecycleError("invalid-settings"),
    );
  }
  await assert.rejects(
    store.saveSettings({ ...settings, clockHighWaterMs: -1 }),
    assertRecycleError("invalid-settings"),
  );
});

test("ManifestStore：保存、读取、ensureDirs 往返一致", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  const manifest = { version: 1, items: [exampleItem()], sessionRoot: "/tmp/sessions" };
  await store.save(manifest);
  await store.ensureDirs();
  assert.deepEqual(await store.load(), manifest);
  assert.ok((await fsp.stat(store.trashDir)).isDirectory());
  const names = await fsp.readdir(store.dataDir);
  assert.deepEqual(names.sort(), ["manifest.json", "trash"]);
});

test("ManifestStore：写文件是 0600 且不留下临时文件", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  await store.save({ version: 1, items: [exampleItem()] });
  if (process.platform !== "win32") {
    assert.equal((await fsp.stat(store.manifestPath)).mode & 0o777, 0o600);
  }
  const names = await fsp.readdir(store.dataDir);
  assert.equal(names.some((name) => name.includes(".tmp")), false);
});

test("ManifestStore：坏 JSON、版本错误、缺 items、坏条目都报 invalid-manifest", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  await fsp.mkdir(store.dataDir, { recursive: true });

  await fsp.writeFile(store.manifestPath, "{not-json", "utf8");
  await assert.rejects(store.load(), assertRecycleError("invalid-manifest"));

  await fsp.writeFile(store.manifestPath, JSON.stringify({ version: 2, items: [] }), "utf8");
  await assert.rejects(store.load(), assertRecycleError("invalid-manifest"));

  await fsp.writeFile(store.manifestPath, JSON.stringify({ version: 1 }), "utf8");
  await assert.rejects(store.load(), assertRecycleError("invalid-manifest"));

  const brokenItems = [
    { id: "missing-members", sessionIds: ["root"] },
    { id: "missing-session-ids", members: [{}] },
    { id: "bad id", members: [{}], sessionIds: ["root"] },
    { id: "empty-sessions", members: [{}], sessionIds: [] },
  ];
  for (const item of brokenItems) {
    await fsp.writeFile(
      store.manifestPath,
      JSON.stringify({ version: 1, items: [item] }),
      "utf8",
    );
    await assert.rejects(store.load(), assertRecycleError("invalid-manifest"));
  }
});

test("ManifestStore：save 也拒绝无效清单，且不会覆盖已有清单", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  await store.save({ version: 1, items: [exampleItem("r-valid")] });
  await assert.rejects(
    store.save({ version: 2, items: [] }),
    assertRecycleError("invalid-manifest"),
  );
  await assert.rejects(
    store.save({ version: 1, items: [{ id: "x" }] }),
    assertRecycleError("invalid-manifest"),
  );
  assert.equal((await store.load()).items[0].id, "r-valid");
});

test("ManifestStore：拒绝 duplicate ID、根/成员映射不一致、越界 relative 和坏字段", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  const base = exampleItem();
  const sub = {
    sessionId: "sub",
    origin: "subagent",
    isRoot: false,
    sizeBytes: 5,
    relative: "project/sub",
  };
  const validPair = exampleItem("r-pair", {
    sessionIds: ["root", "sub"],
    members: [base.members[0], sub],
    totalBytes: 15,
  });
  await store.save({ version: 1, items: [validPair], sessionRoot: "/tmp/sessions" });
  assert.equal((await store.load()).items.length, 1);

  const invalidChanges = [
    () => ({ ...base, rootId: "not-a-member" }),
    () => ({ ...base, sessionIds: ["root", "sub"], members: [base.members[0]] }),
    () => ({ ...base, sessionIds: ["root"], members: [{ ...base.members[0], relative: "../escape" }] }),
    () => ({ ...base, sessionIds: ["root"], members: [{ ...base.members[0], isRoot: false }] }),
    () => ({ ...base, sessionIds: ["root"], members: [{ ...base.members[0], origin: "fork" }] }),
    () => ({ ...base, deletedAt: "not-a-date" }),
    () => ({ ...base, totalBytes: -1 }),
    () => ({ ...base, sessionIds: ["root", "root"], members: [base.members[0], base.members[0]] }),
  ];
  for (const change of invalidChanges) {
    await assert.rejects(
      store.save({ version: 1, items: [change()] }),
      assertRecycleError("invalid-manifest"),
    );
  }

  await assert.rejects(
    store.save({ version: 1, items: [base, exampleItem("r-test-item")] }),
    assertRecycleError("invalid-manifest"),
  );
  await assert.rejects(
    store.save({ version: 1, items: [base], sessionRoot: "relative/sessions" }),
    assertRecycleError("invalid-manifest"),
  );
});

test("ManifestStore：cleanup backlog 保存、读取往返一致，且与 manifest 独立", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  const manifest = { version: 1, items: [exampleItem("r-kept")] };
  const backlog = { version: 1, entries: [exampleBacklogEntry()] };
  await store.save(manifest);
  await store.saveCleanupBacklog(backlog);
  assert.deepEqual(await store.loadCleanupBacklog(), backlog);
  assert.deepEqual(await store.load(), manifest);
  if (process.platform !== "win32") {
    assert.equal((await fsp.stat(store.cleanupBacklogPath)).mode & 0o777, 0o600);
  }
  assert.equal(store.cleanupBacklogPath.endsWith("cleanup-backlog.json"), true);
  assert.equal((await fsp.readdir(store.dataDir)).some((name) => name.includes(".tmp")), false);
});

test("ManifestStore：不存在时 cleanup backlog 返回空队列；坏 JSON 报 invalid-cleanup-backlog", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  assert.deepEqual(await store.loadCleanupBacklog(), { version: 1, entries: [] });
  await fsp.mkdir(store.dataDir, { recursive: true });
  await fsp.writeFile(store.cleanupBacklogPath, "{not-json", "utf8");
  await assert.rejects(store.loadCleanupBacklog(), assertRecycleError("invalid-cleanup-backlog"));
});

test("ManifestStore：cleanup backlog 拒绝坏版本、重复 item、坏候选哈希、坏 attempts 和坏日期", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  const entry = exampleBacklogEntry();
  const invalidBacklogs = [
    { version: 2, entries: [] },
    { version: 1, entries: null },
    { version: 1, entries: [exampleBacklogEntry("r-a"), exampleBacklogEntry("r-a")] },
    { version: 1, entries: [exampleBacklogEntry("r-a", { candidates: ["not-a-hash"] })] },
    { version: 1, entries: [exampleBacklogEntry("r-a", { attempts: -1 })] },
    { version: 1, entries: [exampleBacklogEntry("r-a", { attempts: 1.5 })] },
    { version: 1, entries: [exampleBacklogEntry("r-a", { nextRetryAt: "not-a-date" })] },
    { version: 1, entries: [exampleBacklogEntry("r-a", { createdAt: "not-a-date" })] },
    { version: 1, entries: [exampleBacklogEntry("r-a", { lastWarnings: [42] })] },
  ];
  for (const backlog of invalidBacklogs) {
    await assert.rejects(store.saveCleanupBacklog(backlog), assertRecycleError("invalid-cleanup-backlog"));
  }
  await assert.rejects(
    store.saveCleanupBacklog({ version: 1, entries: [exampleBacklogEntry("r-a", { item: { id: "broken" } })] }),
    assertRecycleError("invalid-manifest"),
  );
  await store.saveCleanupBacklog({ version: 1, entries: [entry] });
  assert.deepEqual(await store.loadCleanupBacklog(), { version: 1, entries: [entry] });
});

test("ManifestStore：拒绝数据目录或元数据文件本身为符号链接，并保护外部文件", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dsh-recycle-manifest-symlink-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dshHome = path.join(root, "dsh-home");
  const outside = path.join(root, "outside");
  await fsp.mkdir(dshHome, { recursive: true });
  await fsp.mkdir(outside, { recursive: true });

  const outsideManifest = path.join(outside, "manifest.json");
  const outsideJournal = path.join(outside, "journal.json");
  const outsideBacklog = path.join(outside, "cleanup-backlog.json");
  await fsp.writeFile(outsideManifest, '{"version":1,"items":[]}', "utf8");
  await fsp.writeFile(outsideJournal, '{"version":1,"kind":"external"}', "utf8");
  await fsp.writeFile(outsideBacklog, '{"version":1,"entries":[]}', "utf8");

  // 1) session-recycle 目录本身是符号链接
  const validJournal = {
    version: 1,
    kind: "move",
    item: exampleItem("r-journal"),
    root: path.join(dshHome, "sessions"),
  };
  const linkDataDir = path.join(dshHome, "session-recycle");
  await fsp.symlink(outside, linkDataDir, "dir");
  const dirStore = new ManifestStore(linkDataDir, { boundaryRoot: dshHome });
  await assert.rejects(dirStore.ensureDirs(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.load(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.save({ version: 1, items: [] }), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.loadJournal(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.saveJournal(validJournal), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.clearJournal(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.loadCleanupBacklog(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.saveCleanupBacklog({ version: 1, entries: [] }), assertRecycleError("unsafe-session-path"));

  // 2) 真实 dataDir 下，各个 JSON 元数据文件是符号链接
  await fsp.rm(linkDataDir);
  await fsp.mkdir(linkDataDir, { recursive: true });
  await fsp.symlink(outsideManifest, path.join(linkDataDir, "manifest.json"));
  await fsp.symlink(outsideJournal, path.join(linkDataDir, "journal.json"));
  await fsp.symlink(outsideBacklog, path.join(linkDataDir, "cleanup-backlog.json"));

  await assert.rejects(dirStore.load(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.save({ version: 1, items: [] }), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.loadJournal(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.saveJournal(validJournal), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.clearJournal(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.loadCleanupBacklog(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(dirStore.saveCleanupBacklog({ version: 1, entries: [] }), assertRecycleError("unsafe-session-path"));

  // 外部文件内容完好无损
  assert.equal(await fsp.readFile(outsideManifest, "utf8"), '{"version":1,"items":[]}');
  assert.equal(await fsp.readFile(outsideJournal, "utf8"), '{"version":1,"kind":"external"}');
  assert.equal(await fsp.readFile(outsideBacklog, "utf8"), '{"version":1,"entries":[]}');
});

test("ManifestStore：purge queue / settings 为符号链接时拒绝读写", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dsh-recycle-manifest-new-symlink-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dshHome = path.join(root, "dsh-home");
  const dataDir = path.join(dshHome, "session-recycle");
  const outside = path.join(root, "outside");
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(outside, { recursive: true });
  const outsideQueue = path.join(outside, "purge-queue.json");
  const outsideSettings = path.join(outside, "settings.json");
  await fsp.writeFile(outsideQueue, '{"version":1,"entries":[]}', "utf8");
  await fsp.writeFile(outsideSettings, JSON.stringify(defaultSettings()), "utf8");
  await fsp.symlink(outsideQueue, path.join(dataDir, "purge-queue.json"));
  await fsp.symlink(outsideSettings, path.join(dataDir, "settings.json"));
  const store = new ManifestStore(dataDir, { boundaryRoot: dshHome });
  await assert.rejects(store.loadPurgeQueue(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(store.savePurgeQueue({ version: 1, entries: [] }), assertRecycleError("unsafe-session-path"));
  await assert.rejects(store.loadSettings(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(store.saveSettings(defaultSettings()), assertRecycleError("unsafe-session-path"));
  assert.equal(await fsp.readFile(outsideQueue, "utf8"), '{"version":1,"entries":[]}');
  assert.equal(await fsp.readFile(outsideSettings, "utf8"), JSON.stringify(defaultSettings()));
});

test("ManifestStore：保留期日志校验完整快照、期限与操作，坏日志原样保留", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  const settings = { ...defaultSettings(), policyVersion: 1, retentionDays: 7,
    appliedAt: "2026-06-01T00:00:00.000Z", clockHighWaterMs: Date.parse("2026-06-01T00:00:00Z") };
  const item = exampleItem("r-test", { retentionPolicyVersion: 1, expiresAt: "2026-06-08T00:00:00.000Z" });
  const manifest = { version: 2, revision: 2, items: [item] };
  const journal = { version: 1, kind: "retention", phase: "ready", operation: "settings",
    createdAt: settings.appliedAt, commitId: "retention-test", manifest, settings };
  for (const snapshot of [manifest, null]) {
    await store.saveJournal({ ...journal, manifest: snapshot });
    assert.deepEqual(await store.loadJournal(), { ...journal, manifest: snapshot });
  }
  for (const patch of [
    { version: 2 }, { phase: "preparing" }, { commitId: "" }, { operation: "unknown" },
    { operation: "reset-settings" }, { createdAt: "bad" }, { settings: {} }, { manifest: undefined },
    { manifest: { ...manifest, revision: -1 } }, { manifest: { ...manifest, items: [{ ...item, members: [] }] } },
    { manifest: { ...manifest, items: [{ ...item, expiresAt: "2026-06-01T00:00:00Z" }] } },
    { settings: { ...settings, clockPause: { reason: "bad", eventId: "x" } } },
  ]) {
    const raw = JSON.stringify({ ...journal, ...patch });
    await fsp.writeFile(store.journalPath, raw);
    await assert.rejects(store.loadJournal(), assertRecycleError("invalid-journal"));
    assert.equal(await fsp.readFile(store.journalPath, "utf8"), raw);
  }
});

test("ManifestStore：坏设置备份拒绝符号链接并保留原件", async (t) => {
  const store = new ManifestStore(await tempDataDir(t));
  await store.ensureDirs();
  await fsp.writeFile(store.settingsPath, "broken");
  const outside = path.join(path.dirname(store.dataDir), "external");
  await fsp.writeFile(outside, "keep");
  await fsp.symlink(outside, path.join(store.dataDir, "settings.corrupt.bak"));
  await assert.rejects(store.backupCorruptSettings(), assertRecycleError("unsafe-session-path"));
  assert.equal(await fsp.readFile(store.settingsPath, "utf8"), "broken");
  assert.equal(await fsp.readFile(outside, "utf8"), "keep");
});
