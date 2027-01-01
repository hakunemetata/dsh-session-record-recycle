import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  scanSessionDirectoriesIncremental,
  scanStorageReferencesIncremental,
} from "../lib/attachments.js";
import {
  addImageObject,
  addSession,
  createWorld,
  exists,
  imageReference,
} from "./helpers.js";

const DAY_MS = 24 * 60 * 60 * 1000;

test("轻量状态缓存：命中不重新加载，写操作后更新，外部改动触发刷新", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.service;
  await addSession(world, { id: "cache-a" });
  const preview = await service.preview("cache-a");
  await service.moveToTrash("cache-a", preview.token);

  const first = await service.cleanupStatus();
  assert.equal(first.totalItems, 1);
  assert.equal(first.cleanup.status, "idle");

  let loadCalls = 0;
  const originalLoad = service._load.bind(service);
  service._load = async (...args) => {
    loadCalls += 1;
    return originalLoad(...args);
  };

  const second = await service.cleanupStatus();
  assert.equal(loadCalls, 0, "缓存命中时不应重新加载元数据");
  assert.deepEqual(second, first);

  const state = await service.state();
  assert.equal(state.totalItems, 1);
  assert.equal(state.trash.length, 1);

  const settings = await service.store.loadSettings();
  await fsp.writeFile(service.store.settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  const third = await service.cleanupStatus();
  assert.ok(loadCalls >= 1, "外部改动文件后应失效并重新加载");
  assert.equal(third.totalItems, 1);
});

test("调度：延后首扫、单飞不重入、统一 5 分钟兜底与 32 位钳制", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.service;

  service.startCleanupRetries();
  assert.notEqual(service.cleanupRetryTimer, null);
  assert.equal(service._sweepPromise, null, "启动首扫应延后，不在 start 调用栈内立即执行");
  assert.equal(service._nextWakeDelayMs, 1500);
  service.stopCleanupRetries();
  assert.equal(service.cleanupRetryTimer, null);

  let checkCalls = 0;
  const originalCheck = service.checkRetentionExpiry.bind(service);
  service.checkRetentionExpiry = async (...args) => {
    checkCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return originalCheck(...args);
  };
  const first = service._runTimedSweep();
  const second = service._runTimedSweep();
  await Promise.all([first, second]);
  assert.equal(checkCalls, 1, "并发触发应复用同一轮单飞扫描");

  const capped = world.newService({ maxTimeoutMs: 1234, idleSweepIntervalMs: 300000 });
  assert.equal(capped._computeNextWakeDelayMs(), 1234);
  const idle = world.newService();
  assert.equal(idle._computeNextWakeDelayMs(), 300000);
});

test("到期提交分片：65 条按 20 条一片分 4 片提交，总数与队列正确", async (t) => {
  const clock = { value: Date.parse("2026-06-01T00:00:00Z") };
  const world = await createWorld({
    serviceOptions: {
      now: () => clock.value,
      monotonicNow: () => clock.value,
    },
  });
  t.after(() => world.cleanup());
  const service = world.newService({
    now: () => clock.value,
    monotonicNow: () => clock.value,
    retentionCommitChunkSize: 20,
  });
  await service.updateRetentionSettings({ retentionDays: 7 });
  for (let i = 0; i < 65; i += 1) {
    await addSession(world, { id: `shard-${i}` });
    const preview = await service.preview(`shard-${i}`);
    await service.moveToTrash(`shard-${i}`, preview.token);
  }
  clock.value += 7 * DAY_MS + 1000;
  const result = await service.checkRetentionExpiry();
  assert.equal(result.expired, 65);
  assert.equal(result.chunks, 4);
  assert.equal(result.removedIds.length, 65);
  const state = await service.state();
  assert.equal(state.totalItems, 0);
  await service.waitForPendingCleanup();
  assert.equal((await service.store.loadPurgeQueue()).entries.length, 0);
});

test("到期提交分片：片间关闭保留期后停止取新片，剩余条目保留", async (t) => {
  const clock = { value: Date.parse("2026-06-01T00:00:00Z") };
  const world = await createWorld({
    serviceOptions: {
      now: () => clock.value,
      monotonicNow: () => clock.value,
    },
  });
  t.after(() => world.cleanup());
  const service = world.newService({
    now: () => clock.value,
    monotonicNow: () => clock.value,
    retentionCommitChunkSize: 1,
  });
  await service.updateRetentionSettings({ retentionDays: 7 });
  for (let i = 0; i < 3; i += 1) {
    await addSession(world, { id: `shard-stop-${i}` });
    const preview = await service.preview(`shard-stop-${i}`);
    await service.moveToTrash(`shard-stop-${i}`, preview.token);
  }
  clock.value += 7 * DAY_MS + 1000;
  let disabled = false;
  const originalCommit = service._commitBatchLocked.bind(service);
  service._commitBatchLocked = async (...args) => {
    const result = await originalCommit(...args);
    if (!disabled) {
      disabled = true;
      void service.updateRetentionSettings({ retentionDays: null }).catch(() => {});
    }
    return result;
  };
  const result = await service.checkRetentionExpiry();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(result.expired, 1);
  assert.equal(result.stoppedReason, "disabled");
  assert.equal((await service.state()).totalItems, 2);
});

test("worker 批扫描：45 条 pending-dir 写盘显著减少，无图片候选跳过保留扫描", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.service;
  for (let i = 0; i < 45; i += 1) {
    await addSession(world, { id: `batch-${i}` });
    const preview = await service.preview(`batch-${i}`);
    await service.moveToTrash(`batch-${i}`, preview.token);
  }

  let queueSaves = 0;
  const originalSave = service.store.savePurgeQueue.bind(service.store);
  service.store.savePurgeQueue = async (queue) => {
    queueSaves += 1;
    return originalSave(queue);
  };
  let rescanCalls = 0;
  const originalRescan = service._rescanForRetainedImages.bind(service);
  service._rescanForRetainedImages = async (...args) => {
    rescanCalls += 1;
    return originalRescan(...args);
  };

  const plan = await service.purgeBatchPlan({ action: "start", scope: "all" });
  await service.confirmPurgeBatch(plan.planId, "batch-p1-request");
  await service.waitForPendingCleanup();

  assert.ok(queueSaves < 15, `45 条批扫描写盘应远少于逐条写盘，实际 ${queueSaves} 次`);
  assert.equal(rescanCalls, 0, "无图片候选批次不应调用保留引用扫描");
  assert.equal((await service.store.loadPurgeQueue()).entries.length, 0);
  assert.equal((await service.state()).totalItems, 0);
});

test("增量扫描缓存：未变化复用，外部修改后重扫", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const image = await addImageObject(world, "incremental-image-1");
  await addSession(world, { id: "incremental-1", lines: [imageReference(image.hash)] });
  const cache = new Map();
  const first = await scanSessionDirectoriesIncremental([world.sessionRoot], cache);
  assert.equal(first.has(image.hash), true);
  assert.equal(cache.size, 1);

  const second = await scanSessionDirectoriesIncremental([world.sessionRoot], cache);
  assert.equal(second.has(image.hash), true);
  assert.equal(cache.size, 1);

  const otherImage = await addImageObject(world, "incremental-image-2");
  await addSession(world, { id: "incremental-2", lines: [imageReference(otherImage.hash)] });
  const third = await scanSessionDirectoriesIncremental([world.sessionRoot], cache);
  assert.equal(third.has(otherImage.hash), true);
  assert.equal(third.has(image.hash), true);
  assert.equal(cache.size, 2);

  const firstLog = path.join(world.sessionRoot, "project-a", "incremental-1", "session.v4.jsonl");
  await fsp.writeFile(firstLog, `${JSON.stringify({ type: "message", content: "changed" })}\n`, "utf8");
  const fourth = await scanSessionDirectoriesIncremental([world.sessionRoot], cache);
  assert.equal(fourth.has(image.hash), false, "文件签名变化后应重扫并移除旧引用");
  assert.equal(fourth.has(otherImage.hash), true);
});

test("增量 storages 扫描：同尺寸外部改写会重扫，符号链接 fail-closed", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const storageDir = path.join(world.dshHome, "storages");
  await fsp.mkdir(storageDir, { recursive: true });
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  const filePath = path.join(storageDir, "state.json");
  const contentA = JSON.stringify({ attachmentId: `sha256:${hashA}` });
  const contentB = JSON.stringify({ attachmentId: `sha256:${hashB}` });
  assert.equal(Buffer.byteLength(contentA), Buffer.byteLength(contentB));
  await fsp.writeFile(filePath, contentA, "utf8");
  const cache = new Map();
  const first = await scanStorageReferencesIncremental(storageDir, cache);
  assert.equal(first.has(hashA), true);
  assert.equal(cache.size, 1);
  const second = await scanStorageReferencesIncremental(storageDir, cache);
  assert.equal(second.has(hashA), true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await fsp.writeFile(filePath, contentB, "utf8");
  const third = await scanStorageReferencesIncremental(storageDir, cache);
  assert.equal(third.has(hashA), false, "同尺寸改写也应触发重扫");
  assert.equal(third.has(hashB), true);

  const linkPath = path.join(storageDir, "link.json");
  await fsp.symlink(filePath, linkPath);
  await assert.rejects(
    scanStorageReferencesIncremental(storageDir, cache),
    (error) => error?.code === "unsafe-storage",
  );
  await fsp.unlink(linkPath);

  const backupPath = path.join(storageDir, "state.backup");
  await fsp.rename(filePath, backupPath);
  await fsp.symlink(backupPath, filePath);
  await assert.rejects(
    scanStorageReferencesIncremental(storageDir, cache),
    (error) => error?.code === "unsafe-storage",
  );
});

test("worker 引用扫描缓存：同一轮复用，epoch 变化后重建缓存", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.service;
  const image = await addImageObject(world, "cache-epoch-image");
  await addSession(world, { id: "cache-epoch", lines: [imageReference(image.hash)] });
  await service.state();
  service._workerActive = true;
  try {
    const epoch = service._mutationEpoch;
    const first = await service._rescanForRetainedImages([], { useCache: true, epoch });
    assert.equal(first.has(image.hash), true);
    const cache = service._retainedScanCache;
    assert.ok(cache && cache.epoch === epoch);
    const second = await service._rescanForRetainedImages([], { useCache: true, epoch });
    assert.equal(service._retainedScanCache, cache, "同一轮同 epoch 应复用缓存");
    assert.equal(second.has(image.hash), true);
    service._mutationEpoch += 1;
    const third = await service._rescanForRetainedImages([], {
      useCache: true,
      epoch: service._mutationEpoch,
    });
    assert.notEqual(service._retainedScanCache, cache, "epoch 变化后必须重建缓存");
    assert.equal(third.has(image.hash), true);
  } finally {
    service._workerActive = false;
    service._retainedScanCache = null;
  }
});

test("状态缓存：dispose 后拒绝清理状态查询", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.service;
  await service.updateRetentionSettings({ retentionDays: 7 });
  const status = await service.cleanupStatus();
  assert.equal(status.retention.retentionDays, 7);
  const service2 = world.newService();
  service2.dispose();
  await assert.rejects(service2.cleanupStatus(), (error) => error?.code === "recycle-unloading");
  assert.equal(await exists(service.store.settingsPath), true);
});

test("调度器按 maxTimeoutMs 分段重挂，并清理 worker 定时器", async (t) => {
  const world = await createWorld();
  t.after(() => world.cleanup());
  const service = world.newService({
    maxTimeoutMs: 40,
    startupSweepDelayMs: 0,
    idleSweepIntervalMs: 1000,
  });
  let sweeps = 0;
  const originalCheck = service.checkRetentionExpiry.bind(service);
  service.checkRetentionExpiry = async (...args) => {
    sweeps += 1;
    return originalCheck(...args);
  };
  service.startCleanupRetries();
  await new Promise((resolve) => setTimeout(resolve, 140));
  service.stopCleanupRetries();
  assert.ok(sweeps >= 2, `expected multiple clamped wakeups, got ${sweeps}`);
  service._scheduleWorker();
  assert.notEqual(service._workerScheduleTimer, null);
  await service.dispose();
  assert.equal(service.cleanupRetryTimer, null);
  assert.equal(service._workerScheduleTimer, null);
});
