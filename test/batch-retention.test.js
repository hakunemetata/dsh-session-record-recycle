import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  addImageObject,
  addSession,
  assertRecycleError,
  createWorld,
  exists,
  imageReference,
} from "./helpers.js";

const DAY_MS = 24 * 60 * 60 * 1000;

async function moveOne(world, sessionId, service = world.service) {
  const preview = await service.preview(sessionId);
  return service.moveToTrash(sessionId, preview.token);
}

async function moveSession(world, id, options = {}) {
  await addSession(world, { id, ...options });
  return moveOne(world, id);
}

test("升级迁移：manifest v1 备份升级 v2，旧 cleanup-backlog 迁移为 pending-cleanup 且不删除目录", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const root = await addSession(world, {
    id: "root",
    lines: [{ type: "message", content: "root" }],
  });
  const moved = await moveOne(world, "root");
  const current = await world.service.store.load();
  const v1 = {
    version: 1,
    items: current.items,
    ...(current.sessionRoot ? { sessionRoot: current.sessionRoot } : {}),
  };
  await fsp.writeFile(world.service.store.manifestPath, `${JSON.stringify(v1, null, 2)}\n`, "utf8");
  const legacyItem = {
    ...current.items[0],
    id: "r-legacy-backlog",
    rootId: "legacy-session",
    rootLabel: "旧待办",
    sessionIds: ["legacy-session"],
    members: [{
      ...current.items[0].members[0],
      sessionId: "legacy-session",
      relative: "project-a/legacy-session",
      lifecycle: { createdAt: 123, cwd: null, isSeeded: false },
    }],
    totalBytes: 10,
  };
  await fsp.writeFile(
    world.service.store.cleanupBacklogPath,
    `${JSON.stringify({
      version: 1,
      entries: [{
        item: legacyItem,
        candidates: [],
        attempts: 2,
        createdAt: "2026-12-20T00:00:00.000Z",
        nextRetryAt: "2026-12-18T00:00:00.000Z",
        lastWarnings: ["old-warning"],
      }],
    }, null, 2)}\n`,
    "utf8",
  );

  const fresh = world.newService();
  const state = await fresh.state();
  assert.equal(state.totalItems, 1);
  assert.equal(state.trash[0].id, moved.itemId);
  const migrated = await fresh.store.load();
  assert.equal(migrated.version, 2);
  assert.equal(migrated.revision, 0);
  assert.equal(await exists(fresh.store.manifestBackupPath), true);
  assert.equal(JSON.parse(await fsp.readFile(fresh.store.manifestBackupPath, "utf8")).version, 1);
  assert.equal(await exists(fresh.store.cleanupBacklogPath), false);
  assert.equal(await exists(fresh.store.cleanupBacklogBackupPath), true);
  const queue = await fresh.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  assert.equal(queue.entries[0].source, "legacy-backlog");
  assert.equal(queue.entries[0].stage, "pending-cleanup");
  assert.equal(queue.entries[0].attempts, 2);
  assert.deepEqual(queue.entries[0].lastWarnings, ["old-warning"]);
  assert.equal(await exists(path.join(fresh.store.trashDir, moved.itemId)), true);
  assert.equal(await exists(root.dir), false);
  await fresh.waitForPendingCleanup();
  assert.equal((await fresh.store.loadPurgeQueue()).entries.length, 0);
  assert.equal((await fresh.state()).totalItems, 1);
  assert.equal(await exists(path.join(fresh.store.trashDir, moved.itemId)), true);
});

test("批量删除：清空快照不包含之后新移入的条目，重复确认幂等，计划过期/快照变化拒绝", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const ids = [];
  for (let i = 0; i < 4; i += 1) {
    ids.push((await moveSession(world, `s${i}`)).itemId);
  }
  const plan = await world.service.purgeBatchPlan({ action: "start", scope: "all" });
  assert.equal(plan.sealed, true);
  assert.equal(plan.itemCount, 4);

  const afterId = (await moveSession(world, "after-clear")).itemId;
  const result = await world.service.confirmPurgeBatch(plan.planId, "req-batch-1");
  assert.equal(result.removedIds.length, 4);
  assert.equal(result.removedSessions, 4);
  const stateAfter = await world.service.state();
  assert.deepEqual(stateAfter.trash.map((item) => item.id), [afterId]);
  const duplicate = await world.service.confirmPurgeBatch(plan.planId, "req-batch-1");
  assert.deepEqual(duplicate, result);
  await world.service.waitForPendingCleanup();
  for (const id of ids) {
    assert.equal(await exists(path.join(world.service.store.trashDir, id)), false);
  }
  assert.equal(await exists(path.join(world.service.store.trashDir, afterId)), true);

  const selected = await world.service.purgeBatchPlan({ action: "start", scope: "selected" });
  await world.service.purgeBatchPlan({ action: "add", planId: selected.planId, ids: [afterId] });
  const sealed = await world.service.purgeBatchPlan({ action: "seal", planId: selected.planId });
  assert.equal(sealed.itemCount, 1);
  await world.service.restore(afterId);
  await assert.rejects(
    world.service.confirmPurgeBatch(sealed.planId, "req-batch-2"),
    assertRecycleError("snapshot-stale"),
  );

  const clock = { value: Date.parse("2026-12-28T00:00:00.000Z") };
  const timed = world.newService({ now: () => clock.value, planTtlMs: 1000 });
  await addSession(world, { id: "timed" });
  const moved = await moveOne(world, "timed", timed);
  const expiring = await timed.purgeBatchPlan({ action: "start", scope: "selected" });
  await timed.purgeBatchPlan({
    action: "add",
    planId: expiring.planId,
    ids: [moved.itemId],
  });
  await timed.purgeBatchPlan({ action: "seal", planId: expiring.planId });
  clock.value += 2000;
  await assert.rejects(
    timed.confirmPurgeBatch(expiring.planId, "req-expired-plan"),
    assertRecycleError("plan-expired"),
  );
});

test("保留期：默认手动；开启 7 天只影响新条目；应用到已有从此刻计期；到期隐藏并后台清理", async (t) => {
  const clock = { value: Date.parse("2026-12-28T00:00:00.000Z") };
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.newService({ now: () => clock.value, monotonicNow: () => clock.value });

  await addSession(world, { id: "old" });
  const oldItem = await moveOne(world, "old", service);
  let manifest = await service.store.load();
  assert.equal(manifest.items.find((item) => item.id === oldItem.itemId).expiresAt, undefined);
  assert.equal((await service.state()).retention.enabled, false);

  const settings = await service.updateRetentionSettings({ retentionDays: 7 });
  assert.equal(settings.retention.enabled, true);
  assert.equal(settings.retention.retentionDays, 7);
  assert.equal(settings.retention.policyVersion, 1);
  manifest = await service.store.load();
  assert.equal(manifest.items.find((item) => item.id === oldItem.itemId).expiresAt, undefined);

  const img = await addImageObject(world, "retention-exclusive");
  await addSession(world, { id: "new", lines: [imageReference(img.hash)] });
  const newItem = await moveOne(world, "new", service);
  manifest = await service.store.load();
  const stored = manifest.items.find((item) => item.id === newItem.itemId);
  assert.equal(stored.expiresAt, new Date(clock.value + 7 * DAY_MS).toISOString());
  assert.equal(stored.retentionPolicyVersion, 1);
  const snapshot = await service.state();
  assert.equal(snapshot.trash.find((item) => item.id === newItem.itemId).expiresAt, stored.expiresAt);

  const preview = await service.previewRetentionSettings({ retentionDays: 14 });
  assert.equal(preview.existingCount, 2);
  assert.equal(preview.alreadyOverdueCount, 0);
  const applied = await service.updateRetentionSettings({
    retentionDays: 14,
    applyToExisting: true,
  });
  assert.equal(applied.retention.retentionDays, 14);
  manifest = await service.store.load();
  for (const item of manifest.items) {
    assert.equal(item.expiresAt, new Date(clock.value + 14 * DAY_MS).toISOString());
    assert.equal(item.retentionPolicyVersion, applied.retention.policyVersion);
  }
  assert.equal((await service.checkRetentionExpiry()).expired, 0);

  clock.value += 14 * DAY_MS + 1;
  const expired = await service.checkRetentionExpiry();
  assert.equal(expired.expired, 2);
  const afterState = await service.state();
  assert.equal(afterState.totalItems, 0);
  await service.waitForPendingCleanup();
  assert.equal(await exists(img.objectPath), false);
  assert.equal(await exists(path.join(service.store.trashDir, oldItem.itemId)), false);
  assert.equal(await exists(path.join(service.store.trashDir, newItem.itemId)), false);
});

test("保留期：已超期旧条目应用策略时从此刻计期，不静默立即删除；关闭策略会撤销未执行的自动删除", async (t) => {
  const clock = { value: Date.parse("2026-12-01T00:00:00.000Z") };
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.newService({ now: () => clock.value, monotonicNow: () => clock.value });
  await addSession(world, { id: "old" });
  const old = await moveOne(world, "old", service);
  clock.value += 8 * DAY_MS;
  const preview = await service.previewRetentionSettings({ retentionDays: 7 });
  assert.equal(preview.existingCount, 1);
  assert.equal(preview.alreadyOverdueCount, 1);
  const saved = await service.updateRetentionSettings({
    retentionDays: 7,
    applyToExisting: true,
  });
  assert.equal(saved.retention.enabled, true);
  let manifest = await service.store.load();
  assert.equal(
    manifest.items.find((item) => item.id === old.itemId).expiresAt,
    new Date(clock.value + 7 * DAY_MS).toISOString(),
  );
  const sweep = await service.checkRetentionExpiry();
  assert.equal(sweep.expired, 0);
  assert.equal((await service.state()).totalItems, 1);

  const disabled = await service.updateRetentionSettings({ retentionDays: null });
  assert.equal(disabled.retention.enabled, false);
  manifest = await service.store.load();
  assert.equal(manifest.items.find((item) => item.id === old.itemId).expiresAt, undefined);
  assert.equal(manifest.items.find((item) => item.id === old.itemId).retentionPolicyVersion, undefined);
});

test("保留期时间安全：时钟回拨/大跳变暂停，未来时间戳跳过，损坏设置只停自动清理", async (t) => {
  const base = Date.parse("2026-12-28T00:00:00.000Z");
  const clock = { value: base };
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.newService({ now: () => clock.value, monotonicNow: () => clock.value });
  await service.updateRetentionSettings({ retentionDays: 7 });
  const img = await addImageObject(world, "clock-image");
  await addSession(world, { id: "clock", lines: [imageReference(img.hash)] });
  const moved = await moveOne(world, "clock", service);
  assert.equal((await service.checkRetentionExpiry()).expired, 0);

  clock.value = base - 60 * 60 * 1000;
  const rollback = await service.checkRetentionExpiry();
  assert.equal(rollback.reason, "clock-rollback");
  assert.equal(rollback.expired, 0);
  assert.equal((await service.state()).totalItems, 1);
  assert.match((await service.state()).retention.warning, /暂停/);

  clock.value = base + 8 * DAY_MS;
  const done = await service.checkRetentionExpiry();
  assert.equal(done.expired, 1);
  await service.waitForPendingCleanup();
  assert.equal((await service.state()).totalItems, 0);
  assert.equal(await exists(img.objectPath), false);
  assert.equal(await exists(path.join(service.store.trashDir, moved.itemId)), false);

  // 未来 deletedAt 不参与自动删除
  await service.updateRetentionSettings({ retentionDays: 7 });
  await addSession(world, { id: "future" });
  const future = await moveOne(world, "future", service);
  const manifest = await service.store.load();
  const futureItem = manifest.items.find((item) => item.id === future.itemId);
  futureItem.deletedAt = new Date(clock.value + 100 * DAY_MS).toISOString();
  futureItem.expiresAt = new Date(clock.value - 1000).toISOString();
  await service.store.save(manifest);
  const skipped = await service.checkRetentionExpiry();
  assert.equal(skipped.expired, 0);
  assert.equal((await service.state()).totalItems, 1);

  // 异常向前跳变（超过 1 年）暂停自动清理
  const jumpBase = Date.parse("2027-01-01T00:00:00.000Z");
  const jumpClock = { value: jumpBase };
  const jumpWorld = await createWorld();
  t.after(() => jumpWorld.cleanup());
  const jumpService = jumpWorld.newService({ now: () => jumpClock.value });
  await jumpService.updateRetentionSettings({ retentionDays: 7 });
  await addSession(jumpWorld, { id: "jump" });
  await moveOne(jumpWorld, "jump", jumpService);
  jumpClock.value = jumpBase + 400 * DAY_MS;
  const jumped = await jumpService.checkRetentionExpiry();
  assert.equal(jumped.reason, "clock-jump");
  assert.equal(jumped.expired, 0);
  assert.equal((await jumpService.state()).totalItems, 1);

  // 保留期设置损坏时只停用自动清理，state/手动操作仍可用
  await fsp.writeFile(service.store.settingsPath, "{not-json", "utf8");
  const corrupt = await service.state();
  assert.equal(corrupt.retention.enabled, false);
  assert.match(corrupt.retention.error, /设置/);
  const corruptSweep = await service.checkRetentionExpiry();
  assert.equal(corruptSweep.reason, "invalid-settings");
});

test("后台清理与并发 move 竞态：mutationEpoch 变化时放弃本次删图并在下一轮重试", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const image = await addImageObject(world, "epoch-image");
  await addSession(world, { id: "root", lines: [imageReference(image.hash)] });
  await addSession(world, { id: "other", lines: [{ type: "message", content: "other" }] });
  const moved = await moveOne(world, "root");
  const otherPreview = await world.service.preview("other");

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const realRescan = world.service._rescanForRetainedImages.bind(world.service);
  let first = true;
  world.service._rescanForRetainedImages = async (...args) => {
    if (first) {
      first = false;
      started();
      await gate;
    }
    return realRescan(...args);
  };

  const cleanupPromise = (async () => {
    await world.service.purge(moved.itemId);
    return world.service.waitForPendingCleanup();
  })();
  await startedPromise;
  await world.service.moveToTrash("other", otherPreview.token);
  release();
  await cleanupPromise;

  let queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  assert.equal(await exists(image.objectPath), true);
  assert.equal(await exists(path.join(world.service.store.trashDir, moved.itemId)), false);
  const dueAt = Date.parse(queue.entries[0].nextRetryAt) + 1000;
  await world.service.retryCleanupBacklog(dueAt);
  await world.service.waitForPendingCleanup();
  assert.equal(await exists(image.objectPath), false);
  queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 0);
});

test("重载与禁用/卸载边界：dispose 后队列保留由新实例接管，清理未完成时管理操作拒绝", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const image = await addImageObject(world, "reload-image");
  await addSession(world, { id: "root", lines: [imageReference(image.hash)] });
  const moved = await moveOne(world, "root");
  await world.service.purge(moved.itemId);
  world.service.dispose();
  const queue = await world.service.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  assert.equal(await exists(path.join(world.service.store.trashDir, moved.itemId)), true);

  const fresh = world.newService();
  assert.equal((await fresh.state()).totalItems, 0);
  let switched = false;
  await assert.rejects(
    fresh.managePlugin("purge", async () => { switched = true; }),
    assertRecycleError("cleanup-not-complete"),
  );
  assert.equal(switched, false);
  await fresh.waitForPendingCleanup();
  assert.equal(await exists(image.objectPath), false);
  assert.equal(await exists(path.join(fresh.store.trashDir, moved.itemId)), false);
  assert.equal((await fresh.store.loadPurgeQueue()).entries.length, 0);
});

test("兼容与 fail-closed：旧写入器丢失保留期字段时视为手动；损坏队列阻止新删除并保留条目", async (t) => {
  const clock = { value: Date.parse("2026-12-28T00:00:00.000Z") };
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.newService({ now: () => clock.value, monotonicNow: () => clock.value });
  await service.updateRetentionSettings({ retentionDays: 7 });
  await addSession(world, { id: "legacy-elapsed" });
  const moved = await moveOne(world, "legacy-elapsed", service);
  const manifest = await service.store.load();
  const item = manifest.items.find((candidate) => candidate.id === moved.itemId);
  assert.equal(typeof item.expiresAt, "string");
  // 模拟旧写入器/旧版本保存后丢弃可选保留期字段
  delete item.expiresAt;
  delete item.retentionPolicyVersion;
  await service.store.save(manifest);
  clock.value += 30 * DAY_MS;
  const sweep = await service.checkRetentionExpiry();
  assert.equal(sweep.expired, 0);
  assert.equal((await service.state()).totalItems, 1);

  await addSession(world, { id: "blocked-by-corrupt-queue" });
  await fsp.writeFile(service.store.purgeQueuePath, "{broken", "utf8");
  const corruptState = await service.state();
  assert.equal(corruptState.totalItems, 1);
  assert.equal(corruptState.cleanup.status, "unavailable");
  await assert.rejects(
    service.purge(moved.itemId),
    assertRecycleError("invalid-purge-queue"),
  );
  assert.equal((await service.store.load()).items.length, 1);
  assert.equal(await exists(path.join(service.store.trashDir, moved.itemId)), true);
});

test("离线到期在启动首检自动清理，旧确认接口始终零删除，运行中沿用同一策略", async (t) => {
  const clock = { value: Date.parse("2026-12-28T00:00:00.000Z") };
  const options = { now: () => clock.value, monotonicNow: () => clock.value };
  const world = await createWorld({ serviceOptions: options });
  t.after(() => world.cleanup());
  await world.service.updateRetentionSettings({ retentionDays: 7 });
  const overdue = await moveSession(world, "overdue-before-start");
  await world.service.dispose();

  clock.value += 8 * DAY_MS;
  const fresh = world.newService();
  for (let i = 0; i < 2; i++) {
    const legacy = await fresh.confirmPendingRetentionExpiry();
    assert.equal(legacy.expired, 0);
    assert.equal(legacy.state.totalItems, 1);
    assert.ok(!Object.hasOwn(legacy.state.retention, "pendingExpiredCount"));
  }
  assert.deepEqual((await fresh.checkRetentionExpiry()).removedIds, [overdue.itemId]);
  assert.equal((await fresh.checkRetentionExpiry()).expired, 0);
  await fresh.waitForPendingCleanup();
  assert.equal(await exists(path.join(fresh.store.trashDir, overdue.itemId)), false);

  await addSession(world, { id: "due-while-running" });
  const running = await moveOne(world, "due-while-running", fresh);
  assert.equal((await fresh.checkRetentionExpiry()).expired, 0);
  clock.value += 7 * DAY_MS;
  assert.deepEqual((await fresh.checkRetentionExpiry()).removedIds, [running.itemId]);
  await fresh.waitForPendingCleanup();
  assert.equal((await fresh.state()).totalItems, 0);
});

test("旧 backlog 绝不授权删除仍存在的同名目录（fail-closed 保留目录与条目标记）", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  await addSession(world, { id: "root" });
  const moved = await moveOne(world, "root");
  const manifest = await world.service.store.load();
  const current = manifest.items.find((item) => item.id === moved.itemId);
  const legacyId = "r-legacy-dir-present";
  const legacyItem = {
    ...current,
    id: legacyId,
    rootLabel: "同名目录仍存在",
  };
  // 模拟旧 backlog 条目指向一个仍在 trash 下的目录
  await fsp.cp(path.join(world.service.store.trashDir, moved.itemId), path.join(world.service.store.trashDir, legacyId), { recursive: true });
  const legacyBacklog = {
    version: 1,
    entries: [{
      item: legacyItem,
      candidates: [],
      attempts: 0,
      createdAt: "2026-12-28T00:00:00.000Z",
      nextRetryAt: "2026-12-28T00:00:00.000Z",
      lastWarnings: [],
    }],
  };
  await fsp.writeFile(world.service.store.cleanupBacklogPath, JSON.stringify(legacyBacklog), "utf8");

  const fresh = world.newService();
  assert.equal((await fresh.state()).totalItems, 1);
  await fresh.waitForPendingCleanup();
  const queue = await fresh.store.loadPurgeQueue();
  assert.equal(queue.entries.length, 1);
  assert.equal(queue.entries[0].source, "legacy-backlog");
  assert.equal(queue.entries[0].attempts, 1);
  assert.deepEqual(queue.entries[0].lastWarnings, ["legacy-backlog-directory-present"]);
  assert.equal(await exists(path.join(fresh.store.trashDir, legacyId)), true);
  assert.equal(await exists(path.join(fresh.store.trashDir, legacyId, "project-a", "root", "session.v4.jsonl")), true);
  assert.equal(await exists(path.join(fresh.store.trashDir, moved.itemId)), true);
  // 清理掉坏条目相关目录后，后续重试可以正常完成
  await fsp.rm(path.join(fresh.store.trashDir, legacyId), { recursive: true, force: true });
  const dueAt = Date.parse(queue.entries[0].nextRetryAt) + 1000;
  await fresh.retryCleanupBacklog(dueAt);
  assert.equal((await fresh.store.loadPurgeQueue()).entries.length, 0);
});

test("定时器到期清理：startCleanupRetries 定时扫描触发自动隐藏并删除文件与独占图片", async (t) => {
  const base = Date.parse("2026-12-29T00:00:00.000Z");
  const clock = { value: base };
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.newService({ now: () => clock.value, monotonicNow: () => clock.value, cleanupRetryTickMs: 10 });
  await service.updateRetentionSettings({ retentionDays: 7 });
  const image = await addImageObject(world, "timer-expiry-exclusive");
  await addSession(world, { id: "timer-expiry", lines: [imageReference(image.hash)] });
  const moved = await moveOne(world, "timer-expiry", service);

  service.startCleanupRetries();
  try {
    assert.equal((await service.state()).totalItems, 1);

    clock.value = base + 7 * DAY_MS + 1;
    let state;
    for (let i = 0; i < 200; i += 1) {
      state = await service.state();
      if (state.totalItems === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(state.totalItems, 0);
    assert.equal(state.trash.length, 0);
    assert.equal(state.retention.pendingExpiredCount, undefined);
    await service.waitForPendingCleanup();
    const queue = await service.store.loadPurgeQueue();
    assert.equal(queue.entries.length, 0);
    assert.equal(await exists(path.join(service.store.trashDir, moved.itemId)), false);
    assert.equal(await exists(image.objectPath), false);
  } finally {
    service.stopCleanupRetries();
  }
});
