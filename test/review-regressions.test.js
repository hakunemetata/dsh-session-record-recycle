import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { SUPPORTED_DSH_VERSIONS } from "../scripts/dsh-compat-smoke.mjs";
import { beginProjectionCacheDeletion, lifecycleFromHeader } from "../lib/projection-cache.js";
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
  const crashing = crashAfter(world, "purge-after-commit");
  await assert.rejects(crashing.purge(moved.itemId), (error) => error.simulatedCrash === true);

  world.snapshots.length = 0;
  world.sessionRoot = path.join(world.tempRoot, "current-sessions");
  await addSession(world, { id: "retained", lines });
  const fresh = world.newService();
  assert.equal((await fresh.state()).totalItems, 0);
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
