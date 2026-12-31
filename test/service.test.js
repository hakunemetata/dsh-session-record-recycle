import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { SessionRecycleService } from "../lib/service.js";
import { lifecycleFromHeader } from "../lib/projection-cache.js";
import {
  addImageObject,
  addSession,
  assertRecycleError,
  createWorld,
  exists,
  imageReference,
} from "./helpers.js";

async function newWorld(t) {
  const world = await createWorld();
  t.after(() => world.cleanup());
  return world;
}

async function addPair(world, options = {}) {
  const root = await addSession(world, {
    id: "root",
    lines: options.rootLines ?? [{ type: "message", role: "user", content: "root" }],
    ...(options.root ?? {}),
  });
  const sub = await addSession(world, {
    id: "sub",
    origin: "subagent",
    parentSession: "root",
    lines: options.subLines ?? [{ type: "message", role: "user", content: "sub" }],
    ...(options.sub ?? {}),
  });
  return { root, sub };
}

function blockerCodes(preview) {
  return preview.blockers.map((blocker) => blocker.code);
}

test("preview 只计根会话 + 递归 subagent 后代，并给出可展示的计数与大小", async (t) => {
  const world = await newWorld(t);
  const { root, sub } = await addPair(world);
  const grand = await addSession(world, {
    id: "grand",
    origin: "subagent",
    parentSession: "sub",
    lines: [{ type: "message", content: "grand" }],
  });
  await addSession(world, { id: "fork", parentSession: "root" });
  await addSession(world, { id: "side", origin: "side", parentSession: "root" });

  const preview = await world.service.preview("root", { sessionLabel: "  我的会话  " });
  assert.equal(preview.rootId, "root");
  assert.equal(preview.rootLabel, "我的会话");
  assert.equal(preview.canDelete, true);
  assert.deepEqual(preview.blockers, []);
  assert.deepEqual(preview.sessionIds, ["root", "sub", "grand"]);
  assert.equal(preview.sessionCount, 3);
  assert.equal(preview.subagentCount, 2);
  assert.equal(preview.totalBytes, root.snapshot.sizeBytes + sub.snapshot.sizeBytes + grand.snapshot.sizeBytes);
  assert.match(preview.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    preview.members.map(({ sessionId, origin, isRoot }) => ({ sessionId, origin, isRoot })),
    [
      { sessionId: "root", origin: null, isRoot: true },
      { sessionId: "sub", origin: "subagent", isRoot: false },
      { sessionId: "grand", origin: "subagent", isRoot: false },
    ],
  );
  assert.equal((await world.service.state()).totalItems, 0);
  assert.equal(await exists(root.logPath), true);
});

test("preview：activeTurn、运行中的 agent、workspace 活动或活动探测失败都会阻止删除", async (t) => {
  const cases = [
    {
      name: "activeTurn",
      arrange(world) {
        world.makeLive("root", { activeTurn: true });
      },
      code: "session-active",
    },
    {
      name: "agent-running",
      arrange(world) {
        world.makeAgent("sub", { status: "running" });
      },
      code: "session-active",
    },
    {
      name: "agent-busy",
      arrange(world) {
        world.makeAgent("sub", { busy: true });
      },
      code: "session-active",
    },
    {
      name: "workspace-activity",
      arrange(world) {
        world.setWaterfall((name, payload) =>
          name === "workspace/session-activity" && payload.sessionId === "sub" ? ["busy"] : [],
        );
      },
      code: "session-active",
    },
    {
      name: "activity-check-failed",
      arrange(world) {
        world.setWaterfall(() => {
          throw new Error("activity service unavailable");
        });
      },
      code: "activity-check-failed",
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async (nested) => {
      const world = await newWorld(nested);
      await addPair(world);
      item.arrange(world);
      const preview = await world.service.preview("root");
      assert.equal(preview.canDelete, false);
      assert.ok(blockerCodes(preview).includes(item.code));
      assert.ok(preview.blockers.some((blocker) => blocker.sessionId));
    });
  }
});

test("被阻塞的预览不能移入回收站，文件、状态与调用都不变", async (t) => {
  const world = await newWorld(t);
  const { root, sub } = await addPair(world);
  world.makeLive("root", { activeTurn: true });
  const preview = await world.service.preview("root");
  await assert.rejects(
    world.service.moveToTrash("root", preview.token),
    assertRecycleError("deletion-blocked"),
  );
  assert.equal(await exists(root.logPath), true);
  assert.equal(await exists(sub.logPath), true);
  assert.equal((await world.service.state()).totalItems, 0);
  assert.equal(world.calls.some((call) => call[0] === "session.detach"), false);
});

test("preview：版本不支持、迁移中、回收站重复项、非 JSONL、越界路径、重复目录都给出具体 blocker", async (t) => {
  await t.test("unsupported-session-version", async (nested) => {
    const world = await newWorld(nested);
    await addPair(world);
    world.snapshotFor("root").header.version = 3;
    const preview = await world.service.preview("root");
    assert.ok(blockerCodes(preview).includes("unsupported-session-version"));
    assert.equal(preview.canDelete, false);
  });

  await t.test("unsupported-session-format", async (nested) => {
    const world = await newWorld(nested);
    await addPair(world);
    world.snapshotFor("root").formatStatus = "migration-required";
    assert.ok(blockerCodes(await world.service.preview("root")).includes("unsupported-session-format"));
  });

  await t.test("unsupported-backend", async (nested) => {
    const world = await newWorld(nested);
    await addPair(world);
    world.snapshotFor("root").location = { kind: "sqlite", path: "/tmp/other.sqlite" };
    assert.ok(blockerCodes(await world.service.preview("root")).includes("unsupported-backend"));
  });

  await t.test("越界会话目录", async (nested) => {
    const world = await newWorld(nested);
    await addPair(world);
    const outside = path.join(world.tempRoot, "outside", "project-a", "root");
    await fsp.mkdir(outside, { recursive: true });
    world.snapshotFor("root").location.path = path.join(outside, "session.v4.jsonl");
    assert.ok(blockerCodes(await world.service.preview("root")).includes("unsafe-session-path"));
  });

  await t.test("duplicate-session-directory", async (nested) => {
    const world = await newWorld(nested);
    await addPair(world);
    world.snapshotFor("sub").location.path = world.snapshotFor("root").location.path;
    assert.ok(
      blockerCodes(await world.service.preview("root")).includes("duplicate-session-directory"),
    );
  });

  await t.test("already-in-trash", async (nested) => {
    const world = await newWorld(nested);
    await addPair(world);
    const first = await world.service.preview("root");
    await world.service.moveToTrash("root", first.token);
    const second = await world.service.preview("root");
    assert.equal(second.canDelete, false);
    assert.ok(blockerCodes(second).includes("already-in-trash"));
  });
});

test("preview：未知会话、非法 ID、缺 persistence、根不在唯一位置时报错", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  await assert.rejects(world.service.preview("nope"), assertRecycleError("session-not-found"));
  await assert.rejects(world.service.preview("../root"), assertRecycleError("invalid-session-id"));

  world.persistence.list = async () => {
    throw new Error("list failed");
  };
  await assert.rejects(world.service.preview("root"), assertRecycleError("persistence-unavailable"));
});

test("无效 token、已过期 token 都拒绝，过期后重新 preview 可用", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  await assert.rejects(
    world.service.moveToTrash("root", "bad"),
    assertRecycleError("invalid-preview-token"),
  );
  const first = await world.service.preview("root");
  world.snapshotFor("root").eventCount += 1;
  await assert.rejects(
    world.service.moveToTrash("root", first.token),
    assertRecycleError("preview-stale"),
  );
  const second = await world.service.preview("root");
  assert.notEqual(second.token, first.token);
  const moved = await world.service.moveToTrash("root", second.token);
  assert.equal(moved.state.totalItems, 1);
});

test("移入回收站：整组文件移走、workspace 状态被捕获并移除、live 会话被 teardown", async (t) => {
  const world = await newWorld(t);
  const { root, sub } = await addPair(world);
  world.makeLive("root");
  world.makeLive("sub");
  world.makeAgent("root");
  world.makeAgent("sub");
  world.registry.addWorkspace("ws-1", ["root", "sub", "other"], {
    archived: ["root", "sub"],
    pinned: ["sub"],
  });
  world.registry.addWorkspace("ws-2", ["other", "sub"]);

  const preview = await world.service.preview("root", { sessionLabel: "名" });
  const moved = await world.service.moveToTrash("root", preview.token, { sessionLabel: "名" });
  assert.match(moved.itemId, /^r-/);
  assert.equal(moved.state.totalItems, 1);
  assert.equal(moved.state.totalSessions, 2);
  assert.equal(moved.state.trash[0].sessionCount, 2);
  assert.equal(moved.state.trash[0].rootId, "root");
  assert.deepEqual(new Set(moved.state.trash[0].sessionIds), new Set(["root", "sub"]));
  assert.deepEqual(moved.warnings, []);

  assert.equal(await exists(root.logPath), false);
  assert.equal(await exists(sub.logPath), false);
  assert.equal(await exists(root.dir), false);
  assert.equal(await exists(sub.dir), false);
  assert.equal(await exists(path.join(world.dshHome, "session-recycle", "trash", moved.itemId)), true);

  const manifest = await world.service.store.load();
  assert.equal(manifest.sessionRoot, world.sessionRoot);
  const item = manifest.items.find((candidate) => candidate.id === moved.itemId);
  assert.equal(item.workspaceState.memberships.length, 3);
  assert.deepEqual(new Set(item.workspaceState.archivedSessionIds), new Set(["root", "sub"]));
  assert.deepEqual(item.workspaceState.pinnedSessionIds, ["sub"]);

  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), false);
  assert.equal(world.registry.get("ws-2").sessionIds.includes("sub"), false);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("other"), true);
  assert.deepEqual(world.registry.archivedSessionIds, []);
  assert.deepEqual(world.registry.pinnedSessionIds, []);
  assert.equal(world.liveSessions.size, 0);
  assert.equal(world.agents.size, 0);
  // teardown 不调用 agent.cancel，避免取消动作清空已排队的 inbox 消息。
  assert.equal(world.calls.some((call) => call[0] === "agent.cancel"), false);
  assert.ok(world.calls.some((call) => call[0] === "agents.detachEntered"));
  assert.ok(world.calls.some((call) => call[0] === "sessions.flush" && call[1] === "root"));
  assert.ok(world.calls.some((call) => call[0] === "session.detach" && call[1] === "sub"));
  assert.ok(world.calls.some((call) => call[0] === "workspace.detachSession"));
  assert.ok(world.calls.some((call) => call[0] === "emit" && call[1] === "api-session/removed"));
});

test("restore：恢复原目录、恢复 workspace 成员与归档/置顶状态；新 service 读取 manifest 也能恢复", async (t) => {
  const world = await newWorld(t);
  const { root, sub } = await addPair(world);
  world.registry.addWorkspace("ws-1", ["root", "sub"], {
    archived: ["root"],
    pinned: ["sub"],
  });
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);

  const fresh = world.newService();
  assert.equal((await fresh.state()).totalItems, 1);
  const restored = await fresh.restore(moved.itemId);
  assert.deepEqual(new Set(restored.restored), new Set(["root", "sub"]));
  assert.deepEqual(restored.warnings, []);
  assert.equal((await fresh.state()).totalItems, 0);
  assert.equal(await exists(root.logPath), true);
  assert.equal(await exists(sub.logPath), true);
  assert.deepEqual(await fsp.readFile(root.logPath, "utf8"), root.text);
  assert.equal(
    await exists(path.join(world.dshHome, "session-recycle", "trash", moved.itemId)),
    false,
    "恢复后不应留下空的回收站条目目录",
  );
  assert.deepEqual(new Set(world.registry.get("ws-1").sessionIds), new Set(["root", "sub"]));
  assert.deepEqual(world.registry.archivedSessionIds, ["root"]);
  assert.deepEqual(world.registry.pinnedSessionIds, ["sub"]);
  assert.ok(world.calls.some((call) => call[0] === "workspace.attachSession"));
  assert.ok(world.calls.some((call) => call[0] === "registry.archiveSession"));
  assert.ok(world.calls.some((call) => call[0] === "registry.pinSession"));
});

test("restore 拒绝非法 ID、未知条目与已占用的原路径，并保留回收站条目", async (t) => {
  const world = await newWorld(t);
  const { root } = await addPair(world);
  await assert.rejects(world.service.restore("bad id"), assertRecycleError("invalid-trash-id"));
  await assert.rejects(
    world.service.restore("r-does-not-exist"),
    assertRecycleError("trash-item-not-found"),
  );

  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  await fsp.mkdir(root.dir, { recursive: true });
  await fsp.writeFile(root.logPath, "occupied", "utf8");
  await assert.rejects(
    world.service.restore(moved.itemId),
    assertRecycleError("restore-target-exists"),
  );
  assert.equal((await world.service.state()).totalItems, 1);
  assert.equal(await exists(path.join(world.dshHome, "session-recycle", "trash", moved.itemId)), true);
});

test("restore 拒绝已被其他项目会话使用的 ID，不移动整组中的任何成员", async (t) => {
  const world = await newWorld(t);
  const { root, sub } = await addPair(world);
  const preview = await world.service.preview("root");
  const { itemId } = await world.service.moveToTrash("root", preview.token);
  const other = await addSession(world, { id: "sub", project: "project-b" });

  await assert.rejects(world.service.restore(itemId), assertRecycleError("restore-session-id-in-use"));
  assert.equal(await exists(root.logPath), false);
  assert.equal(await exists(sub.logPath), false);
  assert.equal(await exists(other.logPath), true);
  assert.equal((await world.service.state()).totalItems, 1);
});

test("purge：删回收站目录和投影缓存，只删仅被该组引用的图片对象，共享对象保留", async (t) => {
  const world = await newWorld(t);
  const exclusive = await addImageObject(world, "exclusive-image");
  const shared = await addImageObject(world, "shared-image");
  const unused = await addImageObject(world, "unused-image");
  const root = await addSession(world, {
    id: "root",
    lines: [imageReference(exclusive.hash), imageReference(shared.hash)],
  });
  const sub = await addSession(world, {
    id: "sub",
    origin: "subagent",
    parentSession: "root",
    lines: [imageReference(shared.hash)],
  });
  const other = await addSession(world, {
    id: "other",
    lines: [imageReference(shared.hash)],
  });
  const cacheDir = path.join(world.dshHome, "storages", "session_projcache", "sessions");
  await fsp.mkdir(cacheDir, { recursive: true });
  for (const id of ["root", "sub", "other"]) {
    await fsp.writeFile(path.join(cacheDir, `${id}.json`), "{}", "utf8");
  }

  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const early = await world.service.purge(moved.itemId);
  assert.equal(early.cleanupPending, true);
  assert.equal(early.removedImageCount, 0);
  assert.equal(early.skippedImageCount, 0);
  assert.equal((await world.service.state()).totalItems, 0);
  const result = await world.service.waitForPendingCleanup();
  assert.equal(result.removedImageCount, 1);
  assert.equal(result.skippedImageCount, 1);
  assert.deepEqual(result.warnings, []);
  assert.equal(await exists(exclusive.objectPath), false);
  assert.equal(await exists(shared.objectPath), true);
  assert.equal(await exists(unused.objectPath), true);
  assert.equal(await exists(path.join(cacheDir, "root.json")), false);
  assert.equal(await exists(path.join(cacheDir, "sub.json")), false);
  assert.equal(await exists(path.join(cacheDir, "other.json")), true);
  assert.equal(await exists(root.dir), false);
  assert.equal(await exists(sub.dir), false);
  assert.equal(await exists(other.dir), true);
});

test("purge：manifest 提交后立即返回，慢的全量引用扫描在后台继续完成", async (t) => {
  const world = await newWorld(t);
  const image = await addImageObject(world, "async-purge-image");
  await addPair(world, { rootLines: [imageReference(image.hash)] });
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);

  let releaseScan;
  const scanGate = new Promise((resolve) => { releaseScan = resolve; });
  const realRescan = world.service._rescanForRetainedImages.bind(world.service);
  let scanFinished = false;
  world.service._rescanForRetainedImages = async (excludeItemId) => {
    await scanGate;
    const retained = await realRescan(excludeItemId);
    scanFinished = true;
    return retained;
  };

  const early = await world.service.purge(moved.itemId);
  try {
    assert.equal(early.cleanupPending, true);
    assert.equal(early.state.totalItems, 0);
    assert.deepEqual(early.state.cleanup, { status: "running", pendingCount: 1 });
    assert.deepEqual((await world.service.state()).cleanup, { status: "running", pendingCount: 1 });
    assert.equal(scanFinished, false);
    assert.equal(await exists(image.objectPath), true);
  } finally {
    releaseScan();
  }
  const finished = await world.service.waitForPendingCleanup();
  assert.equal(scanFinished, true);
  assert.equal(finished.removedImageCount, 1);
  assert.equal(finished.warnings.length, 0);
  assert.equal(await exists(image.objectPath), false);
  assert.deepEqual((await world.service.state()).cleanup, { status: "complete" });
});

test("purge：manifest 写入失败时报告结果待确认，重启后续完隐藏与清理", async (t) => {
  const world = await newWorld(t);
  const { root } = await addPair(world);
  const preview = await world.service.preview("root");
  const { itemId } = await world.service.moveToTrash("root", preview.token);
  const { store } = world.service;
  const save = store.save.bind(store);
  store.save = async () => { throw new Error("manifest write failed"); };
  await assert.rejects(world.service.purge(itemId), assertRecycleError("purge-outcome-unknown"));
  assert.equal(await exists(path.join(store.trashDir, itemId)), true);
  assert.equal((await store.load()).items[0].id, itemId);
  const journal = await store.loadJournal();
  assert.equal(journal.version, 3);
  assert.equal(journal.kind, "purge-batch");
  assert.equal(journal.phase, "ready");
  assert.equal((await store.loadPurgeQueue()).entries.length, 1);

  store.save = save;
  const fresh = world.newService();
  const state = await fresh.state();
  assert.equal(state.totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  await fresh.waitForPendingCleanup();
  assert.equal(await exists(path.join(store.trashDir, itemId)), false);
  assert.equal(await exists(root.dir), false);
  assert.deepEqual((await fresh.state()).cleanup, { status: "complete" });
});

test("purge：扫描不到附件时也能删除，且不会碰无关图片对象", async (t) => {
  const world = await newWorld(t);
  const unused = await addImageObject(world, "keep-me");
  const { root } = await addPair(world);
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const result = await world.service.purge(moved.itemId);
  assert.equal(result.removedImageCount, 0);
  assert.equal(result.skippedImageCount, 0);
  assert.deepEqual(result.warnings, []);
  assert.equal(await exists(unused.objectPath), true);
  assert.equal(await exists(root.dir), false);
  await world.service.waitForPendingCleanup();
  assert.equal(await exists(path.join(world.service.store.trashDir, moved.itemId)), false);
});

test("purge：回收站日志损坏时先隐藏，后台保留图片并记录重试", async (t) => {
  const world = await newWorld(t);
  const image = await addImageObject(world, "candidate");
  const { root } = await addPair(world, { rootLines: [imageReference(image.hash)] });
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const manifest = await world.service.store.load();
  const item = manifest.items[0];
  const original = path.join(
    world.dshHome,
    "session-recycle",
    "trash",
    moved.itemId,
    item.members.find((member) => member.sessionId === "root").relative,
    "session.v4.jsonl",
  );
  await fsp.writeFile(original, "{not-json\n", "utf8");
  const early = await world.service.purge(moved.itemId);
  assert.equal(early.state.totalItems, 0);
  const result = await world.service.waitForPendingCleanup();
  assert.ok(result.warnings.some((warning) => warning.startsWith("attachment-reference-scan-failed:")));
  assert.equal((await world.service.state()).totalItems, 0);
  const queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  assert.equal(queue.entries[0].stage, "pending-dir");
  assert.equal(queue.entries[0].attempts, 1);
  assert.equal(await exists(path.join(world.service.store.trashDir, moved.itemId)), true);
  assert.equal(await exists(image.objectPath), true);
  assert.equal(await exists(root.dir), false);
});

test("purge：仍在其他会话或 storages JSON 中出现的图片哈希不会被删", async (t) => {
  const world = await newWorld(t);
  const retainedByStorage = await addImageObject(world, "storage-retained");
  const exclusive = await addImageObject(world, "will-be-deleted");
  await addSession(world, {
    id: "root",
    lines: [imageReference(retainedByStorage.hash), imageReference(exclusive.hash)],
  });
  const storageDir = path.join(world.dshHome, "storages", "cache");
  await fsp.mkdir(storageDir, { recursive: true });
  await fsp.writeFile(
    path.join(storageDir, "index.json"),
    JSON.stringify({ cachedId: retainedByStorage.hash }),
    "utf8",
  );

  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const early = await world.service.purge(moved.itemId);
  assert.equal(early.state.totalItems, 0);
  const result = await world.service.waitForPendingCleanup();
  assert.equal(result.removedImageCount, 1);
  assert.equal(await exists(retainedByStorage.objectPath), true);
  assert.equal(await exists(exclusive.objectPath), false);
});

test("purge：其他会话日志读取失败时已提交的删除仍完成，但图片保留并记录清理警告", async (t) => {
  const world = await newWorld(t);
  const image = await addImageObject(world, "candidate-image");
  const { root } = await addPair(world, { rootLines: [imageReference(image.hash)] });
  const broken = await addSession(world, {
    id: "broken",
    lines: [{ type: "message", content: "ok" }],
  });
  const cacheDir = path.join(world.dshHome, "storages", "session_projcache", "sessions");
  await fsp.mkdir(cacheDir, { recursive: true });
  await fsp.writeFile(path.join(cacheDir, "root.json"), "{}", "utf8");

  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  await fsp.writeFile(broken.logPath, "{broken\n", "utf8");
  const early = await world.service.purge(moved.itemId);
  assert.equal(early.state.totalItems, 0);
  assert.equal(await exists(root.dir), false);
  const result = await world.service.waitForPendingCleanup();
  assert.equal(result.removedImageCount, 0);
  assert.equal(result.warnings.some((warning) =>
    warning.startsWith("attachment-final-rescan-failed:")), true);
  assert.equal(await exists(image.objectPath), true);
  assert.equal(await exists(broken.logPath), true);
  assert.equal(await exists(path.join(cacheDir, "root.json")), false);
  assert.equal(await exists(journalPath(world)), false);
});

test("workspaceRegistry 不可用时，即使 preview 可删，也必须在任何文件移动前拒绝", async (t) => {
  const world = await newWorld(t);
  const { root } = await addPair(world);
  const preview = await world.service.preview("root");
  world.ctx.workspaceRegistry = undefined;
  await assert.rejects(
    world.service.moveToTrash("root", preview.token),
    assertRecycleError("workspace-registry-unavailable"),
  );
  assert.equal(await exists(root.logPath), true);
  assert.equal((await world.service.state()).totalItems, 0);
});

test("操作串行：同一 token 并发确认只能成功一次，第二次因已在回收站被拒", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  const preview = await world.service.preview("root");
  const results = await Promise.allSettled([
    world.service.moveToTrash("root", preview.token),
    world.service.moveToTrash("root", preview.token),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.equal(rejected.reason.code, "deletion-blocked");
  assert.equal((await world.service.state()).totalItems, 1);
});

test("workspace 清理失败只产生 warning，但会话仍成功移入回收站且状态可恢复", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  const ws = world.registry.addWorkspace("ws-fail", ["root"], { archived: ["root"] });
  ws.detachSession = async () => {
    throw new Error("detach failed");
  };
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  assert.ok(moved.warnings.some((warning) => warning.includes("workspace-detach-failed")));
  assert.equal(moved.state.totalItems, 1);
  assert.equal(ws.sessionIds.includes("root"), true);
});

test("Cordis 式 context 仅允许经 ctx.get 访问服务时，preview 与 move 仍可正常完成", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  const services = {
    sessions: world.ctx.sessions,
    agents: world.ctx.agents,
    sessionPersistence: world.ctx.sessionPersistence,
    workspaceRegistry: world.ctx.workspaceRegistry,
  };
  world.ctx.get = (name) => services[name];
  for (const name of Object.keys(services)) {
    Object.defineProperty(world.ctx, name, {
      configurable: true,
      get() {
        throw new Error(`service ${name} must be accessed through ctx.get`);
      },
    });
  }

  const service = world.newService();
  const preview = await service.preview("root");
  assert.equal(preview.canDelete, true);
  assert.deepEqual(preview.blockers, []);
  const moved = await service.moveToTrash("root", preview.token);
  assert.equal(moved.state.totalItems, 1);
  assert.equal(await exists(world.sessionRoot), true);
});

test("activity-check-failed 保留诊断细节，不让底层错误静默消失", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  const sessions = world.ctx.sessions;
  sessions.get = () => {
    throw new Error("simulated sessions access error");
  };
  const preview = await world.service.preview("root");
  assert.equal(preview.canDelete, false);
  const blocker = preview.blockers.find((candidate) => candidate.code === "activity-check-failed");
  assert.ok(blocker);
  assert.match(blocker.detail, /simulated sessions access error/);
});

function crashAfter(world, stepName) {
  let fired = false;
  return new SessionRecycleService(world.ctx, {
    ...world.serviceOptions,
    async onStep(name) {
      if (!fired && name === stepName) {
        fired = true;
        const error = new Error(`simulated crash at ${name}`);
        error.simulatedCrash = true;
        throw error;
      }
    },
  });
}

function journalPath(world) {
  return path.join(world.dshHome, "session-recycle", "journal.json");
}

test("崩溃恢复：move 在部分 rename 后崩溃，新 service 自动回滚并清理 journal", async (t) => {
  const world = await newWorld(t);
  const { root, sub } = await addPair(world);
  const preview = await world.service.preview("root");
  const crashing = crashAfter(world, "move-after-rename");
  await assert.rejects(
    crashing.moveToTrash("root", preview.token),
    (error) => error.simulatedCrash === true,
  );

  assert.equal(await exists(journalPath(world)), true);
  assert.equal(await exists(root.dir), false);
  assert.equal(await exists(sub.dir), true);

  const fresh = world.newService();
  const state = await fresh.state();
  assert.equal(state.totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(await exists(root.logPath), true);
  assert.equal(await exists(sub.logPath), true);
  assert.equal((await fresh.preview("root")).canDelete, true);
});

test("崩溃恢复：move 在 manifest 提交后崩溃，新 service 收尾 workspace 清理且条目仍在回收站", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  world.registry.addWorkspace("ws-1", ["root", "sub"]);
  const preview = await world.service.preview("root");
  const crashing = crashAfter(world, "move-after-commit");
  await assert.rejects(
    crashing.moveToTrash("root", preview.token),
    (error) => error.simulatedCrash === true,
  );

  assert.equal(await exists(journalPath(world)), true);
  // onStep 在 manifest 落盘后抛出：manifest 已有条目，但 workspace 成员还在。
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), true);

  const fresh = world.newService();
  const state = await fresh.state();
  assert.equal(state.totalItems, 1);
  assert.equal(state.totalSessions, 2);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), false);
});

test("崩溃恢复：move 在 workspace 清理后、journal 清除前崩溃，新 service 直接收尾", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  world.registry.addWorkspace("ws-1", ["root", "sub"]);
  const preview = await world.service.preview("root");
  const crashing = crashAfter(world, "move-after-workspaces");
  await assert.rejects(
    crashing.moveToTrash("root", preview.token),
    (error) => error.simulatedCrash === true,
  );

  assert.equal(await exists(journalPath(world)), true);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), false);
  const fresh = world.newService();
  assert.equal((await fresh.state()).totalItems, 1);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), false);
});

test("崩溃恢复：restore 在部分 rename 后崩溃，新 service 把已迁出的目录放回回收站", async (t) => {
  const world = await newWorld(t);
  const { root, sub } = await addPair(world);
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const crashing = crashAfter(world, "restore-after-rename");
  await assert.rejects(crashing.restore(moved.itemId), (error) => error.simulatedCrash === true);

  assert.equal(await exists(journalPath(world)), true);
  assert.equal(await exists(root.logPath), true);
  assert.equal(await exists(sub.logPath), false);

  const fresh = world.newService();
  const state = await fresh.state();
  assert.equal(state.totalItems, 1);
  assert.equal(state.totalSessions, 2);
  assert.equal(await exists(root.logPath), false);
  assert.equal(await exists(sub.logPath), false);
  assert.equal(await exists(journalPath(world)), false);
  const restored = await fresh.restore(moved.itemId);
  assert.equal(restored.state.totalItems, 0);
  assert.equal(await exists(root.logPath), true);
  assert.equal(await exists(sub.logPath), true);
});

test("崩溃恢复：restore 在 manifest 提交后崩溃，新 service 重新挂回 workspace 并清空回收站", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  world.registry.addWorkspace("ws-1", ["root", "sub"]);
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const crashing = crashAfter(world, "restore-after-commit");
  await assert.rejects(crashing.restore(moved.itemId), (error) => error.simulatedCrash === true);
  assert.equal(await exists(journalPath(world)), true);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), false);

  const state = await world.newService().state();
  assert.equal(state.totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), true);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("sub"), true);
});

test("崩溃恢复：restore 在 workspace 恢复后、journal 清除前崩溃，新 service 直接收尾", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  world.registry.addWorkspace("ws-1", ["root", "sub"]);
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const crashing = crashAfter(world, "restore-after-workspaces");
  await assert.rejects(
    crashing.restore(moved.itemId),
    (error) => error.simulatedCrash === true,
  );

  assert.equal(await exists(journalPath(world)), true);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), true);
  const state = await world.newService().state();
  assert.equal(state.totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), true);
});

test("崩溃恢复：purge 队列提交后 manifest 提交前崩溃，新 service 完成隐藏与清理", async (t) => {
  const world = await newWorld(t);
  const image = await addImageObject(world, "purge-crash-image");
  await addPair(world, { rootLines: [imageReference(image.hash)] });
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const crashing = crashAfter(world, "purge-batch-after-queue");
  await assert.rejects(crashing.purge(moved.itemId), (error) => error.simulatedCrash === true);
  assert.equal(await exists(journalPath(world)), true);
  const journal = await crashing.store.loadJournal();
  assert.equal(journal.version, 3);
  assert.equal(journal.kind, "purge-batch");
  assert.equal(journal.phase, "ready");
  assert.equal((await crashing.store.load()).items.length, 1);
  assert.equal((await crashing.store.loadPurgeQueue()).entries.length, 1);
  assert.equal(await exists(image.objectPath), true);

  const fresh = world.newService();
  const state = await fresh.state();
  assert.equal(state.totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  await fresh.waitForPendingCleanup();
  assert.equal(await exists(path.join(world.service.store.trashDir, moved.itemId)), false);
  assert.equal(await exists(image.objectPath), false);
});

test("崩溃恢复：purge 在 manifest 提交后崩溃，新 service 完成图片清理", async (t) => {
  const world = await newWorld(t);
  const image = await addImageObject(world, "purge-crash-after-commit");
  await addPair(world, { rootLines: [imageReference(image.hash)] });
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const crashing = crashAfter(world, "purge-batch-after-manifest");
  await assert.rejects(crashing.purge(moved.itemId), (error) => error.simulatedCrash === true);
  assert.equal(await exists(journalPath(world)), true);
  assert.equal(await world.service.store.load().then((manifest) => manifest.items.length), 0);
  assert.equal(await exists(image.objectPath), true);

  const fresh = world.newService();
  const state = await fresh.state();
  assert.equal(state.totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  await fresh.waitForPendingCleanup();
  assert.equal(await exists(image.objectPath), false);

  await world.projectionTable.put("root", {
    identity: lifecycleFromHeader(world.snapshotFor("root").header),
  });
  assert.equal(world.projectionRows.has("root"), false);
});

test("没有 activity waterfall 时 fail closed，不把缺失的活动探测当成空闲", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  world.ctx.waterfall = undefined;
  const preview = await world.service.preview("root");
  assert.equal(preview.canDelete, false);
  assert.ok(preview.blockers.some((blocker) =>
    blocker.code === "activity-check-failed" &&
    blocker.detail.includes("workspace/session-activity: unavailable")));
});

test("预览通过后活动在 move 期间开始：teardown 前重新检查并拒绝，不取消或移除会话", async (t) => {
  const world = await newWorld(t);
  const { root } = await addPair(world);
  world.makeLive("root");
  world.makeAgent("root");
  const preview = await world.service.preview("root");
  assert.equal(preview.canDelete, true);

  let probes = 0;
  world.setWaterfall((name) => {
    if (name !== "workspace/session-activity") return [];
    probes += 1;
    return probes >= 3 ? ["busy"] : [];
  });

  // move 的 _buildPlan 还会探测 root、sub 两次并通过；第 3 次是
  // _teardownLive 在 flush 前的重新检查，此时活动已经开始。
  await assert.rejects(
    world.service.moveToTrash("root", preview.token),
    assertRecycleError("session-active"),
  );
  assert.equal(probes, 3);
  assert.equal(world.calls.some((call) => call[0] === "agent.whenIdle"), false);
  assert.equal(world.calls.some((call) => call[0] === "agent.cancel"), false);
  assert.equal(world.calls.some((call) => call[0] === "session.detach"), false);
  assert.equal(world.liveSessions.has("root"), true);
  assert.equal(await exists(root.logPath), true);
  assert.equal((await world.service.state()).totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  assert.deepEqual(await fsp.readdir(world.service.store.trashDir), []);
});

test("flush 期间活动开始：flush 后再检查一次并在 detach 前拒绝", async (t) => {
  const world = await newWorld(t);
  const { root } = await addPair(world);
  world.makeLive("root");
  world.makeAgent("root");
  const preview = await world.service.preview("root");
  assert.equal(preview.canDelete, true);

  let probes = 0;
  world.setWaterfall((name) => {
    if (name !== "workspace/session-activity") return [];
    probes += 1;
    return probes >= 4 ? ["busy"] : [];
  });

  await assert.rejects(
    world.service.moveToTrash("root", preview.token),
    assertRecycleError("session-active"),
  );
  assert.equal(probes, 4);
  assert.equal(world.calls.filter((call) => call[0] === "sessions.flush").length, 1);
  assert.equal(world.calls.some((call) => call[0] === "session.detach"), false);
  assert.equal(world.calls.some((call) => call[0] === "agents.detachEntered"), false);
  assert.equal(world.liveSessions.has("root"), true);
  assert.equal(await exists(root.logPath), true);
  assert.equal((await world.service.state()).totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
});

test("purge：投影缓存 tombstone 阻止迟到的 checkpoint 写入，其他会话仍可写", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  const rootIdentity = lifecycleFromHeader(world.snapshotFor("root").header);
  const subIdentity = lifecycleFromHeader(world.snapshotFor("sub").header);
  await world.projectionTable.put("root", { identity: rootIdentity, checkpoint: 1 });
  await world.projectionTable.put("sub", { identity: subIdentity, checkpoint: 1 });

  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const early = await world.service.purge(moved.itemId);
  assert.equal(early.cleanupPending, true);
  const result = await world.service.waitForPendingCleanup();
  assert.deepEqual(result.warnings, []);
  assert.equal(world.projectionRows.has("root"), false);
  assert.equal(world.projectionRows.has("sub"), false);

  await world.projectionTable.put("root", { identity: rootIdentity, checkpoint: 2 });
  await world.projectionTable.put("sub", { identity: subIdentity, checkpoint: 2 });
  assert.equal(world.projectionRows.has("root"), false);
  assert.equal(world.projectionRows.has("sub"), false);
  await world.projectionTable.put("other", { identity: rootIdentity, untouched: true });
  assert.equal(world.projectionRows.has("other"), true);
});

test("purge：投影缓存不可用时先拒绝，不删文件也不清 journal", async (t) => {
  const world = await newWorld(t);
  await addPair(world);
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const unavailable = world.ctx.sessionProjectionCache;
  delete world.ctx.sessionProjectionCache;
  await assert.rejects(
    world.service.purge(moved.itemId),
    assertRecycleError("projection-cache-protection-unavailable"),
  );
  assert.equal(await exists(journalPath(world)), false);
  assert.equal((await world.service.state()).totalItems, 1);
  assert.equal(await exists(path.join(world.dshHome, "session-recycle", "trash", moved.itemId)), true);

  world.ctx.sessionProjectionCache = unavailable;
  assert.equal((await world.service.purge(moved.itemId)).state.totalItems, 0);
  await world.service.waitForPendingCleanup();
});

test("清理重试：后台警告写入持久队列，未到期不执行，到期重试成功后删图并出队", async (t) => {
  const world = await newWorld(t);
  const image = await addImageObject(world, "retryable-picture");
  await addPair(world, { rootLines: [imageReference(image.hash)] });
  const broken = await addSession(world, {
    id: "broken",
    lines: [{ type: "message", content: "ok" }],
  });
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  await fsp.writeFile(broken.logPath, "{broken\n", "utf8");

  await world.service.purge(moved.itemId);
  const first = await world.service.waitForPendingCleanup();
  assert.ok(first.warnings.some((warning) => warning.startsWith("attachment-final-rescan-failed:")));
  let queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  let entry = queue.entries[0];
  assert.equal(entry.stage, "pending-cleanup");
  assert.equal(entry.item.id, moved.itemId);
  assert.deepEqual(entry.candidates, [image.hash]);
  assert.equal(entry.attempts, 1);
  assert.deepEqual(entry.lastWarnings, first.warnings);
  assert.equal(Date.parse(entry.nextRetryAt) > Date.now(), true);
  assert.deepEqual((await world.newService().state()).cleanup, {
    status: "retry-pending", pendingCount: 1, nextRetryAt: entry.nextRetryAt,
  });
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(await exists(image.objectPath), true);

  await world.service.retryCleanupBacklog(Date.parse(entry.nextRetryAt) - 1);
  queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries[0].attempts, 1);
  assert.equal(await exists(image.objectPath), true);

  await world.service.retryCleanupBacklog(Date.parse(entry.nextRetryAt));
  queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  assert.equal(queue.entries[0].attempts, 2);
  assert.equal(Date.parse(queue.entries[0].nextRetryAt) > Date.parse(entry.nextRetryAt), true);
  assert.equal(await exists(image.objectPath), true);

  await fsp.writeFile(broken.logPath, `${JSON.stringify({ type: "message", content: "fixed" })}\n`, "utf8");
  await world.service.retryCleanupBacklog(Date.parse(queue.entries[0].nextRetryAt));
  assert.deepEqual((await world.service.store.loadPurgeQueue()).entries, []);
  assert.equal(await exists(image.objectPath), false);
  assert.equal(world.service.lastPurgeCleanup.removedImageCount, 1);
  assert.deepEqual(world.service.lastPurgeCleanup.warnings, []);
  assert.deepEqual((await world.service.state()).cleanup, { status: "complete" });
});

test("清理重试：后台扫描抛异常也写入队列，后续重试可成功", async (t) => {
  const world = await newWorld(t);
  const image = await addImageObject(world, "retry-after-throw");
  await addPair(world, { rootLines: [imageReference(image.hash)] });
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const original = world.service._rescanForRetainedImages.bind(world.service);
  let shouldThrow = true;
  world.service._rescanForRetainedImages = async (...args) => {
    if (shouldThrow) {
      shouldThrow = false;
      throw new Error("simulated-background-cleanup-error");
    }
    return original(...args);
  };

  const early = await world.service.purge(moved.itemId);
  assert.equal(early.cleanupPending, true);
  const first = await world.service.waitForPendingCleanup();
  assert.equal(first.warnings[0].startsWith("attachment-final-rescan-failed:"), true);
  let queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  assert.equal(queue.entries[0].attempts, 1);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(await exists(image.objectPath), true);

  await world.service.retryCleanupBacklog(Date.parse(queue.entries[0].nextRetryAt));
  queue = await world.service.store.loadPurgeQueue();
  assert.deepEqual(queue.entries, []);
  assert.equal(await exists(image.objectPath), false);
});

test("自动重试：startCleanupRetries 启动时立即处理到期队列，stop 释放定时器", async (t) => {
  const world = await newWorld(t);
  const image = await addImageObject(world, "auto-retry-image");
  await addPair(world, { rootLines: [imageReference(image.hash)] });
  const broken = await addSession(world, {
    id: "broken",
    lines: [{ type: "message", content: "ok" }],
  });
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  await fsp.writeFile(broken.logPath, "{broken\n", "utf8");
  await world.service.purge(moved.itemId);
  await world.service.waitForPendingCleanup();

  const queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  queue.entries[0].nextRetryAt = new Date(Date.now() - 1000).toISOString();
  await world.service.store.savePurgeQueue(queue);
  await fsp.writeFile(broken.logPath, `${JSON.stringify({ type: "message", content: "fixed" })}\n`, "utf8");

  await world.service.dispose();
  const fresh = world.newService();
  fresh.cleanupRetryTickMs = 3_600_000;
  fresh.startCleanupRetries();
  try {
    const timer = fresh.cleanupRetryTimer;
    fresh.startCleanupRetries();
    assert.equal(fresh.cleanupRetryTimer, timer);
    await fresh.waitForPendingCleanup();
    assert.deepEqual((await fresh.store.loadPurgeQueue()).entries, []);
    assert.equal(await exists(image.objectPath), false);
    assert.equal(fresh.lastPurgeCleanup.removedImageCount, 1);
    assert.notEqual(fresh.cleanupRetryTimer, null);
  } finally {
    fresh.stopCleanupRetries();
  }
  assert.equal(fresh.cleanupRetryTimer, null);
});

test("卸载默认保留：不再暴露 startUninstallWipe，卸载事件不会清空回收站", async (t) => {
  const world = await newWorld(t);
  const image = await addImageObject(world, "uninstall-must-preserve-image");
  const root = await addSession(world, {
    id: "root",
    lines: [imageReference(image.hash)],
  });
  const second = await addSession(world, { id: "second" });
  for (const id of ["root", "second"]) {
    const preview = await world.service.preview(id);
    await world.service.moveToTrash(id, preview.token);
  }
  assert.equal((await world.service.state()).totalItems, 2);

  assert.equal(typeof world.service.startUninstallWipe, "undefined");
  assert.equal((await world.service.state()).totalItems, 2);
  assert.equal(await exists(root.dir), false);
  assert.equal(await exists(second.dir), false);
  for (const item of world.service.manifest.items) {
    assert.equal(await exists(path.join(world.service.store.trashDir, item.id)), true);
  }
  assert.equal(await exists(image.objectPath), true);
});
