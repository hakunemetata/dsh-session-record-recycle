import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { apply as applyPlugin } from "../index.js";
import { addImageObject, addSession, createWorld, exists, imageReference } from "./helpers.js";

const API_PREFIX = "/dsh-session-record-recycle/api";
const OWNER = { principal: { kind: "owner" } };

test("package metadata: engines.dsh covers the verified DSH compatibility range", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.engines.dsh, ">=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-alpha.1");
  assert.equal(pkg.version, "2.1.0");
});

class FakeResponse {
  constructor() {
    this.status = undefined;
    this.headers = {};
    this.chunks = [];
  }

  writeHead(status, headers = {}) {
    this.status = status;
    Object.assign(this.headers, headers);
  }

  end(chunk) {
    if (chunk !== undefined) this.chunks.push(Buffer.from(chunk));
  }

  get text() {
    return Buffer.concat(this.chunks).toString("utf8");
  }

  get json() {
    return JSON.parse(this.text);
  }
}

function mountPlugin(world, options = {}, connection) {
  const routes = [];
  const listeners = new Map();
  const disposers = [];
  const ctx = {
    ...world.ctx,
    ...(connection === undefined ? {} : { connection }),
    on(event, listener) {
      const registered = listeners.get(event) ?? new Set();
      registered.add(listener);
      listeners.set(event, registered);
      return () => registered.delete(listener);
    },
    effect(callback) {
      disposers.unshift(callback());
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
  };
  applyPlugin(ctx, { ...world.serviceOptions, ...options });
  assert.equal(routes.length, 1);
  const fire = (event, payload) => {
    for (const listener of listeners.get(event) ?? []) listener(payload);
  };
  return {
    world, ctx, route: routes[0], routes, fire,
    dispose: () => Promise.all(disposers.splice(0).map((dispose) => dispose())),
  };
}

async function setupServer(t, { connection } = {}) {
  const world = await createWorld();
  const plugin = mountPlugin(world, {}, connection);
  t.after(async () => {
    await plugin.dispose();
    await world.cleanup();
  });
  return plugin;
}

async function call(route, options = {}) {
  const method = options.method ?? "GET";
  const url = options.url ?? `${API_PREFIX}/state`;
  const hasBody = options.body !== undefined;
  const payload = hasBody
    ? Buffer.isBuffer(options.body)
      ? options.body
      : Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body))
    : undefined;
  const req = Readable.from(payload === undefined ? [] : [payload]);
  req.method = method;
  req.url = url;
  req.headers = {
    ...(hasBody ? { "content-type": options.contentType ?? "application/json" } : {}),
    ...(options.headers ?? {}),
  };
  const res = new FakeResponse();
  const peer = "peer" in options ? options.peer : OWNER;
  await route.handler(req, res, peer);
  let json;
  try {
    json = res.json;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, body: json, text: res.text };
}

async function waitFor(check) {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition was not met before timeout");
}

test("apply 注册 owner 鉴权的 prefix 路由", async (t) => {
  const { route, ctx } = await setupServer(t);
  assert.equal(route.kind, "prefix");
  assert.equal(route.path, API_PREFIX);
  assert.equal(route.auth, "required");
  assert.equal(typeof route.handler, "function");
  assert.equal(typeof ctx.webServer.register, "function");
});

test("管理路由只接受 owner，保护尚未处理的回收站，并允许原样禁用", async (t) => {
  const world = await createWorld();
  let plugin;
  t.after(async () => { await plugin?.dispose(); await world.cleanup(); });
  await addSession(world, { id: "root", lines: [{ type: "message", content: "keep" }] });
  const preview = await world.service.preview("root");
  const moved = await world.service.moveToTrash("root", preview.token);
  const starting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const calls = [];
  world.ctx.pluginManager = {
    async setBundleEnabled(...args) {
      calls.push(args);
      starting.resolve();
      await resume.promise;
      return { application: "applied" };
    },
    async removeBundle(...args) { calls.push(args); return { application: "applied" }; },
  };
  plugin = mountPlugin(world);
  const manage = (body, peer = OWNER) => call(plugin.route, {
    method: "POST", url: `${API_PREFIX}/manage`, body, peer,
  });
  assert.equal((await manage({ action: "disable", option: "keep" }, { principal: { kind: "guest" } })).status, 403);
  assert.equal((await manage({ action: "uninstall", option: "keep" })).status, 400);
  assert.equal((await manage({ action: "uninstall", option: "restore" })).body.code, "trash-not-empty");
  assert.deepEqual(calls, []);

  const disabling = manage({ action: "disable", option: "keep", target: "another-plugin" });
  try {
    assert.equal(await Promise.race([starting.promise, disabling]), undefined);
    const blocked = await call(plugin.route, {
      method: "POST", url: `${API_PREFIX}/restore`, body: { id: moved.itemId },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "plugin-management-pending");
  } finally {
    resume.resolve();
    await disabling;
  }
  assert.equal((await disabling).body.result.application, "applied");
  assert.deepEqual(calls, [["dsh-session-record-recycle", false]]);
  assert.equal((await world.service.state()).totalItems, 1);
});

test("卸载管理请求允许 DSH 等待插件销毁，不会与事务队列互相等待", { timeout: 3000 }, async (t) => {
  const world = await createWorld();
  let plugin;
  t.after(async () => { await plugin?.dispose(); await world.cleanup(); });
  const calls = [];
  world.ctx.pluginManager = {
    async removeBundle(name) {
      calls.push(name);
      await plugin.dispose();
      return { application: "applied" };
    },
  };
  plugin = mountPlugin(world);
  const result = await call(plugin.route, {
    method: "POST", url: `${API_PREFIX}/manage`, body: { action: "uninstall", option: "restore" },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(calls, ["dsh-session-record-recycle"]);
});

test("永久删除后若仍有后台清理待重试，管理路由不会卸载插件", async (t) => {
  const world = await createWorld();
  let plugin;
  t.after(async () => { await plugin?.dispose(); await world.cleanup(); });
  const image = await addImageObject(world, "management-pending");
  await addSession(world, { id: "root", lines: [imageReference(image.hash)] });
  const preview = await world.service.preview("root");
  const { itemId } = await world.service.moveToTrash("root", preview.token);
  await addSession(world, { id: "other", lines: ["{broken"] });
  await world.service.purge(itemId);
  await world.service.waitForPendingCleanup();
  assert.equal((await world.service.state()).cleanup.status, "retry-pending");
  const calls = [];
  world.ctx.pluginManager = {
    async removeBundle(name) { calls.push(name); return { application: "applied" }; },
  };
  plugin = mountPlugin(world);
  const result = await call(plugin.route, {
    method: "POST", url: `${API_PREFIX}/manage`, body: { action: "uninstall", option: "purge" },
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "cleanup-not-complete");
  assert.equal(await exists(image.objectPath), true);
  assert.deepEqual(calls, []);
});

test("重载时等待已开始的恢复，旧路由拒绝新操作", async (t) => {
  const world = await createWorld();
  let old;
  let fresh;
  let restore;
  let state;
  const renamed = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.after(async () => {
    resume.resolve();
    await restore;
    await state;
    await old?.dispose();
    await fresh?.dispose();
    await world.cleanup();
  });
  const root = await addSession(world, { id: "root", lines: [{ type: "message", content: "root" }] });
  const preview = await world.service.preview("root");
  const { itemId } = await world.service.moveToTrash("root", preview.token);
  old = mountPlugin(world, {
    async onStep(name) {
      if (name === "restore-after-rename") {
        renamed.resolve();
        await resume.promise;
      }
    },
  });
  const restoreRequest = { method: "POST", url: `${API_PREFIX}/restore`, body: { id: itemId } };
  restore = call(old.route, restoreRequest);
  assert.equal(await Promise.race([renamed.promise, restore]), undefined);

  // Simulate a Host starting the next instance before awaiting disposal.
  let drained = false;
  const disposing = old.dispose().then(() => { drained = true; });
  const { store } = world.newService();
  const loadJournal = store.loadJournal.bind(store);
  let checked = false;
  store.loadJournal = () => {
    checked = true;
    return loadJournal();
  };
  fresh = mountPlugin(world, { store });
  state = call(fresh.route);
  try {
    const rejected = call(old.route, restoreRequest);
    const beforeDrain = await Promise.race([rejected, disposing]);
    assert.equal(drained, false);
    assert.equal(beforeDrain.status, 503);
    assert.equal(beforeDrain.body.code, "recycle-unloading");
    assert.equal(checked, false, "新实例尚未读取旧事务的 journal");
    assert.equal(await exists(root.logPath), true);
  } finally {
    resume.resolve();
    await disposing;
  }

  assert.equal((await restore).status, 200);
  assert.equal((await state).body.result.totalItems, 0);
  assert.equal(checked, true);
  assert.equal(await exists(world.service.store.journalPath), false);
  assert.equal(await readFileSync(root.logPath, "utf8"), root.text);
});

test("HTTP 全链路：preview → move → state → restore → preview → move → purge", async (t) => {
  const { world, route } = await setupServer(t);
  const root = await addSession(world, {
    id: "root",
    lines: [{ type: "message", content: "root" }],
  });
  await addSession(world, {
    id: "sub",
    origin: "subagent",
    parentSession: "root",
    lines: [{ type: "message", content: "sub" }],
  });

  const preview = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/preview`,
    body: { sessionId: "root", sessionLabel: "  我的会话  " },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(preview.headers["cache-control"], "no-store");
  assert.equal(preview.body.ok, true);
  assert.equal(preview.body.result.canDelete, true);
  assert.equal(preview.body.result.sessionCount, 2);
  assert.equal(preview.body.result.subagentCount, 1);
  assert.equal(preview.body.result.rootLabel, "我的会话");

  const moved = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/move`,
    body: { sessionId: "root", token: preview.body.result.token, sessionLabel: "我的会话" },
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.ok, true);
  assert.equal(moved.body.result.state.totalItems, 1);
  assert.equal(await exists(root.dir), false);

  const state = await call(route);
  assert.equal(state.status, 200);
  assert.equal(state.body.result.totalItems, 1);
  assert.equal(state.body.result.trash[0].rootId, "root");
  assert.equal(state.body.result.trash[0].sessionCount, 2);

  const restored = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/restore`,
    body: { id: moved.body.result.itemId },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.result.restored.length, 2);
  assert.equal(await exists(root.logPath), true);
  assert.equal((await call(route)).body.result.totalItems, 0);

  const again = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/preview`,
    body: { sessionId: "root" },
  });
  assert.equal(again.status, 200);
  // 恢复后的会话元数据与最初完全一致，因此确定性预览令牌也一致。
  assert.equal(again.body.result.token, preview.body.result.token);
  const movedAgain = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/move`,
    body: { sessionId: "root", token: again.body.result.token },
  });
  assert.equal(movedAgain.status, 200);
  const purged = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/purge`,
    body: { id: movedAgain.body.result.itemId },
  });
  assert.equal(purged.status, 200);
  assert.equal(purged.body.result.removedImageCount, 0);
  assert.equal(purged.body.result.state.totalItems, 0);
  assert.equal(await exists(root.dir), false);
});

test("鉴权：无 peer 且无认证服务为 503；非 owner 为 403；旧 connection.admit 路径也校验 owner", async (t) => {
  const { route, ctx } = await setupServer(t);
  const missing = await call(route, { peer: undefined });
  assert.equal(missing.status, 503);
  assert.equal(missing.body.code, "auth-unavailable");
  const missingWithNoConnection = await call(route, { peer: null });
  assert.equal(missingWithNoConnection.status, 401);
  assert.equal(missingWithNoConnection.body.code, "unauthorized");

  const notOwner = await call(route, { peer: { principal: { kind: "guest" } } });
  assert.equal(notOwner.status, 403);
  assert.equal(notOwner.body.code, "forbidden");

  ctx.connection = { admit: () => ({ rejection: 401 }) };
  const rejected401 = await call(route, { peer: undefined });
  assert.equal(rejected401.status, 401);
  assert.equal(rejected401.body.code, "unauthorized");

  ctx.connection = { admit: () => ({ rejection: 403 }) };
  const rejected403 = await call(route, { peer: undefined });
  assert.equal(rejected403.status, 403);
  assert.equal(rejected403.body.code, "forbidden");

  ctx.connection = { admit: () => ({ peer: { principal: { kind: "other" } } }) };
  const admittedOther = await call(route, { peer: undefined });
  assert.equal(admittedOther.status, 403);
  assert.equal(admittedOther.body.code, "forbidden");

  ctx.connection = { admit: () => ({ peer: OWNER }) };
  const admittedOwner = await call(route, { peer: undefined });
  assert.equal(admittedOwner.status, 200);
  assert.equal(admittedOwner.body.ok, true);

  ctx.connection = { admit: () => { throw new Error("admit failed"); } };
  const authError = await call(route, { peer: undefined });
  assert.equal(authError.status, 403);
  assert.equal(authError.body.code, "auth-error");

  ctx.connection = { admit: () => null };
  const nullAdmission = await call(route, { peer: undefined });
  assert.equal(nullAdmission.status, 401);
  assert.equal(nullAdmission.body.code, "unauthorized");
});

test("请求校验：content-type、坏 JSON、非对象 body、字段与 64 KiB 大小限制", async (t) => {
  const { world, route } = await setupServer(t);
  await addSession(world, { id: "root" });
  const previewUrl = `${API_PREFIX}/preview`;

  const noType = await call(route, {
    method: "POST",
    url: previewUrl,
    body: { sessionId: "root" },
    headers: { "content-type": "text/plain" },
  });
  assert.equal(noType.status, 415);
  assert.equal(noType.body.code, "content-type-required");

  const badJson = await call(route, {
    method: "POST",
    url: previewUrl,
    body: "{not json",
    contentType: "application/json",
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.code, "invalid-json");

  const arrayBody = await call(route, {
    method: "POST",
    url: previewUrl,
    body: "[]",
  });
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.body.code, "invalid-body");

  const missingField = await call(route, { method: "POST", url: previewUrl, body: {} });
  assert.equal(missingField.status, 400);
  assert.equal(missingField.body.code, "invalid-argument");

  const tooLong = await call(route, {
    method: "POST",
    url: previewUrl,
    body: { sessionId: "a".repeat(301) },
  });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.code, "invalid-argument");

  const tooLarge = await call(route, {
    method: "POST",
    url: previewUrl,
    body: Buffer.alloc(64 * 1024 + 1, 0x20),
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.code, "body-too-large");

  const emptyJson = await call(route, {
    method: "POST",
    url: previewUrl,
    body: "",
    contentType: "application/json",
  });
  assert.equal(emptyJson.status, 400);
  assert.equal(emptyJson.body.code, "invalid-argument");
});

test("HTTP 错误映射：未知路径/方法为 404，service 错误保留 code 与状态", async (t) => {
  const { world, route } = await setupServer(t);
  await addSession(world, { id: "root" });

  const unknownGet = await call(route, { url: `${API_PREFIX}/does-not-exist` });
  assert.equal(unknownGet.status, 404);
  assert.equal(unknownGet.body.code, "not-found");

  const unknownPost = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/does-not-exist`,
    body: {},
  });
  assert.equal(unknownPost.status, 404);
  assert.equal(unknownPost.body.code, "not-found");

  const previewWithGet = await call(route, { url: `${API_PREFIX}/preview` });
  assert.equal(previewWithGet.status, 404);

  const unknownSession = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/preview`,
    body: { sessionId: "missing-session" },
  });
  assert.equal(unknownSession.body.ok, false);
  assert.equal(unknownSession.body.code, "session-not-found");
  assert.ok(unknownSession.status >= 400 && unknownSession.status < 500);

  const invalidToken = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/move`,
    body: { sessionId: "root", token: "bad" },
  });
  assert.equal(invalidToken.status, 400);
  assert.equal(invalidToken.body.code, "invalid-preview-token");

  const missingRestoreId = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/restore`,
    body: {},
  });
  assert.equal(missingRestoreId.status, 400);
  assert.equal(missingRestoreId.body.code, "invalid-argument");
});

test("GET state 忽略查询串，错误响应也不缓存且是 JSON", async (t) => {
  const { route } = await setupServer(t);
  const state = await call(route, { url: `${API_PREFIX}/state?time=${Date.now()}` });
  assert.equal(state.status, 200);
  assert.equal(state.body.ok, true);
  assert.equal(state.body.result.totalItems, 0);
  assert.equal(state.headers["cache-control"], "no-store");
  assert.match(state.headers["content-type"], /^application\/json/);

  const missing = await call(route, { url: `${API_PREFIX}/missing` });
  assert.equal(missing.headers["cache-control"], "no-store");
  assert.match(missing.headers["content-type"], /^application\/json/);
});

test("卸载或更新事件不会自动清空回收站（卸载默认保留）", async (t) => {
  const { world, route, fire } = await setupServer(t);
  const image = await addImageObject(world, "uninstall-must-not-wipe");
  await addSession(world, {
    id: "root",
    lines: [imageReference(image.hash)],
  });
  const preview = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/preview`,
    body: { sessionId: "root" },
  });
  const moved = await call(route, {
    method: "POST",
    url: `${API_PREFIX}/move`,
    body: { sessionId: "root", token: preview.body.result.token },
  });
  assert.equal(moved.body.result.state.totalItems, 1);

  const operation = {
    id: "op-1",
    reason: "remove",
    stage: "remove",
    target: "dsh-session-record-recycle",
    phase: "started",
  };
  for (const step of ["removing", "restoring"]) {
    fire("plugin-manager/update-state", { requestId: `update-${step}`, step });
    fire("plugin-manager/operation", operation);
  }
  fire("plugin-manager/operation", { ...operation, phase: "settled" });
  fire("plugin-manager/operation", { ...operation, reason: "plugin" });
  fire("plugin-manager/operation", { ...operation, target: "another-plugin" });
  fire("plugin-manager/operation", operation);
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.equal((await call(route)).body.result.totalItems, 1);
  assert.equal(await exists(image.objectPath), true);
  assert.equal(await exists(path.join(world.sessionRoot, "project-a", "root")), false);
});
