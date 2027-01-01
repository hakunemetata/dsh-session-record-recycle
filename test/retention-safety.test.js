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

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BASE = Date.parse("2026-06-01T00:00:00Z");
const iso = (ms) => new Date(ms).toISOString();

async function fixture(t) {
  const clock = { wall: BASE, mono: 0 };
  const world = await createWorld({ serviceOptions: {
    now: () => clock.wall,
    monotonicNow: () => clock.mono,
  } });
  t.after(() => world.cleanup());
  return { world, clock, service: world.service, store: world.service.store };
}

async function move(world, id, service = world.service) {
  await addSession(world, { id });
  const preview = await service.preview(id);
  return service.moveToTrash(id, preview.token);
}

test("只读查询评估时钟，暂停事件跨重启保留，正常 tick 解除后新事件不复用旧 ID", async (t) => {
  const { world, clock, service, store } = await fixture(t);
  clock.wall = NaN;
  assert.equal((await service.state()).retention.state, "manual");
  assert.equal((await service.cleanupStatus()).retention.warning, undefined);
  const preview = await service.previewRetentionSettings({ retentionDays: 7 });
  assert.equal(preview.recoveryRequired, true);
  assert.equal(preview.pauseReason, "invalid-time");
  assert.equal(await exists(store.settingsPath), false);

  clock.wall = BASE;
  await service.updateRetentionSettings({ retentionDays: 7 });
  const before = await fsp.readFile(store.settingsPath);
  clock.wall += 2 * MINUTE;
  for (const read of [() => service.state(), () => service.cleanupStatus()]) {
    assert.equal((await read()).retention.state, "active");
  }
  // The preceding queries cannot reset the monotonic anchor.
  clock.wall = BASE + 5 * MINUTE + 1;
  const paused = (await service.state()).retention;
  assert.equal(paused.state, "paused");
  assert.equal(paused.enabled, true);
  assert.equal(paused.pauseReason, "clock-jump");
  assert.deepEqual(await fsp.readFile(store.settingsPath), before);
  assert.deepEqual(await service.checkRetentionExpiry(), { expired: 0, reason: "clock-jump" });
  const fresh = world.newService();
  assert.deepEqual((await fresh.cleanupStatus()).retention, paused);
  assert.equal((await fresh.checkRetentionExpiry()).reason, "clock-jump");
  assert.equal((await store.loadSettings()).clockHighWaterMs, BASE);

  clock.wall = BASE;
  assert.deepEqual((await fresh.state()).retention, paused);
  assert.equal((await fresh.checkRetentionExpiry()).reason, null);
  assert.equal((await fresh.state()).retention.state, "active");
  clock.wall += 5 * MINUTE + 1;
  const next = (await fresh.state()).retention;
  assert.equal(next.pauseReason, "clock-jump");
  assert.notEqual(next.pauseEventId, paused.pauseEventId);
  await assert.rejects(fresh.recoverRetention({ action: "recalibrate", eventId: paused.pauseEventId }),
    assertRecycleError("stale-retention-event"));
});

test("时钟上下限包含等号，离线与同进程单调时钟分别判定", async (t) => {
  const { world, service, clock } = await fixture(t);
  const min = Date.parse("2020-01-01T00:00:00Z");
  for (const wall of [NaN, Infinity, -Infinity, min - 1, min, min + 1]) {
    clock.wall = wall;
    const preview = await service.previewRetentionSettings({ retentionDays: 7 });
    assert.equal(preview.recoveryRequired, !(wall >= min && Number.isFinite(wall)));
  }
  clock.wall = BASE;
  await service.updateRetentionSettings({ retentionDays: 7 });
  for (const [offset, reason] of [
    [-10 * MINUTE - 1, "clock-rollback"], [-10 * MINUTE, undefined], [-10 * MINUTE + 1, undefined],
    [365 * DAY - 1, undefined], [365 * DAY, undefined], [365 * DAY + 1, "clock-jump"],
  ]) {
    clock.wall = BASE + offset;
    assert.equal((await world.newService().state()).retention.pauseReason, reason, String(offset));
  }
  for (const [drift, reason] of [
    [5 * MINUTE - 1, undefined], [5 * MINUTE, undefined], [5 * MINUTE + 1, "clock-jump"],
    [-10 * MINUTE + 1, undefined], [-10 * MINUTE, undefined], [-10 * MINUTE - 1, "clock-rollback"],
  ]) {
    clock.mono = DAY;
    clock.wall = BASE + DAY + drift;
    assert.equal((await service.state()).retention.pauseReason, reason, String(drift));
  }
});

test("启动定时扫描使用原始时间；排队时采样的旧时间不能授权删除", async (t) => {
  const { world, service, clock, store } = await fixture(t);
  await service.updateRetentionSettings({ retentionDays: 7 });
  await move(world, "due");
  clock.wall = BASE + 8 * DAY;
  clock.mono = 8 * DAY;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const loadJournal = store.loadJournal.bind(store);
  store.loadJournal = async () => {
    entered.resolve();
    await release.promise;
    return loadJournal();
  };
  const queued = service.checkRetentionExpiry();
  await entered.promise;
  clock.wall = Infinity;
  release.resolve();
  assert.deepEqual(await queued, { expired: 0, reason: "invalid-time" });
  store.loadJournal = loadJournal;

  const fresh = world.newService();
  clock.wall = NaN;
  fresh.startCleanupRetries();
  fresh.stopCleanupRetries();
  const state = await fresh.state();
  assert.equal(state.totalItems, 1);
  assert.equal(state.retention.pauseReason, "invalid-time");
  assert.equal((await store.loadSettings()).clockHighWaterMs, BASE);
  assert.deepEqual((await store.loadPurgeQueue()).entries, []);
  await assert.rejects(fresh.recoverRetention({ action: "recalibrate", eventId: state.retention.pauseEventId }),
    assertRecycleError("invalid-time"));
  await fresh.waitForPendingCleanup();
});

test("水位按上次落盘累计，短 tick 记录内存水位；写盘失败不提交且下一轮重试", async (t) => {
  const { world, clock, service, store } = await fixture(t);
  await service.updateRetentionSettings({ retentionDays: 7 });
  await move(world, "due");
  for (const elapsed of [20_000, 40_000, 60_000, 60_001]) {
    clock.wall = BASE + elapsed;
    clock.mono = elapsed;
    assert.equal((await service.checkRetentionExpiry()).reason, null);
    assert.equal((await store.loadSettings()).clockHighWaterMs, elapsed <= 60_000 ? BASE : clock.wall);
  }
  clock.wall += 30_000;
  clock.mono += 30_000;
  await service.checkRetentionExpiry();
  clock.wall -= 10 * MINUTE + 1;
  assert.equal((await service.checkRetentionExpiry()).reason, "clock-rollback");
  assert.equal((await store.loadSettings()).clockHighWaterMs, BASE + 60_001);

  clock.wall = BASE + 7 * DAY;
  clock.mono = 7 * DAY;
  const save = store.saveSettings.bind(store);
  const anchor = service._clockAnchor;
  let attempts = 0;
  store.saveSettings = async (settings) => {
    if (settings.clockHighWaterMs === clock.wall && ++attempts === 1) throw new Error("simulated-watermark-io-failure");
    return save(settings);
  };
  assert.deepEqual(await service.checkRetentionExpiry(), { expired: 0, reason: "clock-watermark-persist-failed" });
  assert.equal(service._clockAnchor, anchor);
  assert.equal((await store.loadSettings()).clockHighWaterMs, BASE + 60_001);
  const paused = await service.state();
  assert.equal(paused.totalItems, 1);
  assert.equal(paused.retention.pauseReason, "clock-watermark-persist-failed");
  assert.deepEqual((await world.newService().state()).retention, paused.retention);
  assert.deepEqual((await store.loadPurgeQueue()).entries, []);
  assert.equal(await store.loadJournal(), null);
  assert.equal(attempts, 1);
  assert.equal((await service.checkRetentionExpiry()).expired, 1);
  assert.equal(attempts, 2);
  assert.equal((await store.loadSettings()).clockHighWaterMs, clock.wall);
  assert.equal((await service.state()).retention.state, "active");
  await service.waitForPendingCleanup();
});

test("污染水位、关开与校准：暂停移入无期限，只有当前事件可将全部可见会话从此刻重新计时", async (t) => {
  const { world, clock, service, store } = await fixture(t);
  await service.updateRetentionSettings({ retentionDays: 7 });
  await move(world, "old");
  const polluted = BASE + 300 * DAY;
  await store.saveSettings({ ...await store.loadSettings(), clockHighWaterMs: polluted });
  assert.equal((await service.checkRetentionExpiry()).reason, "clock-rollback");
  const oldEvent = (await service.state()).retention.pauseEventId;
  const noDeadline = await move(world, "during-pause");
  assert.equal(noDeadline.state.trash.find((item) => item.id === noDeadline.itemId).expiresAt, undefined);
  const original = await store.load();
  await assert.rejects(service.updateRetentionSettings({ retentionDays: 30, applyToExisting: true }),
    assertRecycleError("retention-paused"));
  const off = await service.updateRetentionSettings({ retentionDays: null });
  assert.equal(off.retention.state, "manual");
  assert.ok(off.state.trash.every((item) => !Object.hasOwn(item, "expiresAt")));
  assert.equal((await store.loadSettings()).clockHighWaterMs, polluted);

  const fresh = world.newService();
  const preview = await fresh.previewRetentionSettings({ retentionDays: 14 });
  assert.equal(preview.recoveryRequired, true);
  assert.equal(preview.pauseReason, "clock-rollback");
  assert.notEqual(preview.pauseEventId, oldEvent);
  await assert.rejects(fresh.updateRetentionSettings({ retentionDays: 14 }), assertRecycleError("retention-paused"));
  await assert.rejects(fresh.recoverRetention({ action: "recalibrate", eventId: oldEvent, retentionDays: 14 }),
    assertRecycleError("stale-retention-event"));
  assert.equal((await store.loadSettings()).retentionDays, null);
  const result = await fresh.recoverRetention({ action: "recalibrate", eventId: preview.pauseEventId, retentionDays: 14 });
  assert.equal(result.action, "recalibrate");
  assert.equal(result.zeroDeleted, true);
  assert.deepEqual(result.retention, result.state.retention);
  assert.equal(result.retention.state, "active");
  assert.equal(result.retention.policyVersion, off.retention.policyVersion + 1);
  assert.equal((await store.loadSettings()).clockHighWaterMs, clock.wall);
  const manifest = await store.load();
  assert.deepEqual(manifest.items.map((item) => [item.id, item.deletedAt]),
    original.items.map((item) => [item.id, item.deletedAt]));
  for (const item of manifest.items) {
    assert.equal(item.expiresAt, iso(BASE + 14 * DAY));
    assert.equal(item.retentionPolicyVersion, result.retention.policyVersion);
  }
  assert.deepEqual((await store.loadPurgeQueue()).entries, []);
  await assert.rejects(fresh.recoverRetention({ action: "recalibrate", eventId: preview.pauseEventId }),
    assertRecycleError("retention-not-paused"));
});

test("损坏设置仅暂停：显式重置备份原始字节，已有备份不覆盖，重新启用需单独确认", async (t) => {
  const { world, service, store, clock } = await fixture(t);
  await service.updateRetentionSettings({ retentionDays: 7 });
  await move(world, "kept");
  const backup = path.join(store.dataDir, "settings.corrupt.bak");
  const bytes = Buffer.from([0x7b, 0xff, 0xfe]);
  await fsp.writeFile(store.settingsPath, bytes);
  const manifest = await store.load();
  manifest.items[0].expiresAt = false;
  await store.save(manifest);
  const paused = (await service.state()).retention;
  assert.equal(paused.state, "paused");
  assert.equal(paused.retentionDays, null);
  assert.equal(paused.enabled, false);
  assert.match(paused.error, /无法解析回收站设置/);
  assert.equal(paused.isolatedCount, 1);
  assert.deepEqual((await world.newService().cleanupStatus()).retention, paused);
  const preview = await service.previewRetentionSettings({ retentionDays: 30 });
  assert.equal(preview.pauseReason, "invalid-settings");
  assert.equal(preview.recoveryRequired, true);
  assert.equal(preview.pauseEventId, paused.pauseEventId);
  await assert.rejects(service.updateRetentionSettings({ retentionDays: null }), assertRecycleError("invalid-settings"));
  await assert.rejects(service.recoverRetention({ action: "recalibrate", eventId: paused.pauseEventId }),
    assertRecycleError("invalid-settings"));
  clock.wall = NaN;
  await assert.rejects(service.recoverRetention({ action: "reset-settings" }), assertRecycleError("invalid-time"));
  assert.equal(await exists(backup), false);
  assert.deepEqual(await fsp.readFile(store.settingsPath), bytes);

  clock.wall = BASE;
  for (const bad of [bytes, "another broken file"]) {
    await fsp.writeFile(store.settingsPath, bad);
    const result = await service.recoverRetention({ action: "reset-settings" });
    assert.equal(result.action, "reset-settings");
    assert.equal(result.zeroDeleted, true);
    assert.equal(result.retention.state, "manual");
    assert.ok(result.retention.policyVersion >= 1);
    assert.equal(result.retention.isolatedCount, undefined);
    assert.equal(result.state.totalItems, 1);
    assert.equal((await store.loadSettings()).clockHighWaterMs, BASE);
    const [item] = (await store.load()).items;
    assert.equal(hasDeadlineField(item), false);
    assert.deepEqual(await fsp.readFile(backup), bytes);
    assert.equal((await fsp.stat(backup)).mode & 0o777, 0o600);
  }
  clock.wall += 40 * DAY;
  clock.mono += 40 * DAY;
  assert.deepEqual(await service.checkRetentionExpiry(), { expired: 0, reason: "disabled" });
  assert.equal((await service.previewRetentionSettings({ retentionDays: 7 })).recoveryRequired, false);
  assert.equal((await service.state()).retention.state, "manual");
  await assert.rejects(service.recoverRetention({ action: "reset-settings" }), assertRecycleError("settings-valid"));
  assert.deepEqual((await store.loadPurgeQueue()).entries, []);
});

function hasDeadlineField(item) {
  return Object.hasOwn(item, "expiresAt") || Object.hasOwn(item, "retentionPolicyVersion");
}

test("非法期限与未来移入时间按条隔离，其余到期条目含五分钟等号正常提交", async (t) => {
  const { world, service, store } = await fixture(t);
  await service.updateRetentionSettings({ retentionDays: 7 });
  for (const id of ["date", "version", "missing", "future", "limit", "due", "legacy"]) await move(world, id);
  const manifest = await store.load();
  for (const item of manifest.items) {
    item.expiresAt = iso(BASE);
    switch (item.rootId) {
      case "date": item.expiresAt = "broken"; break;
      case "version": item.retentionPolicyVersion = -1; break;
      case "missing": delete item.retentionPolicyVersion; break;
      case "future": item.deletedAt = iso(BASE + 5 * MINUTE + 1); break;
      case "limit": item.deletedAt = iso(BASE + 5 * MINUTE); break;
      case "legacy": delete item.expiresAt; delete item.retentionPolicyVersion; break;
    }
  }
  await store.save(manifest);
  const state = await service.state();
  assert.equal(state.retention.state, "active");
  assert.equal(state.retention.isolatedCount, 4);
  for (const item of state.trash.filter((item) => ["date", "version", "missing", "legacy"].includes(item.rootId))) {
    assert.equal(hasDeadlineField(item), false);
  }
  assert.equal((await service.checkRetentionExpiry()).expired, 2);
  await service.waitForPendingCleanup();
  const kept = await store.load();
  assert.deepEqual(kept.items.map((item) => item.rootId).sort(), ["date", "future", "legacy", "missing", "version"]);
  const repaired = await service.updateRetentionSettings({ retentionDays: 30, applyToExisting: true });
  assert.equal(repaired.retention.isolatedCount, 1);
  assert.ok(repaired.state.trash.every((item) => item.expiresAt === iso(BASE + 30 * DAY)));
  assert.equal((await service.updateRetentionSettings({ retentionDays: null })).retention.isolatedCount, undefined);
});

for (const kind of ["move", "restore"]) {
  test(`未结 ${kind} journal 等待工作区时，到期扫描零提交并保留原日志`, async (t) => {
    const { world, service, store, clock } = await fixture(t);
    await service.updateRetentionSettings({ retentionDays: 7 });
    await move(world, "expires");
    const crash = world.newService({ onStep(step) {
      if (step === `${kind}-after-commit`) throw Object.assign(new Error("stop"), { simulatedCrash: true });
    } });
    if (kind === "move") {
      await assert.rejects(move(world, "pending", crash), /stop/);
    } else {
      const moved = await move(world, "pending");
      await assert.rejects(crash.restore(moved.itemId), /stop/);
    }
    const before = await fsp.readFile(store.journalPath);
    const beforeManifest = await store.load();
    const beforeSettings = await store.loadSettings();
    clock.wall += 8 * DAY;
    world.ctx.workspaceRegistry = undefined;
    const fresh = world.newService();
    assert.deepEqual(await fresh.checkRetentionExpiry(), { expired: 0, reason: "transaction-pending" });
    await assert.rejects(fresh.updateRetentionSettings({ retentionDays: null }),
      assertRecycleError("workspace-registry-unavailable"));
    assert.deepEqual(await fsp.readFile(store.journalPath), before);
    assert.deepEqual(await store.loadSettings(), beforeSettings);
    assert.deepEqual(await store.load(), beforeManifest);
    assert.deepEqual((await store.loadPurgeQueue()).entries, []);
    world.ctx.workspaceRegistry = world.registry;
    assert.equal((await fresh.checkRetentionExpiry()).expired, beforeManifest.items.length);
    await fresh.waitForPendingCleanup();
    assert.equal(await store.loadJournal(), null);
  });
}

for (const operation of ["settings", "disable", "recalibrate", "reset-settings"]) {
  for (const phase of ["journal", "manifest", "settings"]) {
    test(`保留期事务 ${operation} 在 ${phase} 写入后中断，重放完成前禁止到期提交`, async (t) => {
      const { world, service, store, clock } = await fixture(t);
      await service.updateRetentionSettings({ retentionDays: 7 });
      await move(world, "kept");
      const before = await store.load();
      let request;
      const crash = world.newService({ onStep(step) {
        if (step === `retention-after-${phase}`) throw new Error("simulated-stop");
      } });
      if (operation === "reset-settings") {
        await fsp.writeFile(store.settingsPath, "bad settings");
        request = () => crash.recoverRetention({ action: operation });
      } else if (operation === "recalibrate") {
        clock.wall -= 20 * MINUTE;
        const { pauseEventId } = (await crash.state()).retention;
        request = () => crash.recoverRetention({ action: operation, eventId: pauseEventId });
      } else {
        clock.wall += 8 * DAY;
        request = () => crash.updateRetentionSettings({
          retentionDays: operation === "disable" ? null : 30, applyToExisting: true,
        });
      }
      await assert.rejects(request(), /simulated-stop/);
      const ready = await store.loadJournal();
      assert.equal(ready.kind, "retention");
      assert.equal(ready.operation, operation === "disable" ? "settings" : operation);
      assert.deepEqual(await store.load(), phase === "journal" ? before : ready.manifest);
      if (phase === "settings") assert.deepEqual(await store.loadSettings(), ready.settings);
      if (operation === "reset-settings") {
        assert.equal(await fsp.readFile(path.join(store.dataDir, "settings.corrupt.bak"), "utf8"), "bad settings");
      }

      const fresh = world.newService();
      const save = fresh.store.saveSettings.bind(fresh.store);
      fresh.store.saveSettings = async () => { throw new Error("still-read-only"); };
      await assert.rejects(fresh.checkRetentionExpiry(), /still-read-only/);
      await assert.rejects(fresh.updateRetentionSettings({ retentionDays: null }), /still-read-only/);
      assert.deepEqual(await store.loadJournal(), ready);
      assert.deepEqual((await store.loadPurgeQueue()).entries, []);
      fresh.store.saveSettings = save;
      const state = await fresh.state();
      assert.deepEqual(await store.load(), ready.manifest);
      assert.deepEqual(await store.loadSettings(), ready.settings);
      assert.equal(await store.loadJournal(), null);
      assert.equal(state.totalItems, 1);
      assert.equal(state.revision, before.revision + 1);
      assert.equal(state.retention.policyVersion, operation === "reset-settings" ? 1 : 2);
      assert.equal(state.trash[0].deletedAt, before.items[0].deletedAt);
      if (operation === "disable" || operation === "reset-settings") {
        assert.equal(state.retention.state, "manual");
        assert.equal(hasDeadlineField(ready.manifest.items[0]), false);
      } else {
        assert.equal(state.retention.state, "active");
        assert.equal(state.trash[0].expiresAt, iso(clock.wall + (operation === "settings" ? 30 : 7) * DAY));
      }
      assert.deepEqual(await world.newService().state(), state);
      assert.equal((await fresh.checkRetentionExpiry()).expired, 0);
      assert.deepEqual((await store.loadPurgeQueue()).entries, []);
      assert.equal(await exists(path.join(store.trashDir, before.items[0].id)), true);
    });
  }
}

test("回拨只暂停新的到期提交，已提交目录继续清理，单调时钟按完整退避重试", async (t) => {
  const { world, service, store, clock } = await fixture(t);
  await service.updateRetentionSettings({ retentionDays: 7 });
  await move(world, "visible");
  const committedImage = await addImageObject(world, "rollback-committed-image");
  await addSession(world, { id: "committed", lines: [imageReference(committedImage.hash)] });
  const committedPreview = await service.preview("committed");
  const committed = await service.moveToTrash("committed", committedPreview.token);
  const broken = await addSession(world, { id: "broken", lines: ["{invalid"] });
  await service.purge(committed.itemId);
  await service.dispose();
  clock.wall -= 20 * MINUTE;
  const fresh = world.newService();
  assert.equal((await fresh.checkRetentionExpiry()).reason, "clock-rollback");
  await fresh.waitForPendingCleanup();
  assert.equal(await exists(path.join(store.trashDir, committed.itemId)), false);
  const [retry] = (await store.loadPurgeQueue()).entries;
  assert.equal(retry.stage, "pending-cleanup");
  assert.equal(retry.attempts, 1);
  await fsp.writeFile(broken.logPath, "");
  clock.wall -= DAY;
  clock.mono += 29_999;
  await fresh.waitForPendingCleanup();
  assert.deepEqual((await store.loadPurgeQueue()).entries, [retry]);
  clock.mono += 1;
  await fresh.waitForPendingCleanup();
  assert.deepEqual((await store.loadPurgeQueue()).entries, []);
  const state = await fresh.state();
  assert.equal(state.retention.pauseReason, "clock-rollback");
  assert.deepEqual(state.trash.map((item) => item.rootId), ["visible"]);
});

test("水位 rename 后报错仍零提交，重启读回暂停事件并重新持久化后才提交", async (t) => {
  const { world, service, store, clock } = await fixture(t);
  await service.updateRetentionSettings({ retentionDays: 7 });
  await move(world, "kept");
  clock.wall += 7 * DAY;
  clock.mono += 7 * DAY;
  const save = store.saveSettings.bind(store);
  store.saveSettings = async (settings) => {
    await save(settings);
    if (settings.clockHighWaterMs === clock.wall) throw new Error("fsync-after-rename");
  };
  assert.deepEqual(await service.checkRetentionExpiry(), { expired: 0, reason: "clock-watermark-persist-failed" });
  const paused = (await service.state()).retention;
  assert.equal(paused.pauseReason, "clock-watermark-persist-failed");
  assert.equal((await store.loadSettings()).clockHighWaterMs, BASE);
  assert.equal((await store.load()).items.length, 1);
  assert.deepEqual((await store.loadPurgeQueue()).entries, []);
  await service.dispose();
  const fresh = world.newService();
  assert.deepEqual((await fresh.state()).retention, paused);
  let writes = 0;
  const retry = fresh.store.saveSettings.bind(fresh.store);
  fresh.store.saveSettings = async (settings) => { writes++; await retry(settings); };
  assert.equal((await fresh.checkRetentionExpiry()).expired, 1);
  assert.equal(writes, 1);
  assert.equal((await fresh.state()).retention.state, "active");
  await fresh.waitForPendingCleanup();
});

test("保留期日志清除后 fsync 报错可再重放，相异的会话快照拒绝回写", async (t) => {
  const { world, service, store } = await fixture(t);
  await move(world, "kept");
  const original = await store.load();
  const clear = store.clearJournal.bind(store);
  store.clearJournal = async () => {
    await clear();
    throw new Error("fsync-after-unlink");
  };
  await assert.rejects(service.updateRetentionSettings({ retentionDays: 7, applyToExisting: true }), /fsync-after-unlink/);
  const journal = await store.loadJournal();
  assert.equal(journal.operation, "settings");
  const changed = structuredClone(original);
  changed.items[0].members[0].relative = "project-b/kept";
  await store.save(changed);
  const fresh = world.newService();
  await assert.rejects(fresh.checkRetentionExpiry(), assertRecycleError("journal-recovery-ambiguous"));
  assert.deepEqual(await store.load(), changed);
  assert.deepEqual(await store.loadJournal(), journal);
  assert.deepEqual((await store.loadPurgeQueue()).entries, []);
  await store.save(original);
  const state = await fresh.state();
  assert.equal(state.totalItems, 1);
  assert.equal(state.retention.state, "active");
  assert.equal(await store.loadJournal(), null);
});
