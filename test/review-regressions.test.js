import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { SUPPORTED_DSH_VERSIONS } from "../scripts/dsh-compat-smoke.mjs";
import {
  beginProjectionCacheDeletion,
  lifecycleFromHeader,
  pruneProjectionCacheGuards,
} from "../lib/projection-cache.js";
import { SessionRecycleService } from "../lib/service.js";
import { addImageObject, addSession, assertRecycleError, createWorld, exists, imageReference } from "./helpers.js";

async function moveOne(world, options = {}) {
  await addSession(world, {
    id: "root",
    lines: [{ type: "message", role: "user", content: "root" }],
    ...options,
  });
  const preview = await world.service.preview("root", { sessionLabel: "root" });
  assert.equal(preview.canDelete, true);
  return world.service.moveToTrash("root", preview.token, { sessionLabel: "root" });
}

function crashAfter(world, stepName) {
  return new SessionRecycleService(world.ctx, {
    ...world.serviceOptions,
    async onStep(name) {
      if (name === stepName) {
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

test("restore：清单丢失时保留未恢复的成员和 journal", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const child = await addSession(world, {
    id: "child", parentSession: "root", origin: "subagent",
    lines: [{ type: "message", content: "child" }],
  });
  const moved = await moveOne(world);
  const crashing = crashAfter(world, "restore-after-rename");
  await assert.rejects(crashing.restore(moved.itemId), (error) => error.simulatedCrash === true);
  const { store } = crashing;
  const heldLog = path.join(store.trashDir, moved.itemId, "project-a", "child", "session.v4.jsonl");
  const manifestBackup = store.manifestPath + ".backup";
  await fsp.rename(store.manifestPath, manifestBackup);

  const fresh = world.newService();
  const result = await fresh.state().catch((error) => error);
  assert.equal(await fsp.readFile(heldLog, "utf8"), child.text);
  assert.equal(await exists(child.logPath), false);
  assert.equal(await exists(journalPath(world)), true);
  assertRecycleError("journal-recovery-ambiguous")(result);

  await fsp.rename(manifestBackup, store.manifestPath);
  assert.equal((await fresh.state()).totalItems, 1);
  await fresh.restore(moved.itemId);
  assert.equal(await fsp.readFile(child.logPath, "utf8"), child.text);
});

test("restore：清单已提交但仍有成员留在回收站时停止恢复收尾", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);
  const crashing = crashAfter(world, "restore-after-commit");
  await assert.rejects(crashing.restore(moved.itemId), (error) => error.simulatedCrash === true);
  const liveDir = path.join(world.sessionRoot, "project-a", "root");
  const heldDir = path.join(crashing.store.trashDir, moved.itemId, "project-a", "root");
  await fsp.rename(liveDir, heldDir);

  const result = await world.newService().state().catch((error) => error);
  assert.equal(await exists(path.join(heldDir, "session.v4.jsonl")), true);
  assert.equal(await exists(journalPath(world)), true);
  assertRecycleError("journal-recovery-ambiguous")(result);
});

test("restore：只移除空目录，保留收尾时发现的额外文件", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);
  const itemDir = path.join(world.service.store.trashDir, moved.itemId);
  const extra = path.join(itemDir, "project-a", "retained.jsonl");
  await fsp.writeFile(extra, "retained");
  const restored = await world.service.restore(moved.itemId);

  assert.deepEqual(restored.restored, ["root"]);
  assert.equal(await fsp.readFile(extra, "utf8"), "retained");
  assert.equal(restored.warnings.some((warning) => warning.startsWith("trash-cleanup-failed:")), true);
});

test("purge：journal 写入失败后，state() 不会在内存里继续完成删除", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);
  const saveJournal = world.service.store.saveJournal;
  world.service.store.saveJournal = async () => {
    throw new Error("simulated-save-journal-failure");
  };

  await assert.rejects(world.service.purge(moved.itemId), /simulated-save-journal-failure/);
  world.service.store.saveJournal = saveJournal;

  assert.equal((await world.service.state()).totalItems, 1);
  assert.equal(await exists(path.join(world.sessionRoot, "project-a", "root")), false);
  const restored = await world.service.restore(moved.itemId);
  assert.deepEqual(restored.restored, ["root"]);
  assert.equal(await exists(path.join(world.sessionRoot, "project-a", "root", "session.v4.jsonl")), true);
});

test("restore：根目录里的父目录被换成 symlink 时拒绝恢复，不向外写文件", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);

  const projectDir = path.join(world.sessionRoot, "project-a");
  const outside = path.join(world.tempRoot, "outside");
  await fsp.rm(projectDir, { recursive: true, force: true });
  await fsp.mkdir(outside, { recursive: true });
  await fsp.symlink(outside, projectDir, "dir");

  await assert.rejects(world.service.restore(moved.itemId), assertRecycleError("unsafe-session-path"));
  assert.equal(await exists(path.join(outside, "root")), false);
  assert.equal((await world.service.state()).totalItems, 1);
});

test("崩溃恢复：purge 重扫搬迁后的会话目录，保留仍使用的图片", async (t) => {
  const world = await createWorld({ serviceOptions: { sessionRoot: undefined } });
  t.after(() => world.cleanup());
  const image = await addImageObject(world);
  const lines = [imageReference(image.hash)];
  const moved = await moveOne(world, { lines });
  const crashing = crashAfter(world, "purge-batch-after-manifest");
  await assert.rejects(crashing.purge(moved.itemId), (error) => error.simulatedCrash === true);

  world.snapshots.length = 0;
  world.sessionRoot = path.join(world.tempRoot, "current-sessions");
  await addSession(world, { id: "retained", lines });
  const fresh = world.newService();
  assert.equal((await fresh.state()).totalItems, 0);
  await fresh.waitForPendingCleanup();
  assert.equal(await exists(image.objectPath), true);
  assert.equal(await exists(journalPath(world)), false);
  assert.deepEqual(fresh.lastPurgeCleanup.warnings, []);
});

test("崩溃恢复：未提交的 move 不向已替换为链接的父目录回滚", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  world.service = crashAfter(world, "move-after-rename");
  await assert.rejects(moveOne(world), (error) => error.simulatedCrash === true);
  const project = path.join(world.sessionRoot, "project-a");
  const outside = path.join(world.tempRoot, "outside");
  await fsp.rename(project, outside);
  await fsp.symlink(outside, project, "dir");
  await assert.rejects(world.newService().state(), assertRecycleError("unsafe-session-path"));
  assert.equal(await exists(path.join(outside, "root")), false);
  assert.equal(await exists(journalPath(world)), true);
});

test("崩溃恢复：move 已回滚且空条目目录已移除，只剩 journal 时可收尾", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  world.service.onStep = (step) => {
    if (step === "move-after-rename") throw new Error("trigger rollback");
  };
  world.service.store.clearJournal = async () => { throw new Error("interrupted"); };
  await assert.rejects(moveOne(world), assertRecycleError("move-rollback-incomplete"));
  const journal = await world.service.store.loadJournal();
  assert.equal(await exists(path.join(world.service.store.trashDir, journal.item.id)), false);
  const original = path.join(world.sessionRoot, "project-a", "root");
  await fsp.rename(original, original + "-aside");
  await assert.rejects(world.newService().state(), assertRecycleError("journal-recovery-ambiguous"));
  assert.equal(await exists(journalPath(world)), true);
  await fsp.rename(original + "-aside", original);
  assert.equal((await world.newService().state()).totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(await exists(path.join(original, "session.v4.jsonl")), true);
});

test("workspace：属性和方法均支持 Set，未知类型拒绝移动", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  world.registry.addWorkspace("ws", ["root"], { archived: ["root"], pinned: ["root"] });
  Object.defineProperties(world.registry, {
    archivedSessionIds: { get: () => world.registry._archived },
    pinnedSessionIds: { value: () => world.registry._pinned, writable: true },
  });
  const moved = await moveOne(world);
  assert.equal(world.registry._archived.size, 0);
  assert.equal(world.registry._pinned.size, 0);
  world.registry.get = undefined;
  await world.service.restore(moved.itemId);
  assert.deepEqual(world.registry.list()[0].sessionIds, ["root"]);
  assert.deepEqual([...world.registry._archived], ["root"]);
  assert.deepEqual([...world.registry._pinned], ["root"]);
  world.registry.pinnedSessionIds = {};
  const plan = await world.service.preview("root");
  await assert.rejects(world.service.moveToTrash("root", plan.token),
    assertRecycleError("workspace-state-unavailable"));
  assert.equal((await world.service.state()).totalItems, 0);
});

test("restore：DSH 会话根目录搬迁后，新 service 不沿用 manifest 里的旧 root", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);

  const oldRoot = world.sessionRoot;
  const newRoot = path.join(world.tempRoot, "moved-sessions");
  await fsp.rename(oldRoot, newRoot);
  for (const snapshot of world.snapshots) {
    snapshot.location.path = path.join(newRoot, path.relative(oldRoot, snapshot.location.path));
  }
  world.persistence.root = newRoot;
  const service = new SessionRecycleService(world.ctx, {
    ...world.serviceOptions,
    sessionRoot: undefined,
  });

  await service.restore(moved.itemId);
  assert.equal(await exists(path.join(newRoot, "project-a", "root", "session.v4.jsonl")), true);
  assert.equal(await exists(path.join(oldRoot, "project-a", "root", "session.v4.jsonl")), false);
});

test("move：逐成员 detach 后重新探测整组活动，期间有新活动就拒绝移动", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  await addSession(world, {
    id: "root",
    lines: [{ type: "message", role: "user", content: "root" }],
  });
  world.makeLive("root");
  const preview = await world.service.preview("root", { sessionLabel: "root" });
  assert.equal(preview.canDelete, true);

  let active = false;
  world.setWaterfall(() => (active ? ["resumed"] : []));
  const entry = world.sessionEntries.get("root");
  const detach = entry.detach;
  entry.detach = async () => {
    const result = await detach();
    active = true;
    return result;
  };

  await assert.rejects(
    world.service.moveToTrash("root", preview.token, { sessionLabel: "root" }),
    assertRecycleError("session-active"),
  );
  assert.equal((await world.service.state()).totalItems, 0);
  assert.equal(await exists(path.join(world.sessionRoot, "project-a", "root", "session.v4.jsonl")), true);
});

test("崩溃恢复：workspaceRegistry 未就绪时不丢 move journal，注册后自动补做", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  await addSession(world, {
    id: "root",
    lines: [{ type: "message", role: "user", content: "root" }],
  });
  world.registry.addWorkspace("ws-1", ["root"]);
  const preview = await world.service.preview("root", { sessionLabel: "root" });
  const crashing = crashAfter(world, "move-after-commit");
  await assert.rejects(
    crashing.moveToTrash("root", preview.token, { sessionLabel: "root" }),
    (error) => error.simulatedCrash === true,
  );
  assert.equal(await exists(journalPath(world)), true);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), true);

  const savedRegistry = world.ctx.workspaceRegistry;
  world.ctx.workspaceRegistry = undefined;
  const fresh = world.newService();
  const state = await fresh.state();
  assert.equal(state.totalItems, 1);
  assert.equal(await exists(journalPath(world)), true, "工作区服务未就绪时不允许静默清掉 journal");
  await assert.rejects(fresh.purge(state.trash[0].id), assertRecycleError("workspace-registry-unavailable"));
  assert.equal((await fresh.store.loadJournal()).kind, "move");

  world.ctx.workspaceRegistry = savedRegistry;
  assert.equal((await fresh.state()).totalItems, 1);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(savedRegistry.get("ws-1").sessionIds.includes("root"), false);
});

test("崩溃恢复：workspaceRegistry 未就绪时不丢 restore journal，注册后自动补做", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  await addSession(world, {
    id: "root",
    lines: [{ type: "message", role: "user", content: "root" }],
  });
  world.registry.addWorkspace("ws-1", ["root"]);
  const preview = await world.service.preview("root", { sessionLabel: "root" });
  const moved = await world.service.moveToTrash("root", preview.token, { sessionLabel: "root" });
  const crashing = crashAfter(world, "restore-after-commit");
  await assert.rejects(crashing.restore(moved.itemId), (error) => error.simulatedCrash === true);
  assert.equal(await exists(journalPath(world)), true);
  assert.equal(world.registry.get("ws-1").sessionIds.includes("root"), false);

  const savedRegistry = world.ctx.workspaceRegistry;
  world.ctx.workspaceRegistry = undefined;
  const fresh = world.newService();
  assert.equal((await fresh.state()).totalItems, 0);
  assert.equal(await exists(journalPath(world)), true);

  world.ctx.workspaceRegistry = savedRegistry;
  await fresh.state();
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(savedRegistry.get("ws-1").sessionIds.includes("root"), true);
});

test("projection cache：模块重载后复用同一 guard，不叠加 put 包装", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  await addSession(world, {
    id: "root",
    lines: [{ type: "message", role: "user", content: "root" }],
  });
  const identity = lifecycleFromHeader(world.snapshotFor("root").header);
  world.projectionRows.set("root", { identity, checkpoint: 1 });
  const guard = beginProjectionCacheDeletion(world.projectionCache, "root", [identity]);
  await guard.remove();
  assert.equal(world.projectionRows.has("root"), false);

  const wrappedPut = world.projectionTable.put;
  const reloadUrl = new URL("../lib/projection-cache.js", import.meta.url);
  reloadUrl.searchParams.set("review-reload", "1");
  const reloaded = await import(reloadUrl.href);
  reloaded.beginProjectionCacheDeletion(world.projectionCache, "root", [identity]);
  assert.equal(world.projectionTable.put, wrappedPut);
  await world.projectionTable.put("root", { identity, checkpoint: 2 });
  assert.equal(world.projectionRows.has("root"), false);
});

test("projection cache：清理旧会话不能删除或阻止同 ID 新生命周期的写入", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);
  const identity = { createdAt: 9000, cwd: null, isSeeded: false };
  await world.projectionTable.put("root", { identity, checkpoint: 1 });
  const cacheDir = path.join(world.dshHome, "storages", "session_projcache", "sessions");
  await fsp.mkdir(cacheDir, { recursive: true });
  const file = path.join(cacheDir, "root.json");
  await fsp.writeFile(file, JSON.stringify({ identity }));
  await world.service.purge(moved.itemId);
  await world.service.waitForPendingCleanup();
  assert.equal(world.projectionRows.get("root")?.checkpoint, 1);
  assert.equal(await exists(file), true);
  await world.projectionTable.put("root", { identity, checkpoint: 2 });
  assert.equal(world.projectionRows.get("root")?.checkpoint, 2);
});

test("compat workflow：矩阵与脚本一致，PR 并发取消，纯文档改动不触发", async () => {
  const source = await fsp.readFile(
    new URL("../.github/workflows/compat.yml", import.meta.url),
    "utf8",
  );
  const matrixBlock = source.slice(source.indexOf("dsh-version:")).split("steps:")[0];
  const versions = [...matrixBlock.matchAll(/- "([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(versions, SUPPORTED_DSH_VERSIONS);
  assert.match(source, /^concurrency:\n\s+group: .+\n\s+cancel-in-progress: /m);
  assert.ok(source.includes('paths-ignore:\n      - "**/*.md"\n      - "assets/**"'));
  assert.match(source, /\n  compat-summary:\n    if: always\(\)\n    needs: compat-smoke\n/);
});

function purgeJournal(world, moved, phase) {
  const item = structuredClone(
    world.service.manifest.items.find((candidate) => candidate.id === moved.itemId),
  );
  return {
    version: 1,
    kind: "purge",
    phase,
    root: world.sessionRoot,
    item,
    candidates: [],
  };
}

for (const manifestCommitted of [false, true]) {
  test(`旧版 purge journal：会话目录已删除，manifest ${manifestCommitted ? "已提交" : "尚未提交"}时收尾`, async (t) => {
    const world = await createWorld();
    t.after(() => world.cleanup());
    const exclusive = await addImageObject(world, "legacy-exclusive");
    const shared = await addImageObject(world, "legacy-shared");
    await addSession(world, { id: "retained", lines: [imageReference(shared.hash)] });
    const moved = await moveOne(world, { lines: [imageReference(exclusive.hash), imageReference(shared.hash)] });
    const { store } = world.service;
    const journal = { ...purgeJournal(world, moved), candidates: [exclusive.hash, shared.hash] };
    await store.saveJournal(journal);
    await fsp.rm(path.join(store.trashDir, moved.itemId), { recursive: true });
    if (manifestCommitted) {
      await store.save({ ...world.service.manifest, items: [] });
    }

    const state = await world.newService().state();
    assert.equal(state.totalItems, 0);
    assert.equal(await exists(store.journalPath), false);
    assert.equal(await exists(exclusive.objectPath), false);
    assert.equal(await exists(shared.objectPath), true);
  });
}

test("旧版 purge journal：条目目录仍存在时保留数据与日志", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);
  const { store } = world.service;
  await store.saveJournal(purgeJournal(world, moved));
  const before = await fsp.readFile(store.journalPath);
  const itemDir = path.join(store.trashDir, moved.itemId);
  const log = path.join(itemDir, "project-a", "root", "session.v4.jsonl");
  const original = await fsp.readFile(log);

  await assert.rejects(world.newService().state(), assertRecycleError("journal-recovery-ambiguous"));
  assert.deepEqual(await fsp.readFile(log), original);
  assert.deepEqual(await fsp.readFile(store.journalPath), before);
  assert.equal((await store.load()).items[0].id, moved.itemId);
});

test("旧版 purge journal：缺少 manifest 时不能继续清理附件", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const image = await addImageObject(world, "legacy-missing-manifest");
  const moved = await moveOne(world, { lines: [imageReference(image.hash)] });
  const { store } = world.service;
  await store.saveJournal({ ...purgeJournal(world, moved), candidates: [image.hash] });
  await fsp.rm(path.join(store.trashDir, moved.itemId), { recursive: true });
  await fsp.rename(store.manifestPath, store.manifestPath + ".backup");

  await assert.rejects(world.newService().state(), assertRecycleError("journal-recovery-ambiguous"));
  assert.equal(await exists(image.objectPath), true);
  assert.equal(await exists(store.journalPath), true);
});

test("purge 恢复：只有 preparing 的 journal 时只会清日志，不会删除会话", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);
  await world.service.store.saveJournal(purgeJournal(world, moved, "preparing"));

  const state = await world.newService().state();
  assert.equal(state.totalItems, 1);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(await exists(path.join(world.service.store.trashDir, moved.itemId)), true);
});

test("purge 恢复：ready journal 先重建投影缓存保护，保护失败时保留文件与 journal", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);
  await world.service.store.saveJournal(purgeJournal(world, moved, "ready"));

  const savedCache = world.ctx.sessionProjectionCache;
  delete world.ctx.sessionProjectionCache;
  const blocked = world.newService();
  await assert.rejects(blocked.state(), assertRecycleError("projection-cache-protection-unavailable"));
  assert.equal(await exists(journalPath(world)), true);
  assert.equal(await exists(path.join(world.service.store.trashDir, moved.itemId)), true);

  world.ctx.sessionProjectionCache = savedCache;
  const state = await world.newService().state();
  assert.equal(state.totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal(await exists(path.join(world.service.store.trashDir, moved.itemId)), false);
});

for (const operation of ["move", "restore"]) {
  test(`${operation}：manifest 已写盘后 save 抛错时不回滚目录，保留 journal 供恢复`, async (t) => {
    const world = await createWorld();
    t.after(() => world.cleanup());

    let moved;
    if (operation === "restore") moved = await moveOne(world);

    const save = world.service.store.save.bind(world.service.store);
    let fail = true;
    world.service.store.save = async (manifest) => {
      await save(manifest);
      if (fail) {
        fail = false;
        throw new Error("simulated-save-after-write");
      }
    };

    if (operation === "move") {
      await assert.rejects(moveOne(world), /simulated-save-after-write/);
      moved = { itemId: world.service.manifest.items[0].id };
    } else {
      await assert.rejects(world.service.restore(moved.itemId), /simulated-save-after-write/);
    }

    assert.equal(await exists(journalPath(world)), true);
    const rootDir = path.join(world.sessionRoot, "project-a", "root");
    const trashDir = path.join(world.service.store.trashDir, moved.itemId);
    assert.equal(await exists(rootDir), operation === "restore");
    assert.equal(await exists(trashDir), true);

    const state = await world.newService().state();
    assert.equal(state.totalItems, operation === "move" ? 1 : 0);
    assert.equal(await exists(journalPath(world)), false);
    assert.equal(await exists(trashDir), operation === "move");
    assert.equal(await exists(rootDir), operation === "restore");
  });
}

test("路径边界（正常 purge）：回收站父目录被替换为符号链接时拒绝删除，外部文件原样保留", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const moved = await moveOne(world);
  const trashDir = world.service.store.trashDir;
  const outsideTrash = path.join(world.tempRoot, "outside-trash");
  await fsp.rename(trashDir, outsideTrash);
  await fsp.symlink(outsideTrash, trashDir, "dir");

  await assert.rejects(world.service.purge(moved.itemId), assertRecycleError("unsafe-session-path"));
  assert.equal(await exists(path.join(outsideTrash, moved.itemId, "project-a", "root", "session.v4.jsonl")), true);
  assert.equal(await exists(journalPath(world)), false);
  assert.equal((await world.service.store.load()).items.length, 1);
});

test("路径边界（正常 purge）：投影缓存与附件父目录被替换为符号链接时保留外部文件并进入重试队列", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const image = await addImageObject(world, "boundary-normal-purge");
  const moved = await moveOne(world, { lines: [imageReference(image.hash)] });

  const outsideCache = path.join(world.tempRoot, "outside-projcache");
  await fsp.mkdir(path.join(outsideCache, "sessions"), { recursive: true });
  const outsideCacheFile = path.join(outsideCache, "sessions", "root.json");
  await fsp.writeFile(outsideCacheFile, JSON.stringify({ identity: world.snapshotFor("root").header }));
  const storagesDir = path.join(world.dshHome, "storages");
  await fsp.mkdir(storagesDir, { recursive: true });
  await fsp.symlink(outsideCache, path.join(storagesDir, "session_projcache"), "dir");

  const attachmentsDir = path.join(world.dshHome, "attachments");
  const outsideAttachments = path.join(world.tempRoot, "outside-attachments");
  await fsp.rename(attachmentsDir, outsideAttachments);
  await fsp.symlink(outsideAttachments, attachmentsDir, "dir");
  const outsideImage = path.join(outsideAttachments, "v1", "objects", image.hash.slice(0, 2), image.hash);

  await world.service.purge(moved.itemId);
  const cleanup = await world.service.waitForPendingCleanup();
  assert.ok(cleanup.warnings.length > 0);
  assert.equal(await exists(outsideCacheFile), true);
  assert.equal(await exists(outsideImage), true);
  const backlog = await world.service.store.loadPurgeQueue();
  assert.equal(backlog.entries.length, 1);
  assert.equal(backlog.entries[0].item.id, moved.itemId);
});

test("路径边界（崩溃恢复）：purge 恢复时遇到符号链接父目录不删外部文件", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const image = await addImageObject(world, "boundary-crash-recovery");
  const moved = await moveOne(world, { lines: [imageReference(image.hash)] });
  const item = structuredClone(world.service.manifest.items[0]);
  await world.service.store.saveJournal({
    version: 2,
    kind: "purge",
    phase: "ready",
    root: world.sessionRoot,
    item,
    candidates: [image.hash],
  });

  // 1) trash 父目录被换成外部链接 -> 恢复中止，外部目录和 journal 保留
  const trashDir = world.service.store.trashDir;
  const outsideTrash = path.join(world.tempRoot, "outside-crash-trash");
  await fsp.rename(trashDir, outsideTrash);
  await fsp.symlink(outsideTrash, trashDir, "dir");

  await assert.rejects(world.newService().state(), assertRecycleError("unsafe-session-path"));
  assert.equal(await exists(path.join(outsideTrash, moved.itemId, "project-a", "root", "session.v4.jsonl")), true);
  assert.equal(await exists(journalPath(world)), true);

  // 恢复 trash 为真实目录，但把 attachments/v1/objects 换成外部链接
  await fsp.rm(trashDir);
  await fsp.rename(outsideTrash, trashDir);
  const objectsDir = path.join(world.dshHome, "attachments", "v1", "objects");
  const outsideObjects = path.join(world.tempRoot, "outside-crash-objects");
  await fsp.rename(objectsDir, outsideObjects);
  await fsp.symlink(outsideObjects, objectsDir, "dir");
  const outsideImage = path.join(outsideObjects, image.hash.slice(0, 2), image.hash);

  const recovered = world.newService();
  const state = await recovered.state();
  assert.equal(state.totalItems, 0);
  assert.equal(await exists(outsideImage), true);
  assert.equal(await exists(journalPath(world)), false);
  assert.ok(recovered.lastPurgeCleanup.warnings.some((w) => w.startsWith("attachment-delete-failed:")));
  assert.equal((await recovered.store.loadPurgeQueue()).entries.length, 1);
});

test("路径边界（后台重试）：重试期间父目录仍为符号链接则保留外部文件和重试队列，恢复真目录后重试成功", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const image = await addImageObject(world, "boundary-retry-image");
  const moved = await moveOne(world, { lines: [imageReference(image.hash)] });

  const attachmentsDir = path.join(world.dshHome, "attachments");
  const outsideAttachments = path.join(world.tempRoot, "outside-retry-attachments");
  await fsp.rename(attachmentsDir, outsideAttachments);
  await fsp.symlink(outsideAttachments, attachmentsDir, "dir");
  const outsideImage = path.join(outsideAttachments, "v1", "objects", image.hash.slice(0, 2), image.hash);

  await world.service.purge(moved.itemId);
  await world.service.waitForPendingCleanup();
  assert.equal(await exists(outsideImage), true);
  const firstBacklog = await world.service.store.loadPurgeQueue();
  assert.equal(firstBacklog.entries.length, 1);
  assert.equal(firstBacklog.entries[0].attempts, 1);

  // 到期重试：父目录仍是符号链接，外部图片必须保留且 attempts 增加
  const retryTime = Date.parse(firstBacklog.entries[0].nextRetryAt) + 1000;
  await world.service.retryCleanupBacklog(retryTime);
  assert.equal(await exists(outsideImage), true);
  const secondBacklog = await world.service.store.loadPurgeQueue();
  assert.equal(secondBacklog.entries.length, 1);
  assert.equal(secondBacklog.entries[0].attempts, 2);

  // 恢复真实目录后再次到期重试：应成功删除并清空队列
  await fsp.rm(attachmentsDir);
  await fsp.rename(outsideAttachments, attachmentsDir);
  const nextRetryTime = Date.parse(secondBacklog.entries[0].nextRetryAt) + 1000;
  await world.service.retryCleanupBacklog(nextRetryTime);
  assert.equal(await exists(image.objectPath), false);
  assert.equal((await world.service.store.loadPurgeQueue()).entries.length, 0);
});

test("路径边界：DSH_HOME 本身经由符号链接别名访问（如 macOS /var 别名）时可正常 move/restore/purge", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const aliasHome = path.join(world.tempRoot, "dsh-alias");
  await fsp.symlink(world.dshHome, aliasHome, "dir");

  const image = await addImageObject(world, "alias-home-image");
  await addSession(world, { id: "alias-root", lines: [imageReference(image.hash)] });
  const cacheDir = path.join(world.dshHome, "storages", "session_projcache", "sessions");
  await fsp.mkdir(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, "alias-root.json");
  await fsp.writeFile(cacheFile, JSON.stringify({
    identity: lifecycleFromHeader(world.snapshotFor("alias-root").header),
  }));

  const aliasService = new SessionRecycleService(world.ctx, {
    ...world.serviceOptions,
    dshHome: aliasHome,
    sessionRoot: path.join(aliasHome, "sessions"),
  });
  const preview = await aliasService.preview("alias-root", { sessionLabel: "alias-root" });
  assert.equal(preview.canDelete, true);
  const moved = await aliasService.moveToTrash("alias-root", preview.token, { sessionLabel: "alias-root" });
  assert.equal(moved.state.totalItems, 1);

  await aliasService.restore(moved.itemId);
  const preview2 = await aliasService.preview("alias-root", { sessionLabel: "alias-root" });
  const moved2 = await aliasService.moveToTrash("alias-root", preview2.token, { sessionLabel: "alias-root" });
  await aliasService.purge(moved2.itemId);
  const cleanup = await aliasService.waitForPendingCleanup();

  assert.deepEqual(cleanup.warnings, []);
  assert.equal(cleanup.removedImageCount, 1);
  assert.equal(await exists(image.objectPath), false);
  assert.equal(await exists(cacheFile), false);
});

test("批量清理：一次清空 10 条只做一次保留引用扫描，删独占图并保留共享图", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const shared = await addImageObject(world, "batch-shared");
  await addSession(world, { id: "retained", lines: [imageReference(shared.hash)] });

  const exclusives = [];
  const itemIds = [];
  for (let i = 0; i < 10; i += 1) {
    const img = await addImageObject(world, `batch-exclusive-${i}`);
    exclusives.push(img);
    await addSession(world, { id: `trash-${i}`, lines: [imageReference(img.hash), imageReference(shared.hash)] });
    const plan = await world.service.preview(`trash-${i}`);
    const moved = await world.service.moveToTrash(`trash-${i}`, plan.token);
    itemIds.push(moved.itemId);
  }

  let rescanCalls = 0;
  const realRescan = world.service._rescanForRetainedImages.bind(world.service);
  world.service._rescanForRetainedImages = async (...args) => {
    rescanCalls += 1;
    return realRescan(...args);
  };

  const result = await world.purgeBatch(itemIds);
  const cleanup = await world.service.waitForPendingCleanup();

  assert.equal(result.removedIds.length, 10);
  assert.equal(rescanCalls, 1, "批量清空应只做 1 次全量保留引用扫描");
  assert.equal(cleanup.removedImageCount, 10);
  assert.deepEqual(cleanup.warnings, []);
  for (const img of exclusives) assert.equal(await exists(img.objectPath), false);
  assert.equal(await exists(shared.objectPath), true);
  assert.equal((await world.service.store.loadPurgeQueue()).entries.length, 0);
});

test("批量清理：日志损坏条目保留待重试，其他条目正常清理并保护仍被存活会话引用的图片", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const img1 = await addImageObject(world, "partial-1");
  const imgShared = await addImageObject(world, "partial-shared-retained");
  const img3 = await addImageObject(world, "partial-3");
  await addSession(world, { id: "keep", lines: [imageReference(imgShared.hash)] });
  await addSession(world, { id: "s1", lines: [imageReference(img1.hash), imageReference(imgShared.hash)] });
  await addSession(world, { id: "s2", lines: [imageReference(imgShared.hash)] });
  await addSession(world, { id: "s3", lines: [imageReference(img3.hash)] });

  const ids = [];
  for (const sid of ["s1", "s2", "s3"]) {
    const plan = await world.service.preview(sid);
    ids.push((await world.service.moveToTrash(sid, plan.token)).itemId);
  }
  const s2Log = path.join(world.service.store.trashDir, ids[1], "project-a", "s2", "session.v4.jsonl");
  await fsp.writeFile(s2Log, "{broken\n", "utf8");

  let rescanCalls = 0;
  const realRescan = world.service._rescanForRetainedImages.bind(world.service);
  world.service._rescanForRetainedImages = async (...args) => {
    rescanCalls += 1;
    return realRescan(...args);
  };

  await world.purgeBatch(ids);
  await world.service.waitForPendingCleanup();

  assert.equal(rescanCalls, 1);
  assert.equal(await exists(img1.objectPath), false);
  assert.equal(await exists(img3.objectPath), false);
  assert.equal(await exists(imgShared.objectPath), true);
  let queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  assert.equal(queue.entries[0].item.id, ids[1]);
  assert.equal(queue.entries[0].stage, "pending-dir");
  assert.equal(queue.entries[0].attempts, 1);
  assert.ok(queue.entries[0].lastWarnings.some((w) => w.startsWith("attachment-reference-scan-failed:")));

  await fsp.writeFile(s2Log, `${imageReference(imgShared.hash)}\n`, "utf8");
  const dueAt = Date.parse(queue.entries[0].nextRetryAt) + 1000;
  await world.service.retryCleanupBacklog(dueAt);
  await world.service.waitForPendingCleanup();

  assert.equal(rescanCalls, 2);
  assert.equal(await exists(imgShared.objectPath), true);
  queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 0);
  assert.equal(await exists(path.join(world.service.store.trashDir, ids[1])), false);
});

test("批量清理：批量提交在队列落盘后崩溃，重启后隐藏整批并清理独占图片", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const img1 = await addImageObject(world, "crash-batch-1");
  const img2 = await addImageObject(world, "crash-batch-2");
  const shared = await addImageObject(world, "crash-batch-shared");
  await addSession(world, { id: "keep", lines: [imageReference(shared.hash)] });
  await addSession(world, { id: "b1", lines: [imageReference(img1.hash), imageReference(shared.hash)] });
  await addSession(world, { id: "b2", lines: [imageReference(img2.hash), imageReference(shared.hash)] });

  const id1 = (await world.service.moveToTrash("b1", (await world.service.preview("b1")).token)).itemId;
  const id2 = (await world.service.moveToTrash("b2", (await world.service.preview("b2")).token)).itemId;
  const crashing = crashAfter(world, "purge-batch-after-queue");
  const plan = await crashing.purgeBatchPlan({ action: "start", scope: "all" });
  assert.equal(plan.itemCount, 2);
  await assert.rejects(
    crashing.confirmPurgeBatch(plan.planId, "req-crash-batch"),
    (error) => error.simulatedCrash === true,
  );
  assert.equal(await exists(journalPath(world)), true);
  const journal = await crashing.store.loadJournal();
  assert.equal(journal.version, 3);
  assert.equal(journal.kind, "purge-batch");
  assert.equal((await crashing.store.load()).items.length, 2);
  assert.equal((await crashing.store.loadPurgeQueue()).entries.length, 2);

  const fresh = world.newService();
  const state = await fresh.state();
  assert.equal(state.totalItems, 0);
  assert.equal(await exists(journalPath(world)), false);
  await fresh.waitForPendingCleanup();
  assert.equal(await exists(img1.objectPath), false);
  assert.equal(await exists(img2.objectPath), false);
  assert.equal(await exists(shared.objectPath), true);
  assert.equal(await exists(path.join(fresh.store.trashDir, id1)), false);
  assert.equal(await exists(path.join(fresh.store.trashDir, id2)), false);
  assert.equal((await fresh.store.loadPurgeQueue()).entries.length, 0);
});

test("projection cache：仅在 remove 完成、无在途写入且宽限期满后才回收保护记录", async () => {
  const rows = new Map();
  const table = {
    get: (k) => rows.get(k),
    put: async (k, v) => { rows.set(k, v); },
    delete: async (k) => rows.delete(k),
  };
  let finishInFlight;
  const inFlightPromise = new Promise((resolve) => { finishInFlight = resolve; });
  const dirty = new Map();
  const cache = {
    requireTable: () => table,
    dirty,
    async write(session) {
      await inFlightPromise;
      await table.put(session.id, { identity: session.header, checkpoint: 99 });
    },
  };
  const GUARD_MARK = Symbol.for("dsh-session-record-recycle.projection-cache-guard");
  const identity = { createdAt: 1000, cwd: "/work", isSeeded: false };
  const liveSession = { id: "s-live", header: identity };

  // 先建立一次删除保护以安装 write 追踪，然后模拟在途写入
  const firstGuard = beginProjectionCacheDeletion(cache, "s-idle", [identity], { tombstoneTtlMs: 100 });
  await firstGuard.remove();

  const writePromise = cache.write(liveSession);
  dirty.set(liveSession, { pending: 1 });
  const liveGuard = beginProjectionCacheDeletion(cache, "s-live", [identity], { tombstoneTtlMs: 100 });
  await liveGuard.remove();

  // 即使时间远远超过宽限期，有在途写入或在 dirty 中时都不能回收 s-live，但 s-idle 可以回收
  const farFuture = Date.now() + 60_000;
  assert.equal(pruneProjectionCacheGuards(cache, farFuture), 1);
  assert.equal(table.put[GUARD_MARK].removed.has("s-idle"), false);
  assert.equal(table.put[GUARD_MARK].removed.has("s-live"), true);

  // 在途写入完成时被 tombstone 拦截，不会重新生成缓存行
  dirty.delete(liveSession);
  finishInFlight();
  await writePromise;
  assert.equal(rows.has("s-live"), false);

  // 写入刚结束时仍在宽限期内，不回收；超过宽限期后再回收
  assert.equal(pruneProjectionCacheGuards(cache, Date.now()), 0);
  assert.equal(table.put[GUARD_MARK].removed.has("s-live"), true);
  assert.equal(pruneProjectionCacheGuards(cache, Date.now() + 60_000), 1);
  assert.equal(table.put[GUARD_MARK].removed.size, 0);
});

test("路径边界：session-recycle 数据目录本身被替换为符号链接时拒绝读写并保护外部文件", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  await addSession(world, { id: "s-symlink-root" });

  const outsideDir = path.join(world.tempRoot, "outside-recycle-data");
  await fsp.mkdir(outsideDir, { recursive: true });
  const sentinelManifest = path.join(outsideDir, "manifest.json");
  const sentinelJournal = path.join(outsideDir, "journal.json");
  await fsp.writeFile(sentinelManifest, JSON.stringify({ version: 1, items: [] }), "utf8");
  await fsp.writeFile(sentinelJournal, JSON.stringify({ version: 1, kind: "external" }), "utf8");

  const dataDir = path.join(world.dshHome, "session-recycle");
  await fsp.rm(dataDir, { recursive: true, force: true });
  await fsp.symlink(outsideDir, dataDir, "dir");

  const service = world.newService();
  await assert.rejects(service.state(), assertRecycleError("unsafe-session-path"));
  await assert.rejects(service.preview("s-symlink-root"), assertRecycleError("unsafe-session-path"));
  await assert.rejects(
    service.moveToTrash("s-symlink-root", "0".repeat(64)),
    assertRecycleError("unsafe-session-path"),
  );
  await assert.rejects(
    service.store.clearJournal(),
    assertRecycleError("unsafe-session-path"),
  );

  // 外部目录中的文件未被修改或删除
  assert.equal(await exists(sentinelManifest), true);
  assert.equal(await exists(sentinelJournal), true);
});

test("后台重试达到上限：条目保留在队列并标记 needs-attention，不静默丢弃", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const image = await addImageObject(world, "max-retry-image");
  const moved = await moveOne(world, { lines: [imageReference(image.hash)] });

  // 把 attachments 目录换成符号链接，使每次清理都稳定失败
  const attachmentsDir = path.join(world.dshHome, "attachments");
  const outsideAttachments = path.join(world.tempRoot, "outside-max-retry-attachments");
  await fsp.rename(attachmentsDir, outsideAttachments);
  await fsp.symlink(outsideAttachments, attachmentsDir, "dir");

  await world.service.purge(moved.itemId);
  await world.service.waitForPendingCleanup();

  // 初次失败记录 attempts = 1；随后重试直至超过 10 次
  for (let expectedAttempts = 1; expectedAttempts <= 10; expectedAttempts += 1) {
    const queue = await world.service.store.loadPurgeQueue();
    assert.equal(queue.entries.length, 1);
    assert.equal(queue.entries[0].attempts, expectedAttempts);
    const state = await world.service.state();
    assert.equal(state.totalItems, 0);
    assert.equal(state.cleanup.status, "retry-pending");
    if (expectedAttempts < 10) {
      const dueAt = Date.parse(queue.entries[0].nextRetryAt) + 1000;
      await world.service.retryCleanupBacklog(dueAt);
    }
  }

  const stalledQueue = await world.service.store.loadPurgeQueue();
  const finalDueAt = Date.parse(stalledQueue.entries[0].nextRetryAt) + 1000;
  await world.service.retryCleanupBacklog(finalDueAt);

  const afterQueue = await world.service.store.loadPurgeQueue();
  assert.equal(afterQueue.entries.length, 1);
  assert.equal(afterQueue.entries[0].attempts, 11);
  assert.equal(afterQueue.entries[0].needsAttention, true);
  const afterState = await world.service.state();
  assert.equal(afterState.totalItems, 0);
  assert.equal(afterState.trash.length, 0);
  assert.deepEqual(afterState.cleanup, {
    status: "needs-attention",
    pendingCount: 1,
    stalledCount: 1,
  });
  assert.equal(await exists(path.join(outsideAttachments, "v1", "objects", image.hash.slice(0, 2), image.hash)), true);

  // 继续重试仍保留条目，不会重新出现在回收站列表
  await world.service.retryCleanupBacklog(Date.parse(afterQueue.entries[0].nextRetryAt) + 3600_000);
  assert.equal((await world.service.store.loadPurgeQueue()).entries.length, 1);
  assert.equal((await world.service.state()).totalItems, 0);
});

test("后台重试达到上限（批量）：2 条队列均保留并标记 needs-attention，不静默丢弃", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const img1 = await addImageObject(world, "batch-max-1");
  const img2 = await addImageObject(world, "batch-max-2");
  await addSession(world, { id: "bm1", lines: [imageReference(img1.hash)] });
  await addSession(world, { id: "bm2", lines: [imageReference(img2.hash)] });
  const id1 = (await world.service.moveToTrash("bm1", (await world.service.preview("bm1")).token)).itemId;
  const id2 = (await world.service.moveToTrash("bm2", (await world.service.preview("bm2")).token)).itemId;

  const attachmentsDir = path.join(world.dshHome, "attachments");
  const outsideAttachments = path.join(world.tempRoot, "outside-batch-max-attachments");
  await fsp.rename(attachmentsDir, outsideAttachments);
  await fsp.symlink(outsideAttachments, attachmentsDir, "dir");

  await world.purgeBatch([id1, id2]);
  await world.service.waitForPendingCleanup();

  for (let i = 0; i < 10; i += 1) {
    const queue = await world.service.store.loadPurgeQueue();
    assert.equal(queue.entries.length, 2);
    const dueAt = Math.max(...queue.entries.map((entry) => Date.parse(entry.nextRetryAt))) + 1000;
    await world.service.retryCleanupBacklog(dueAt);
  }

  const queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 2);
  assert.equal(queue.entries.every((entry) => entry.needsAttention === true), true);
  const state = await world.service.state();
  assert.equal(state.totalItems, 0);
  assert.equal(state.cleanup.status, "needs-attention");
  assert.equal(state.cleanup.stalledCount, 2);
});
