import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CLIENT_PATH = fileURLToPath(new URL("../client.js", import.meta.url));
const API = "/dsh-session-record-recycle/api";
const TOKEN = "a".repeat(64);

const EMPTY_STATE = { trash: [], totalItems: 0, totalSessions: 0, totalBytes: 0 };
const ITEM = {
  id: "item-1",
  rootId: "root",
  rootLabel: "测试会话",
  deletedAt: "2026-12-20T02:00:00.000Z",
  sessionCount: 2,
  sessionIds: ["root", "sub"],
  sizeBytes: 2048,
};
const STATE_WITH_ITEM = {
  trash: [ITEM],
  totalItems: 1,
  totalSessions: 2,
  totalBytes: 2048,
};
const PLAN = {
  rootId: "root",
  rootLabel: "测试会话",
  token: TOKEN,
  canDelete: true,
  blockers: [],
  sessionIds: ["root", "sub"],
  sessionCount: 2,
  subagentCount: 1,
  totalBytes: 2048,
  members: [
    { sessionId: "root", origin: null, isRoot: true, sizeBytes: 1024 },
    { sessionId: "sub", origin: "subagent", isRoot: false, sizeBytes: 1024 },
  ],
};

function loadClient({ withReactDom = false } = {}) {
  let definition;
  const window = {
    __ModuleLoader__: {
      load(value) {
        definition = value;
      },
    },
  };
  new Function("window", fs.readFileSync(CLIENT_PATH, "utf8"))(window);
  assert.equal(definition.id, "dsh-session-record-recycle");

  const Fragment = Symbol("Fragment");
  const Portal = Symbol("Portal");
  const portals = [];
  const React = {
    Fragment,
    createElement(type, props, ...children) {
      const value = { ...(props ?? {}) };
      if (children.length === 1) value.children = children[0];
      else if (children.length > 1) value.children = children;
      return { type, props: value };
    },
    useEffect() {},
    useRef(value) {
      return { current: value };
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
    useState(value) {
      return [value, () => {}];
    },
  };
  const ReactDOM = {
    createPortal(children, container) {
      portals.push({ children, container });
      return { type: Portal, props: { children, container } };
    },
  };
  const required = [];
  const plugin = definition.factory((name) => {
    required.push(name);
    if (name === "react") return React;
    if (name === "react-dom" && withReactDom) return ReactDOM;
    throw new Error(`unexpected require: ${name}`);
  });
  assert.deepEqual(required, ["react", "react-dom"]);
  return { definition, plugin, React, Portal, portals };
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node.type === "function") return textOf(node.type(node.props));
  if (typeof node.type === "symbol") return textOf(node.props?.children);
  return textOf(node.props?.children);
}

function containsElement(node, elementType) {
  if (!node) return false;
  if (Array.isArray(node)) return node.some((child) => containsElement(child, elementType));
  if (typeof node === "string" || typeof node === "number") return false;
  if (typeof node.type === "function") return containsElement(node.type(node.props), elementType);
  if (node.type === elementType) return true;
  return containsElement(node.props?.children, elementType);
}

function findNode(node, predicate) {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (typeof node === "string" || typeof node === "number") return null;
  if (typeof node.type === "function") return findNode(node.type(node.props), predicate);
  if (predicate(node)) return node;
  return findNode(node.props?.children, predicate);
}

function countNodes(node, predicate) {
  if (!node || typeof node === "string" || typeof node === "number") return 0;
  if (Array.isArray(node)) return node.reduce((sum, child) => sum + countNodes(child, predicate), 0);
  if (typeof node.type === "function") return countNodes(node.type(node.props), predicate);
  return (predicate(node) ? 1 : 0) + countNodes(node.props?.children, predicate);
}

function makeCtx({ current = "root" } = {}) {
  const calls = {
    clearMain: 0,
    startSession: 0,
    sessionsClear: 0,
    refreshSessions: 0,
    refreshWorkspaces: 0,
  };
  const ctx = {
    uiWorkspace: {
      mainReference: current ? { sessionId: current } : null,
      selection: { getSnapshot: () => null },
      clearMain() {
        calls.clearMain += 1;
      },
      startSession() {
        calls.startSession += 1;
      },
    },
    sessions: {
      list: { getSnapshot: () => null },
      clear() {
        calls.sessionsClear += 1;
      },
      refresh() {
        calls.refreshSessions += 1;
      },
    },
    workspaces: {
      refresh() {
        calls.refreshWorkspaces += 1;
      },
    },
  };
  return { ctx, calls };
}

function mockFetch(t, handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method ?? "GET",
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      headers: init.headers,
      credentials: init.credentials,
    };
    calls.push(call);
    const reply = await handler(call, calls.length - 1);
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    const payload = reply.payload ?? { ok: true, result: reply.result };
    return {
      ok: reply.ok ?? (status >= 200 && status < 300),
      status,
      text: async () => reply.raw ?? JSON.stringify(payload),
    };
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return calls;
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function apiPath(url) {
  return url.startsWith(API) ? url.slice(API.length) : url;
}

function quietWarnings(t) {
  const fn = t.mock.method(console, "warn", () => {});
  return fn;
}

test("客户端按 ModuleLoader 形式加载，仅按需 require react 与可选 react-dom", () => {
  const { plugin, React } = loadClient();
  assert.deepEqual(plugin.inject, ["slots", "sessions", "workspaces", "uiWorkspace"]);
  assert.equal(typeof plugin.apply, "function");
  assert.equal(typeof plugin.__testing.RecycleStore, "function");
  assert.equal(typeof plugin.__testing.getStore, "function");
  assert.equal(typeof React.createElement, "function");
});

test("OverlayRoot 在可用 react-dom 与 document.body 时通过 Portal 挂载弹窗与 Toast，避免被 shell.overlay 层叠上下文截断", (t) => {
  const { plugin, portals } = loadClient({ withReactDom: true });
  const fakeBody = { tagName: "BODY" };
  const originalDocument = globalThis.document;
  globalThis.document = { body: fakeBody };
  t.after(() => {
    globalThis.document = originalDocument;
  });

  const { ctx } = makeCtx();
  ctx.slots = { inject() {}, register() {} };
  mockFetch(t, () => ({ result: STATE_WITH_ITEM }));
  plugin.apply(ctx);
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());

  store.emit({
    dialog: { type: "trash" },
    trash: STATE_WITH_ITEM,
    toast: { id: 1, kind: "success", text: "已移入回收站" },
  });

  const tree = plugin.__testing.OverlayRoot();
  assert.equal(portals.length, 2, "弹窗与 Toast 均应通过 createPortal 挂载到 document.body");
  assert.equal(portals[0].container, fakeBody);
  assert.equal(portals[1].container, fakeBody);
  assert.match(textOf(tree), /会话回收站/);
  assert.match(textOf(tree), /已移入回收站/);
  assert.match(tree.props.children[0].props.dangerouslySetInnerHTML.__html, /-webkit-app-region:\s*no-drag/);
});

test("客户端声明 sessions/workspaces/uiWorkspace 注入，确认删除后清空主面板不会缺注入", () => {
  const { plugin } = loadClient();
  for (const service of ["sessions", "workspaces", "uiWorkspace"]) {
    assert.ok(
      plugin.inject.includes(service),
      `client plugin must inject ${service} before reading it from ctx`,
    );
  }
});

test("formatBytes / formatTime / shortId 处理边界值", () => {
  const { plugin } = loadClient();
  const { formatBytes, formatTime, shortId } = plugin.__testing;
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(-1), "0 B");
  assert.equal(formatBytes(Number.NaN), "0 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1024), "1.0 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(10 * 1024), "10 KB");
  assert.equal(formatBytes(1024 * 1024), "1.0 MB");
  assert.equal(formatTime("not-a-date"), "not-a-date");
  assert.equal(formatTime(undefined), "");
  assert.equal(shortId("short"), "short");
  assert.equal(shortId("a".repeat(30)).length, 19);
  assert.ok(shortId("a".repeat(30)).includes("…"));
  assert.equal(shortId(undefined), "");
});

test("apply 注册会话、回收站和插件详情 slot，并拉取 state", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, ({ url }) => {
    assert.equal(apiPath(url), "/state");
    return { result: STATE_WITH_ITEM };
  });
  const { ctx } = makeCtx();
  const injected = [];
  const registered = [];
  ctx.slots = {
    inject(name, factory) {
      injected.push(name);
      factory();
    },
    register(meta, component) {
      registered.push({ meta, component });
      return () => {};
    },
  };

  plugin.apply(ctx);
  await flush();

  assert.deepEqual(injected, [
    "sidebar.workspaces.session.menu.item",
    "sidebar.footer.action",
    "shell.overlay",
    "plugins.detail.actions",
  ]);
  assert.deepEqual(
    registered.map(({ meta }) => [meta.name, meta.id, meta.order]),
    [
      ["sidebar.workspaces.session.menu.item", "dsh-session-record-recycle.delete", 50],
      ["sidebar.footer.action", "dsh-session-record-recycle.footer", 50],
      ["shell.overlay", "dsh-session-record-recycle.overlay", 50],
      ["plugins.detail.actions", "dsh-session-record-recycle.management", 50],
    ],
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  const actions = registered.at(-1).component;
  assert.equal(actions({ subject: { kind: "bundle", pkg: { name: "another-plugin", enabled: true } } }), null);
  assert.match(textOf(actions({ subject: { kind: "bundle",
    pkg: { name: "dsh-session-record-recycle", enabled: true, installed: true, official: false } } })), /禁用选项卸载选项/);
  assert.equal(plugin.__testing.getStore().getSnapshot().trash.totalItems, 1);
  plugin.__testing.getStore().dispose();
});

test("禁用与卸载向导分别默认保留和恢复，卸载在恢复成功后提交", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, ({ url }) => {
    switch (apiPath(url)) {
      case "/state": return { result: STATE_WITH_ITEM };
      case "/restore": return { result: { state: EMPTY_STATE, warnings: [] } };
      case "/manage": return { result: { application: "applied" } };
      default: throw new Error(`Unexpected path: ${url}`);
    }
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  await store.openManagement("disable");
  assert.equal(store.getSnapshot().dialog.option, "keep");
  await store.confirmManagement();
  assert.deepEqual(calls[1].body, { action: "disable", option: "keep" });
  await store.openManagement("uninstall");
  assert.equal(store.getSnapshot().dialog.option, "restore");
  store.chooseManagementOption("keep");
  assert.equal(store.getSnapshot().dialog.option, "restore");
  await store.confirmManagement();
  assert.deepEqual(calls.slice(3).map((call) => [apiPath(call.url), call.body]), [
    ["/restore", { id: ITEM.id }],
    ["/manage", { action: "uninstall", option: "restore" }],
  ]);
  assert.equal(store.getSnapshot().dialog, null);
});

test("向导永久删除需要再次确认，保留待清理状态并报告管理操作被拒绝", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, ({ url }) => {
    switch (apiPath(url)) {
      case "/state": return { result: STATE_WITH_ITEM };
      case "/purge": return { result: { state: { ...EMPTY_STATE, cleanup: { status: "running" } }, warnings: [] } };
      case "/manage": return { status: 409, payload: { ok: false, code: "cleanup-not-complete", error: "后台清理尚未完成" } };
      default: throw new Error(`Unexpected path: ${url}`);
    }
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  await store.openManagement("disable");
  store.chooseManagementOption("purge");
  await store.confirmManagement();
  assert.equal(calls.length, 1);
  assert.deepEqual(store.getSnapshot().dialog.confirmation, { ids: [ITEM.id], sessions: 2 });
  await store.confirmManagement();
  assert.deepEqual(calls.slice(1).map((call) => [apiPath(call.url), call.body]), [
    ["/purge", { id: ITEM.id }],
    ["/manage", { action: "disable", option: "purge" }],
  ]);
  assert.equal(store.getSnapshot().dialog.type, "management");
  assert.equal(store.getSnapshot().dialog.needsRefresh, true);
  assert.match(store.getSnapshot().dialogError, /后台清理尚未完成/);
});

test("向导恢复失败时保留插件和回收站面板入口", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, ({ url }) => apiPath(url) === "/state" ? { result: STATE_WITH_ITEM }
    : { status: 409, payload: { ok: false, code: "restore-session-id-in-use", error: "有会话已使用相同 ID" } });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  await store.openManagement("uninstall");
  await store.confirmManagement();
  assert.deepEqual(calls.map((call) => apiPath(call.url)), ["/state", "/restore"]);
  assert.equal(store.getSnapshot().dialog.type, "management");
  assert.match(store.getSnapshot().dialogError, /相同 ID/);
  assert.equal(store.getSnapshot().trash.totalItems, 1);
});

test("openDelete：loading → ready，传 sessionLabel，ready 后可确认", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, ({ url, method, body }) => {
    if (apiPath(url) === "/preview") {
      assert.equal(method, "POST");
      assert.equal(body.sessionId, "root");
      assert.equal(body.sessionLabel, "我的会话");
      return { result: PLAN };
    }
    throw new Error(`unexpected ${url}`);
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  const promise = store.openDelete("root", "我的会话");
  assert.equal(store.getSnapshot().dialog.phase, "loading");
  assert.equal(store.getSnapshot().dialogError, null);
  assert.equal(store.getSnapshot().dialog.label, "我的会话");
  await promise;
  assert.equal(store.getSnapshot().dialog.phase, "ready");
  assert.equal(store.getSnapshot().dialog.plan.sessionCount, 2);
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().dialogError, null);
  assert.equal(calls.length, 1);
});

test("openDelete：空 sessionId 不请求；服务错误进入 error 状态；断网给出可行动文案", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, ({ url }) => {
    if (url === "/dsh-session-record-recycle/api/preview") {
      return {
        status: 409,
        payload: { ok: false, error: "有会话正在运行", code: "session-active" },
      };
    }
    throw new Error(`unexpected ${url}`);
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());

  await store.openDelete("", "空");
  assert.equal(calls.length, 0);
  await store.openDelete("root", "会话");
  assert.equal(store.getSnapshot().dialog.phase, "error");
  assert.equal(store.getSnapshot().dialogError, "有会话正在运行");
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().dialog.label, "会话");

  globalThis.fetch = async () => {
    throw new TypeError("offline");
  };
  await store.openDelete("root", "会话");
  assert.equal(store.getSnapshot().dialogError, "无法连接 DSH 后端。请确认应用仍在运行后重试。");
});

test("openDelete：已关闭或替换的对话框忽略迟到响应", async (t) => {
  const { plugin } = loadClient();
  const gate = deferred();
  mockFetch(t, async ({ url }) => {
    assert.equal(apiPath(url), "/preview");
    await gate.promise;
    return { result: PLAN };
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());

  const p1 = store.openDelete("root", "一");
  store.closeDialog();
  gate.resolve();
  await p1;
  assert.equal(store.getSnapshot().dialog, null);
  assert.equal(store.getSnapshot().dialogError, null);
});

test("confirmDelete：非 busy/不可删/非 ready 状态不发请求", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, () => {
    throw new Error("should not fetch");
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  await store.confirmDelete();
  store.emit({
    dialog: {
      type: "delete",
      sessionId: "root",
      label: "x",
      phase: "ready",
      plan: { ...PLAN, canDelete: false },
    },
  });
  await store.confirmDelete();
  assert.equal(calls.length, 0);
});

test("confirmDelete：成功移入回收站、清空当前会话、刷新列表并展示可撤销 Toast", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, ({ url }) => {
    assert.equal(apiPath(url), "/move");
    return { result: { state: STATE_WITH_ITEM, itemId: "item-1", warnings: [] } };
  });
  const { ctx, calls: ctxCalls } = makeCtx({ current: "sub" });
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  store.emit({
    dialog: { type: "delete", sessionId: "root", label: "测试会话", phase: "ready", plan: PLAN },
  });

  await store.confirmDelete();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, {
    sessionId: "root",
    token: TOKEN,
    sessionLabel: "测试会话",
  });
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.dialog, null);
  assert.equal(snapshot.busy, false);
  assert.equal(snapshot.trash.totalItems, 1);
  assert.equal(snapshot.toast.text, "已移入回收站");
  assert.equal(snapshot.toast.kind, "success");
  assert.equal(snapshot.toast.undoId, "item-1");
  assert.equal(snapshot.toast.view, true);
  assert.equal(ctxCalls.clearMain, 1);
  assert.equal(ctxCalls.sessionsClear, 1);
  assert.equal(ctxCalls.refreshSessions, 1);
  assert.equal(ctxCalls.refreshWorkspaces, 1);
});

test("confirmDelete：非当前会话不改变主面板；失败保留错误并允许重整", async (t) => {
  const { plugin } = loadClient();
  let replies = [
    { result: { state: STATE_WITH_ITEM, itemId: "item-1", warnings: ["move-warning"] } },
    { status: 409, payload: { ok: false, error: "会话组已变化，请重新检查", code: "preview-stale" } },
  ];
  mockFetch(t, () => replies.shift());
  const { ctx, calls: ctxCalls } = makeCtx({ current: "another" });
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  store.emit({
    dialog: { type: "delete", sessionId: "root", label: "x", phase: "ready", plan: PLAN },
  });

  await store.confirmDelete();
  assert.equal(ctxCalls.clearMain, 0);
  assert.equal(ctxCalls.sessionsClear, 0);
  assert.equal(store.getSnapshot().toast.detail, "有 1 条清理警告，会话已安全留在回收站。");
  assert.deepEqual(store.getSnapshot().toast.warnings, ["move-warning"]);
  assert.equal(store.getSnapshot().toast.sticky, true);

  store.emit({
    dialog: { type: "delete", sessionId: "root", label: "x", phase: "ready", plan: PLAN },
  });
  await store.confirmDelete();
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().dialog.phase, "error");
  assert.equal(store.getSnapshot().dialogError, "会话组已变化，请重新检查");
  assert.equal(store.getSnapshot().dialog.plan, null);
});

test("openTrash：加载态、成功、失败时保留错误；refreshState 失败静默保留旧 state", async (t) => {
  const { plugin } = loadClient();
  quietWarnings(t);
  let reply = { result: STATE_WITH_ITEM };
  let throwNetwork = false;
  mockFetch(t, () => {
    if (throwNetwork) throw new TypeError("offline");
    return reply;
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  const p = store.openTrash();
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().trashLoading, true);
  await p;
  assert.equal(store.getSnapshot().trashLoading, false);
  assert.equal(store.getSnapshot().trash.totalItems, 1);
  assert.equal(store.getSnapshot().dialogError, null);

  throwNetwork = true;
  await store.refreshState();
  assert.equal(store.getSnapshot().trash.totalItems, 1);
  await store.openTrash();
  assert.equal(store.getSnapshot().trashLoading, false);
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().dialogError, "无法连接 DSH 后端。请确认应用仍在运行后重试。");
});

test("restoreItem：成功更新 state + Toast；失败保留回收站并报错", async (t) => {
  const { plugin } = loadClient();
  let reply = { result: { state: EMPTY_STATE, warnings: [] } };
  const calls = mockFetch(t, () => reply);
  const { ctx, calls: ctxCalls } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  store.emit({ trash: STATE_WITH_ITEM, dialog: { type: "trash" } });

  await store.restoreItem("item-1");
  assert.deepEqual(calls[0].body, { id: "item-1" });
  assert.equal(store.getSnapshot().trash.totalItems, 0);
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().toast.text, "会话已恢复");
  assert.equal(store.getSnapshot().toast.view, undefined);
  assert.equal(ctxCalls.refreshSessions, 1);
  assert.equal(ctxCalls.refreshWorkspaces, 1);
  assert.deepEqual(store.getSnapshot().toast.warnings, []);

  reply = { result: { state: EMPTY_STATE, warnings: ["restore-warning"] } };
  await store.restoreItem("item-1");
  assert.deepEqual(store.getSnapshot().toast.warnings, ["restore-warning"]);
  assert.equal(store.getSnapshot().toast.sticky, true);
  store.emit({ trash: STATE_WITH_ITEM, dialog: { type: "trash" } });
  reply = { status: 409, payload: { ok: false, error: "原位置已被占用", code: "restore-target-exists" } };
  await store.restoreItem("item-1");
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().dialogError, "原位置已被占用");
  assert.equal(store.getSnapshot().trash.totalItems, 1);
});

test("undoMove：成功与失败都正确结束 toastBusy；空 id 不请求", async (t) => {
  const { plugin } = loadClient();
  let reply = { result: { state: EMPTY_STATE, warnings: [] } };
  const calls = mockFetch(t, () => reply);
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());

  await store.undoMove("");
  assert.equal(calls.length, 0);
  store.showToast({ kind: "success", text: "已移入回收站", undoId: "item-1", view: true });
  await store.undoMove("item-1");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { id: "item-1" });
  assert.equal(store.getSnapshot().toastBusy, false);
  assert.equal(store.getSnapshot().toast.text, "会话已恢复");
  assert.equal(store.getSnapshot().toast.view, undefined);
  assert.equal(store.getSnapshot().trash.totalItems, 0);

  reply = { result: { state: EMPTY_STATE, warnings: ["undo-warning"] } };
  await store.undoMove("item-1");
  assert.deepEqual(store.getSnapshot().toast.warnings, ["undo-warning"]);
  assert.equal(store.getSnapshot().toast.sticky, true);
  reply = { status: 500, payload: { ok: false, error: "磁盘写入失败" } };
  store.showToast({ kind: "success", text: "已移入回收站", undoId: "item-1", view: true });
  await store.undoMove("item-1");
  assert.equal(store.getSnapshot().toastBusy, false);
  assert.equal(store.getSnapshot().toast.kind, "error");
  assert.equal(store.getSnapshot().toast.text, "恢复失败");
  assert.equal(store.getSnapshot().toast.detail, "磁盘写入失败");
});

test("purge：新批量接口成功后保留回收站并显示计数；快照过期保留确认框", async (t) => {
  const { plugin } = loadClient();
  let mode = "success";
  const calls = mockFetch(t, ({ url, body }) => {
    const route = apiPath(url);
    if (route === "/purge-batch/plan") {
      if (body.action === "start") {
        return { result: { planId: "p1", scope: body.scope, sealed: false, itemCount: 0, sessionCount: 0, bytes: 0 } };
      }
      if (body.action === "add") {
        return { result: { planId: "p1", scope: "selected", sealed: false, itemCount: (body.ids ?? []).length, sessionCount: 2, bytes: 2048 } };
      }
      return { result: { planId: "p1", scope: "selected", sealed: true, itemCount: 1, sessionCount: 2, bytes: 2048 } };
    }
    if (route === "/purge-batch") {
      if (mode === "stale") {
        return { status: 409, payload: { ok: false, code: "snapshot-stale", error: "回收站内容在确认后发生变化，请重新打开确认框" } };
      }
      return {
        result: {
          commitId: "c1",
          removedIds: ["item-1"],
          removedSessions: 2,
          removedBytes: 2048,
          revision: 1,
          cleanup: { status: "complete" },
          warnings: ["purge-warning"],
        },
      };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const { ctx, calls: ctxCalls } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  store.emit({ trash: STATE_WITH_ITEM, dialog: { type: "trash" } });

  store.askPurge("item-1");
  assert.equal(store.getSnapshot().dialog.type, "purge");
  assert.equal(store.getSnapshot().dialog.scope, "item");
  await store.confirmPurge();
  assert.deepEqual(calls[0].body, { action: "start", scope: "selected" });
  assert.deepEqual(calls[1].body, { action: "add", planId: "p1", ids: ["item-1"] });
  assert.deepEqual(calls[2].body, { action: "seal", planId: "p1" });
  assert.equal(apiPath(calls[3].url), "/purge-batch");
  assert.equal(calls[3].body.planId, "p1");
  assert.equal(typeof calls[3].body.requestId, "string");
  assert.deepEqual(store.getSnapshot().dialog, { type: "trash" });
  assert.equal(store.getSnapshot().dialogError, null);
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().trash.totalItems, 0);
  assert.equal(store.getSnapshot().trash.revision, 1);
  assert.equal(store.getSnapshot().toast.text, "已永久删除会话");
  assert.equal(store.getSnapshot().toast.view, undefined);
  assert.equal(store.getSnapshot().toast.detail, "有 1 条清理警告。");
  assert.deepEqual(store.getSnapshot().toast.warnings, ["purge-warning"]);
  assert.equal(store.getSnapshot().toast.sticky, true);
  assert.equal(ctxCalls.refreshSessions, 1);

  mode = "stale";
  store.emit({ trash: STATE_WITH_ITEM, toast: null, dialog: { type: "trash" } });
  store.askPurge("item-1");
  await store.confirmPurge();
  assert.equal(store.getSnapshot().dialog.type, "purge");
  assert.equal(store.getSnapshot().busy, false);
  assert.equal("回收站内容在确认后发生变化，请重新打开确认框", store.getSnapshot().dialogError);
});

test("批量永久删除：新接口不存在时回退旧逐条流程并汇总部分失败", async (t) => {
  const { plugin } = loadClient();
  const ids = ["i1", "i2", "i3"];
  const items = ids.map((id, index) => ({
    ...ITEM,
    id,
    rootId: `root-${id}`,
    rootLabel: `会话 ${id}`,
    deletedAt: new Date(Date.UTC(2026, 11, 20, 0, index)).toISOString(),
  }));
  const stateOf = (list) => ({
    trash: list,
    totalItems: list.length,
    totalSessions: list.length * 2,
    totalBytes: list.length * 2048,
  });
  const calls = mockFetch(t, ({ url, body }) => {
    const route = apiPath(url);
    if (route === "/purge-batch/plan") {
      return { status: 404, payload: { ok: false, code: "not-found", error: "接口不存在" } };
    }
    if (route === "/purge") {
      if (body.id === "i1") return { result: { state: stateOf(items.slice(1)), warnings: [] } };
      if (body.id === "i2") return { status: 409, payload: { ok: false, error: "仍有引用" } };
      return { result: { state: stateOf([items[1]]), warnings: [] } };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  store.emit({ dialog: { type: "trash" }, trash: stateOf(items), trashSelected: ids.slice() });
  store.askPurgeSelected();
  await store.confirmPurge();
  assert.deepEqual(
    calls.filter((call) => apiPath(call.url) === "/purge").map((call) => call.body.id),
    ids,
  );
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().dialogError, "已永久删除选中的 4 个会话，另有 1 项失败：仍有引用");
  assert.deepEqual(store.getSnapshot().trashSelected, ["i2"]);
  assert.equal(store.getSnapshot().busy, false);
});

test("回收站清理状态：从清理中、待重试到完成，退出面板时停止查询", async (t) => {
  const { plugin } = loadClient();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const retention = { state: "manual", retentionDays: null, enabled: false, policyVersion: 0 };
  const initial = {
    ...STATE_WITH_ITEM,
    revision: 1,
    cleanup: { status: "idle" },
    retention,
  };
  const waiting = {
    cleanup: { status: "retry-pending", pendingCount: 2, nextRetryAt: "2026-12-28T00:00:00.000Z" },
    revision: 1,
    totalItems: 0,
    totalSessions: 0,
    totalBytes: 0,
    retention,
  };
  const complete = { ...waiting, cleanup: { status: "complete" } };
  let statusCalls = 0;
  const calls = mockFetch(t, ({ url, body }) => {
    const route = apiPath(url);
    if (route === "/state") return { result: initial };
    if (route === "/purge-batch/plan") {
      assert.deepEqual(body, { action: "start", scope: "all" });
      return { result: { planId: "p1", scope: "all", sealed: true, itemCount: 1, sessionCount: 2, bytes: 2048 } };
    }
    if (route === "/purge-batch") {
      assert.equal(body.planId, "p1");
      return {
        result: {
          removedIds: [ITEM.id],
          removedSessions: 2,
          removedBytes: 2048,
          revision: 1,
          cleanup: { status: "running", pendingCount: 1 },
        },
      };
    }
    if (route === "/cleanup-status") {
      statusCalls += 1;
      return { result: statusCalls === 1 ? waiting : complete };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const { ctx } = makeCtx();
  ctx.slots = { inject() {} };
  plugin.apply(ctx);
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());
  await flush();
  store.askPurgeAll();
  await store.confirmPurge();
  const overlayText = () => textOf(plugin.__testing.OverlayRoot());
  assert.match(overlayText(), /正在清理已删除会话的缓存和独占图片/);
  assert.match(store.getSnapshot().toast.detail, /正在清理/);

  t.mock.timers.tick(2000);
  await flush();
  assert.match(overlayText(), /有 2 项后台清理失败，DSH 会自动重试/);
  t.mock.timers.tick(15000);
  await flush();
  assert.match(overlayText(), /已删除会话的后台清理已完成/);
  const callsBeforeClose = calls.length;
  store.emit({ trash: { ...store.getSnapshot().trash, cleanup: { status: "running" } } });
  store.closeDialog();
  t.mock.timers.tick(15000);
  await flush();
  assert.equal(calls.length, callsBeforeClose);
});

test("批量永久删除：结果待确认时暂停批次并提示刷新", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, ({ url, body }) => {
    const route = apiPath(url);
    if (route === "/purge-batch/plan") {
      assert.deepEqual(body, { action: "start", scope: "all" });
      return { result: { planId: "p1", scope: "all", sealed: true, itemCount: 2, sessionCount: 4, bytes: 4096 } };
    }
    if (route === "/purge-batch") {
      assert.equal(body.planId, "p1");
      return { status: 500, payload: { ok: false, code: "purge-outcome-unknown", error: "请刷新回收站" } };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  store.emit({
    dialog: { type: "trash" },
    trash: {
      ...STATE_WITH_ITEM,
      trash: [ITEM, { ...ITEM, id: "item-2" }],
      totalItems: 2,
      revision: 1,
    },
  });
  store.askPurgeAll();
  await store.confirmPurge();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { action: "start", scope: "all" });
  assert.equal(calls[1].body.planId, "p1");
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().dialogError, "删除结果待确认，请刷新回收站查看状态。");
});

test("回收站多选状态：逐项/本页全选/取消/关闭重置及清理失效选择", async (t) => {
  const { plugin } = loadClient();
  const items = Array.from({ length: 45 }, (_, i) => ({
    ...ITEM,
    id: `item-${i}`,
    rootId: `root-${i}`,
    rootLabel: `会话 ${i}`,
    deletedAt: new Date(Date.UTC(2026, 11, 20, 0, i)).toISOString(),
  }));
  let current = { trash: items, totalItems: 45, totalSessions: 45, totalBytes: 45 * 2048 };
  mockFetch(t, ({ url }) => {
    if (apiPath(url) === "/state") return { result: current };
    throw new Error(`unexpected ${url}`);
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  await store.refreshState();
  store.emit({ dialog: { type: "trash" }, trashPage: 0 });

  store.toggleTrashItem("item-0");
  assert.deepEqual(store.getSnapshot().trashSelected, ["item-0"]);
  store.toggleTrashItem("missing");
  assert.deepEqual(store.getSnapshot().trashSelected, ["item-0"]);

  store.toggleTrashPageSelection();
  assert.equal(store.getSnapshot().trashSelected.length, 21);
  assert.ok(store.getSnapshot().trashSelected.includes("item-44"));
  assert.ok(store.getSnapshot().trashSelected.includes("item-25"));
  assert.equal(store.getSnapshot().trashSelected.includes("item-24"), false);
  store.toggleTrashPageSelection();
  assert.deepEqual(store.getSnapshot().trashSelected, ["item-0"]);

  store.setTrashPage(2);
  store.toggleTrashPageSelection();
  assert.deepEqual(
    [...store.getSnapshot().trashSelected].sort(),
    ["item-0", "item-1", "item-2", "item-3", "item-4"].sort(),
  );
  store.clearTrashSelection();
  assert.deepEqual(store.getSnapshot().trashSelected, []);

  store.toggleTrashItem("item-0");
  store.closeDialog();
  assert.equal(store.getSnapshot().dialog, null);
  assert.deepEqual(store.getSnapshot().trashSelected, []);

  store.emit({ dialog: { type: "trash" }, trashSelected: ["item-0"] });
  await store.openTrash();
  assert.deepEqual(store.getSnapshot().trashSelected, []);

  store.emit({ trashSelected: ["item-0", "item-44", "missing"] });
  current = {
    ...current,
    trash: items.filter((item) => item.id !== "item-0"),
    totalItems: 44,
    totalSessions: 44,
  };
  await store.refreshState();
  assert.deepEqual(store.getSnapshot().trashSelected, ["item-44"]);
});

test("回收站多选恢复：逐个恢复，成功项移出选择，失败项保留并汇总错误", async (t) => {
  const { plugin } = loadClient();
  const ids = ["i1", "i2", "i3"];
  const items = ids.map((id, index) => ({
    ...ITEM,
    id,
    rootId: `root-${id}`,
    rootLabel: `会话 ${id}`,
    deletedAt: new Date(Date.UTC(2026, 11, 20, 0, index)).toISOString(),
  }));
  const stateOf = (list) => ({
    trash: list,
    totalItems: list.length,
    totalSessions: list.length,
    totalBytes: list.length * 2048,
  });
  let call = 0;
  const calls = mockFetch(t, ({ url, body }) => {
    assert.equal(apiPath(url), "/restore");
    call += 1;
    if (call === 1) {
      assert.deepEqual(body, { id: "i1" });
      return { result: { state: stateOf(items.slice(1)), warnings: ["恢复警告"] } };
    }
    if (call === 2) {
      assert.deepEqual(body, { id: "i2" });
      return { status: 409, payload: { ok: false, error: "目标被占用" } };
    }
    assert.deepEqual(body, { id: "i3" });
    return { result: { state: stateOf([items[1]]), warnings: [] } };
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());

  await store.restoreSelected();
  assert.equal(calls.length, 0);
  store.emit({ dialog: { type: "trash" }, trash: stateOf(items), trashSelected: ids.slice() });
  await store.restoreSelected();
  assert.deepEqual(calls.map((item) => item.body), [{ id: "i1" }, { id: "i2" }, { id: "i3" }]);
  assert.deepEqual(store.getSnapshot().trashSelected, ["i2"]);
  assert.match(store.getSnapshot().dialogError, /已恢复 4 个选中的会话，另有 1 项失败：目标被占用/);
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().busy, false);
  assert.equal(store.getSnapshot().toast.text, "已恢复选中的 4 个会话");
  assert.deepEqual(store.getSnapshot().toast.warnings, ["恢复警告"]);
});

test("回收站多选彻底删除：成功后保留弹窗并清选择；快照过期保留确认框", async (t) => {
  const { plugin } = loadClient();
  const ids = ["i1", "i2", "i3"];
  const items = ids.map((id, index) => ({
    ...ITEM,
    id,
    rootId: `root-${id}`,
    rootLabel: `会话 ${id}`,
    sessionCount: 2,
    deletedAt: new Date(Date.UTC(2026, 11, 20, 0, index)).toISOString(),
  }));
  const stateOf = (list) => ({
    trash: list,
    totalItems: list.length,
    totalSessions: list.length * 2,
    totalBytes: list.length * 2048,
    revision: 1,
  });
  let stale = false;
  const calls = mockFetch(t, ({ url, body }) => {
    const route = apiPath(url);
    if (route === "/purge-batch/plan") {
      if (body.action === "start") {
        return { result: { planId: "p1", scope: "selected", sealed: false, itemCount: 0, sessionCount: 0, bytes: 0 } };
      }
      if (body.action === "add") {
        return { result: { planId: "p1", scope: "selected", sealed: false, itemCount: body.ids.length, sessionCount: body.ids.length * 2, bytes: body.ids.length * 2048 } };
      }
      return { result: { planId: "p1", scope: "selected", sealed: true, itemCount: ids.length, sessionCount: ids.length * 2, bytes: ids.length * 2048 } };
    }
    if (route === "/purge-batch") {
      if (stale) {
        return { status: 409, payload: { ok: false, code: "snapshot-stale", error: "回收站内容在确认后发生变化，请重新打开确认框" } };
      }
      return {
        result: {
          removedIds: ids,
          removedSessions: ids.length * 2,
          removedBytes: ids.length * 2048,
          revision: 1,
          cleanup: { status: "complete" },
        },
      };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());

  store.emit({ dialog: { type: "trash" }, trash: stateOf(items), trashSelected: ids.slice() });
  store.askPurgeSelected();
  assert.equal(store.getSnapshot().dialog.scope, "selected");
  assert.equal(store.getSnapshot().dialog.items.length, 3);
  await store.confirmPurge();
  assert.deepEqual(calls[0].body, { action: "start", scope: "selected" });
  assert.deepEqual(calls[1].body, { action: "add", planId: "p1", ids });
  assert.deepEqual(calls[2].body, { action: "seal", planId: "p1" });
  assert.equal(calls[3].body.planId, "p1");
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().dialogError, null);
  assert.deepEqual(store.getSnapshot().trashSelected, []);
  assert.equal(store.getSnapshot().trash.totalItems, 0);
  assert.equal(store.getSnapshot().toast.text, "已永久删除选中的 6 个会话");
  assert.equal(store.getSnapshot().toast.detail, null);
  assert.equal(store.getSnapshot().busy, false);

  stale = true;
  store.emit({ dialog: { type: "trash" }, trash: stateOf(items), trashSelected: ids.slice(), toast: null });
  store.askPurgeSelected();
  await store.confirmPurge();
  assert.equal(store.getSnapshot().dialog.type, "purge");
  assert.equal(store.getSnapshot().dialogError, "回收站内容在确认后发生变化，请重新打开确认框");
  assert.deepEqual(store.getSnapshot().trashSelected, ids);
  assert.equal(store.getSnapshot().busy, false);
});

test("Toast：撤销入口、普通提示与报错提示均 1 秒自动消失；悬停/聚焦暂停，离开后重新计 1 秒；dispose 清理定时器", (t) => {
  const { plugin } = loadClient();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);

  store.showToast({ kind: "success", text: "已移入回收站", undoId: "item-1" });
  assert.equal(store.getSnapshot().toast.undoId, "item-1");
  t.mock.timers.tick(999);
  assert.equal(store.getSnapshot().toast.undoId, "item-1");
  t.mock.timers.tick(1);
  assert.equal(store.getSnapshot().toast, null);

  store.showToast({ kind: "success", text: "已恢复", detail: "无" });
  t.mock.timers.tick(999);
  assert.equal(store.getSnapshot().toast.text, "已恢复");
  t.mock.timers.tick(1);
  assert.equal(store.getSnapshot().toast, null);

  // 报错提示条也 1 秒自动消失；悬停暂停，移走后重新计满 1 秒
  store.showToast({ kind: "error", text: "撤销失败" });
  t.mock.timers.tick(700);
  assert.equal(store.getSnapshot().toast.text, "撤销失败");
  store.pauseToastTimer();
  t.mock.timers.tick(5000);
  assert.equal(store.getSnapshot().toast.text, "撤销失败");
  store.resumeToastTimer();
  t.mock.timers.tick(999);
  assert.equal(store.getSnapshot().toast.text, "撤销失败");
  t.mock.timers.tick(1);
  assert.equal(store.getSnapshot().toast, null);

  // 渲染出的 .dsr-toast 节点绑定了 onMouseEnter / onMouseLeave / onFocus / onBlur
  plugin.apply({
    ...ctx,
    slots: {
      inject(_name, factory) {
        factory();
      },
      register() {
        return () => {};
      },
    },
  });
  const activeStore = plugin.__testing.getStore();
  t.after(() => activeStore.dispose());
  activeStore.showToast({ kind: "error", text: "操作失败" });
  const overlay = plugin.__testing.OverlayRoot();
  const toastNode = findNode(overlay, (node) => typeof node.props?.className === "string" && node.props.className.includes("dsr-toast"));
  assert.ok(toastNode);
  t.mock.timers.tick(600);
  toastNode.props.onMouseEnter();
  t.mock.timers.tick(3000);
  assert.equal(activeStore.getSnapshot().toast.text, "操作失败");
  toastNode.props.onMouseLeave();
  t.mock.timers.tick(999);
  assert.equal(activeStore.getSnapshot().toast.text, "操作失败");
  t.mock.timers.tick(1);
  assert.equal(activeStore.getSnapshot().toast, null);

  store.showToast({ kind: "success", text: "稍后消失", undoId: "item-2" });
  store.dispose();
  t.mock.timers.tick(1000);
  assert.equal(store.getSnapshot().toast.text, "稍后消失");
  t.mock.timers.reset();
});

test("有警告的 Toast 粘滞显示具体 warning，直到用户关闭；普通 Toast 仍自动消失", async (t) => {
  const { plugin } = loadClient();
  mockFetch(t, () => ({ result: EMPTY_STATE }));
  const { ctx } = makeCtx();
  ctx.slots = {
    inject(name, factory) {
      factory();
    },
    register() {
      return () => {};
    },
  };
  plugin.apply(ctx);
  await flush();
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warning = "workspace-detach-failed:root:permission denied";

  store.showToast({
    kind: "success",
    text: "已移入回收站",
    detail: "有 1 条清理警告，会话已安全留在回收站。",
    warnings: [warning],
    sticky: true,
    undoId: "item-1",
    view: true,
  });
  const overlay = plugin.__testing.OverlayRoot();
  assert.match(textOf(overlay), /查看 1 条警告/);
  assert.match(textOf(overlay), /workspace-detach-failed:root:permission denied/);
  t.mock.timers.tick(60000);
  assert.equal(store.getSnapshot().toast.warnings[0], warning);
  store.dismissToast();
  assert.equal(store.getSnapshot().toast, null);

  store.showToast({ kind: "success", text: "没有警告", warnings: [], sticky: false });
  t.mock.timers.tick(1000);
  assert.equal(store.getSnapshot().toast, null);
  t.mock.timers.reset();
});

test("片段渲染：垃圾桶菜单项、常驻 footer 计数、OverlayRoot 的确认与回收站面板", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, ({ url, body }) => {
    if (apiPath(url) === "/state") return { result: STATE_WITH_ITEM };
    if (apiPath(url) === "/preview") {
      assert.deepEqual(body, { sessionId: "root", sessionLabel: "测试会话" });
      return { result: PLAN };
    }
    throw new Error(`unexpected ${url}`);
  });
  const { ctx } = makeCtx();
  const injected = [];
  ctx.slots = {
    inject(name, factory) {
      injected.push(name);
      factory();
    },
    register() {
      return () => {};
    },
  };
  plugin.apply(ctx);
  await flush();
  const { getStore, SessionMenuItemRow, FooterAction, OverlayRoot } = plugin.__testing;
  const store = getStore();
  t.after(() => store.dispose());

  let closed = 0;
  const item = SessionMenuItemRow({
    sessionId: "root",
    displayTitle: "测试会话",
    close: () => {
      closed += 1;
    },
  });
  assert.equal(item.type, "button");
  assert.equal(item.props.role, "menuitem");
  assert.match(textOf(item), /移入回收站…/);
  assert.doesNotMatch(textOf(item), /删除会话/);
  assert.equal(containsElement(item, "svg"), true);
  assert.equal(item.props["data-dsr-action"], "delete-session");
  item.props.onClick();
  assert.equal(closed, 1);
  await flush();
  assert.equal(apiPath(calls.at(-1).url), "/preview");
  assert.equal(store.getSnapshot().dialog.phase, "ready");

  const overlay = OverlayRoot();
  assert.match(textOf(overlay), /将会话移入回收站/);
  assert.match(textOf(overlay), /移入回收站/);
  assert.match(
    textOf(overlay),
    /将把此会话移入回收站。之后可从回收站恢复或彻底删除。/,
  );
  assert.doesNotMatch(textOf(overlay), /共 \d+ 个会话|查看 \d+ 个 subagent/);
  assert.doesNotMatch(textOf(overlay), /若有 subagent 后代|不包含 fork、side 或 rewind 会话|不会修改工作区文件/);
  store.emit({
    dialog: {
      type: "delete",
      sessionId: "root",
      label: "单会话",
      phase: "ready",
      plan: {
        ...PLAN,
        sessionIds: ["root"],
        sessionCount: 1,
        subagentCount: 0,
        members: [PLAN.members[0]],
      },
    },
  });
  const singleText = textOf(OverlayRoot());
  assert.match(singleText, /将把此会话移入回收站。之后可从回收站恢复或彻底删除。/);
  assert.doesNotMatch(singleText, /共 \d+ 个会话|查看 \d+ 个 subagent|没有 subagent 后代|若有 subagent 后代|不包含 fork、side 或 rewind 会话|不会修改工作区文件/);
  store.emit({
    dialog: { type: "delete", sessionId: "root", label: "测试会话", phase: "ready", plan: PLAN },
  });
  store.askPurge("item-1");
  const purgeOverlay = OverlayRoot();
  const purgeText = textOf(purgeOverlay);
  assert.match(purgeText, /确认永久删除会话？/);
  assert.match(purgeText, /将永久删除“测试会话”会话。/);
  assert.match(purgeText, /此操作不可恢复，删除后将无法再恢复。/);
  assert.doesNotMatch(purgeText, /的 2 个会话|将清理这些会话|始终不会删除|投影缓存|workspace 记账/);
  assert.equal(Boolean(findNode(purgeOverlay, (node) => node.props?.className === "dsr-kicker")), false);
  store.askPurgeAll();
  const purgeAllText = textOf(OverlayRoot());
  assert.match(purgeAllText, /确认永久删除回收站内的全部会话？/);
  assert.match(purgeAllText, /将永久删除回收站内 2 个会话。/);
  assert.match(purgeAllText, /始终不会删除：工作区文件、用户原图、普通文件附件、其他会话共享的图片。/);
  const footer = FooterAction({ wide: true });
  assert.equal(footer.type, "button");
  assert.equal(footer.props["aria-label"], "会话回收站（1）");
  assert.match(textOf(footer), /会话回收站/);
  const rail = FooterAction({ wide: false });
  assert.match(rail.props.className, /rail/);
  store.emit({ dialog: null, trash: EMPTY_STATE });
  const emptyFooter = FooterAction({ wide: true });
  assert.equal(emptyFooter.type, "button");
  assert.equal(emptyFooter.props["aria-label"], "会话回收站（0）");
  assert.match(textOf(emptyFooter), /会话回收站/);
  assert.match(textOf(emptyFooter), /0/);
  const emptyRail = FooterAction({ wide: false });
  assert.equal(emptyRail.type, "button");
  assert.equal(emptyRail.props["aria-label"], "会话回收站（0）");

  store.emit({ dialog: { type: "trash" }, trash: STATE_WITH_ITEM, trashLoading: false });
  const trashTree = OverlayRoot();
  assert.match(textOf(trashTree), /会话回收站/);
  assert.match(textOf(trashTree), /测试会话/);
  assert.match(textOf(trashTree), /彻底删除/);
  assert.match(textOf(trashTree), /清空回收站/);
  assert.equal(containsElement(trashTree, "style"), true);

  // 回收站每个会话项是“左信息、右操作”的双列，操作不另起一行。
  const trashItem = findNode(trashTree, (node) => node.props?.className === "dsr-trash-item");
  assert.ok(trashItem, "trash item should render");
  const directChildren = trashItem.props.children;
  assert.deepEqual(
    directChildren.map((child) => child.props.className),
    ["dsr-check-input", "dsr-trash-main", "dsr-item-actions"],
  );
  const title = findNode(trashItem, (node) => node.props?.className === "dsr-trash-title");
  assert.equal(title.type, "h3");
  assert.equal(title.props.title, "测试会话");
  assert.equal(textOf(title), "测试会话");
  const meta = findNode(trashItem, (node) => node.props?.className?.includes("dsr-trash-meta"));
  assert.match(textOf(meta), /^约 2\.0 KB · \d{2}\/\d{2} \d{2}:\d{2} 删除$/);
  assert.doesNotMatch(textOf(meta), /个会话/);
  assert.match(textOf(trashTree), /共 2 个会话，约 2\.0 KB。/);
  const actions = findNode(trashItem, (node) => node.props?.className === "dsr-item-actions");
  assert.equal(actions.props.children.length, 2);
  assert.deepEqual(actions.props.children.map((button) => textOf(button)), ["恢复", "彻底删除"]);
  const selectAll = findNode(trashTree, (node) => node.props?.["aria-label"] === "全选本页");
  const selectItem = findNode(trashItem, (node) => node.props?.["aria-label"] === "选择 测试会话");
  assert.equal(selectAll.props.type, "checkbox");
  assert.equal(selectAll.props.checked, false);
  assert.equal(selectItem.props.type, "checkbox");
  assert.equal(selectItem.props.checked, false);
  assert.equal(
    findNode(trashTree, (node) => node.props?.["data-dsr-action"] === "ask-purge-selected").props.disabled,
    true,
  );
  const cancelZero = findNode(
    trashTree,
    (node) => node.props?.["data-dsr-action"] === "clear-trash-selection",
  );
  assert.ok(cancelZero, "取消选择按钮应常驻");
  assert.equal(textOf(cancelZero), "取消选择");
  assert.equal(cancelZero.props.disabled, true);
  assert.match(textOf(trashTree), /已选 0 项/);
  selectItem.props.onChange();
  assert.deepEqual(store.getSnapshot().trashSelected, ["item-1"]);
  const selectedTree = OverlayRoot();
  assert.match(textOf(selectedTree), /已选 1 项/);
  assert.equal(
    findNode(selectedTree, (node) => node.props?.["data-dsr-action"] === "select-trash-item").props.checked,
    true,
  );
  const purgeSelected = findNode(
    selectedTree,
    (node) => node.props?.["data-dsr-action"] === "ask-purge-selected",
  );
  assert.equal(purgeSelected.props.disabled, false);
  assert.equal(
    findNode(selectedTree, (node) => node.props?.["data-dsr-action"] === "clear-trash-selection").props.disabled,
    false,
  );
  purgeSelected.props.onClick();
  assert.equal(store.getSnapshot().dialog.scope, "selected");
  const selectedPurgeText = textOf(OverlayRoot());
  assert.match(selectedPurgeText, /确认永久删除选中的会话？/);
  assert.match(selectedPurgeText, /将永久删除选中的 2 个会话。/);
  assert.match(selectedPurgeText, /不可恢复/);
  store.backToTrash();
  assert.deepEqual(store.getSnapshot().trashSelected, ["item-1"]);
  store.clearTrashSelection();

  const css = findNode(trashTree, (node) => node.type === "style").props.dangerouslySetInnerHTML.__html;
  assert.match(css, /\.dsr-trash-item \{[^}]*display: flex;[^}]*align-items: center;/);
  assert.match(css, /\.dsr-trash-main \{[^}]*min-width: 0;/);
  assert.match(css, /\.dsr-item-actions \{[^}]*flex: 0 0 auto;/);
  assert.match(css, /\.dsr-btn--small \{ min-height: 28px;/);
  assert.match(css, /\.dsr-trash-toolbar \{[^}]*display: flex;/);
  assert.match(css, /\.dsr-selected-count \{[^}]*min-width: 5em;/);
  assert.match(css, /\.dsr-check-input \{[^}]*width: 16px; height: 16px;/);
  assert.match(css, /\.dsr-trash-item\[data-selected="true"\]/);
  assert.match(css, /\.dsr-overlay \{[^}]*font-family: var\(--dsw-font-family,/);
  assert.match(css, /\.dsr-dialog \{[^}]*font-size: 14px; line-height: 22px;/);
  assert.match(css, /\.dsr-dialog h2 \{[^}]*font-size: 16px; line-height: 24px; font-weight: 500;/);
  assert.match(css, /\.dsr-footer-btn \{[^}]*width: 100%;[^}]*height: 34px;[^}]*font-size: 14px; line-height: 22px;/);
  assert.match(css, /\.dsr-footer-btn--rail \{[^}]*width: 36px; height: 36px;/);
  assert.match(css, /@media \(max-width: 430px\) \{[\s\S]*?\.dsr-item-actions \{ flex-direction: column;/);
  assert.doesNotMatch(css, /\.dsr-trash-head/);
});

test("回收站本地分页：20 条/页、按删除时间倒序、页码会夹紧", async (t) => {
  const { plugin } = loadClient();
  mockFetch(t, () => ({ result: EMPTY_STATE }));
  const { ctx } = makeCtx();
  ctx.slots = {
    inject(name, factory) {
      factory();
    },
    register() {
      return () => {};
    },
  };
  plugin.apply(ctx);
  await flush();
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());

  const items = Array.from({ length: 45 }, (_, i) => ({
    ...ITEM,
    id: `item-${i}`,
    rootId: `root-${i}`,
    rootLabel: `会话 ${i}`,
    deletedAt: new Date(Date.UTC(2026, 11, 20, 0, i)).toISOString(),
  }));
  const state = { trash: items, totalItems: 45, totalSessions: 90, totalBytes: 45 * 2048 };
  store.emit({ dialog: { type: "trash" }, trash: state, trashLoading: false, trashPage: 0 });

  let tree = plugin.__testing.OverlayRoot();
  let text = textOf(tree);
  assert.equal(countNodes(tree, (node) => node.props?.className === "dsr-trash-item"), 20);
  assert.match(text, /共 90 个会话，/);
  assert.doesNotMatch(text, /会话组/);
  assert.match(text, /第 1 \/ 3 页/);
  assert.match(text, /会话 44/);
  assert.doesNotMatch(text, /会话 24/);
  assert.equal(
    findNode(tree, (node) => node.props?.className === "dsr-trash-scroll").props.tabIndex,
    0,
  );
  const css = findNode(tree, (node) => node.type === "style").props.dangerouslySetInnerHTML.__html;
  assert.match(css, /\.dsr-dialog--trash \{ display: flex; flex-direction: column; overflow: hidden; \}/);
  assert.match(css, /\.dsr-dialog--trash > #dsr-dialog-description \{[^}]*display: flex;[^}]*flex-direction: column;[^}]*flex: 1 1 auto;[^}]*min-height: 0;/);
  assert.match(css, /\.dsr-trash-scroll \{[^}]*overflow-y: auto;/);
  assert.match(css, /\.dsr-pager \{/);

  const next = findNode(tree, (node) => node.type === "button" && textOf(node) === "下一页");
  assert.equal(next.props.disabled, false);
  store.emit({ trashSelected: ["item-44"] });
  const checkbox = {};
  const selectAll = () => findNode(plugin.__testing.OverlayRoot(),
    (node) => node.props?.["aria-label"] === "全选本页");
  selectAll().props.ref(checkbox);
  assert.equal(checkbox.indeterminate, true);
  next.props.onClick();
  selectAll().props.ref(checkbox);
  assert.equal(checkbox.indeterminate, false);
  assert.equal(store.getSnapshot().trashPage, 1);
  tree = plugin.__testing.OverlayRoot();
  text = textOf(tree);
  assert.match(text, /第 2 \/ 3 页/);
  assert.match(text, /会话 24/);
  assert.doesNotMatch(text, /会话 44/);
  findNode(tree, (node) => node.type === "button" && textOf(node) === "下一页").props.onClick();
  assert.equal(store.getSnapshot().trashPage, 2);
  tree = plugin.__testing.OverlayRoot();
  assert.equal(
    findNode(tree, (node) => node.type === "button" && textOf(node) === "下一页").props.disabled,
    true,
  );
  assert.equal(
    findNode(tree, (node) => node.type === "button" && textOf(node) === "上一页").props.disabled,
    false,
  );
  assert.equal(countNodes(tree, (node) => node.props?.className === "dsr-trash-item"), 5);

  store.setTrashPage(99);
  assert.equal(store.getSnapshot().trashPage, 2);
  store.setTrashPage(-1);
  assert.equal(store.getSnapshot().trashPage, 0);

  // 最后一页的条目被删空后，界面自动夹回存在的页；页码状态也能被纠正。
  store.setTrashPage(2);
  store.emit({ trash: { trash: items.slice(0, 20), totalItems: 20, totalSessions: 20, totalBytes: 20 * 2048 } });
  tree = plugin.__testing.OverlayRoot();
  text = textOf(tree);
  assert.match(text, /会话 19/);
  assert.doesNotMatch(text, /第 3 \/ 3 页/);
  assert.equal(findNode(tree, (node) => node.props?.className === "dsr-pager"), null);
  store.setTrashPage(2);
  assert.equal(store.getSnapshot().trashPage, 0);
});

test("回收站本地分页：重新打开回到第一页，恢复使末页消失后自动回退", async (t) => {
  const { plugin } = loadClient();
  const items = Array.from({ length: 21 }, (_, i) => ({
    ...ITEM,
    id: `item-${i}`,
    rootId: `root-${i}`,
    rootLabel: `会话 ${i}`,
    deletedAt: new Date(Date.UTC(2026, 11, 20, 0, i)).toISOString(),
  }));
  const makeState = (range) => ({
    trash: range,
    totalItems: range.length,
    totalSessions: range.length,
    totalBytes: range.length * 2048,
  });
  mockFetch(t, ({ url }) => {
    if (apiPath(url) === "/state") return { result: makeState(items) };
    if (apiPath(url) === "/restore") return { result: { state: makeState(items.slice(0, 20)), warnings: [] } };
    throw new Error(`unexpected ${url}`);
  });
  const { ctx } = makeCtx();
  ctx.slots = {
    inject(name, factory) {
      factory();
    },
    register() {
      return () => {};
    },
  };
  plugin.apply(ctx);
  await flush();
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());

  await store.openTrash();
  assert.equal(store.getSnapshot().trashPage, 0);
  store.setTrashPage(1);
  assert.equal(store.getSnapshot().trashPage, 1);
  await store.openTrash();
  assert.equal(store.getSnapshot().trashPage, 0);

  store.setTrashPage(1);
  await store.restoreItem("item-20");
  assert.equal(store.getSnapshot().trashPage, 0);
  assert.equal(store.getSnapshot().trash.totalItems, 20);
});

test("busy 时打开删除/回收站或弹出永久删除确认都不会发请求或替换对话框", async (t) => {
  const { plugin } = loadClient();
  const calls = mockFetch(t, () => {
    throw new Error("busy 状态不应发出请求");
  });
  const { ctx } = makeCtx();
  const store = new plugin.__testing.RecycleStore(ctx);
  t.after(() => store.dispose());
  store.emit({ busy: true, trash: STATE_WITH_ITEM, trashSelected: [ITEM.id] });

  await store.openTrash();
  await store.openDelete("root", "测试会话");
  store.askPurge("item-1");
  store.askPurgeSelected();
  store.askPurgeAll();

  assert.equal(calls.length, 0);
  assert.equal(store.getSnapshot().dialog, null);
  assert.equal(store.getSnapshot().busy, true);
});

test("卸载后迟到的消息不会重新启动 toast 定时器", async (t) => {
  const { plugin } = loadClient();
  mockFetch(t, () => ({ result: EMPTY_STATE }));
  const { ctx } = makeCtx();
  let dispose;
  ctx.effect = (setup) => { dispose = setup(); };
  ctx.slots = { inject() {} };
  plugin.apply(ctx);
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());
  store.showToast({ text: "已执行" });
  dispose();
  assert.equal(store.toastTimer, null);
  store.showToast({ text: "迟到的结果" });
  assert.equal(store.toastTimer, null);
});

test("到期自动清理 UI：分段选项、剩余天数、开启确认离线提示、每次确认重置与无 pending 按钮", async (t) => {
  const { plugin } = loadClient();
  const expiresAt = new Date(Date.now() + 1.5 * 86400000).toISOString();
  const retention = { state: "active", retentionDays: 7, enabled: true, policyVersion: 1 };
  const baseItem = { ...ITEM, expiresAt };
  const state = {
    trash: [baseItem],
    totalItems: 1,
    totalSessions: 2,
    totalBytes: 2048,
    revision: 1,
    retention,
    cleanup: { status: "idle" },
  };
  let existingCount = 0;
  const settingsBodies = [];
  const calls = mockFetch(t, ({ url, body }) => {
    const route = apiPath(url);
    if (route === "/state") return { result: state };
    if (route === "/settings/preview") {
      return {
        result: {
          retentionDays: body.retentionDays,
          existingCount,
          alreadyOverdueCount: 0,
          recoveryRequired: false,
        },
      };
    }
    if (route === "/settings") {
      settingsBodies.push(body);
      const nextRetention = {
        state: body.retentionDays === null ? "manual" : "active",
        retentionDays: body.retentionDays,
        enabled: body.retentionDays !== null,
        policyVersion: 2,
      };
      return {
        result: {
          retention: nextRetention,
          state: {
            ...state,
            trash: body.retentionDays === null
              ? [{ ...ITEM }]
              : [baseItem],
            retention: nextRetention,
          },
        },
      };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const { ctx } = makeCtx();
  ctx.slots = { inject() {} };
  plugin.apply(ctx);
  await flush();
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());
  await store.openTrash();

  assert.equal(store.confirmPendingRetentionExpiry, undefined);

  const overlay = () => plugin.__testing.OverlayRoot();
  const retentionDescription = (days) =>
    `保留期为 ${days} 天：新移入的会话从移入时起计时，已有会话从确认时起重新计时；到期后先消失，再在后台永久删除并释放空间。`;
  const descriptionText = () => textOf(
    findNode(overlay(), (node) => node.props?.className === "dsr-retention-desc"),
  );
  const rendered = textOf(overlay());
  assert.match(rendered, /到期自动清理/);
  assert.match(rendered, /一直保留/);
  assert.match(rendered, /7 天/);
  assert.match(rendered, /14 天/);
  assert.match(rendered, /30 天/);
  assert.equal(descriptionText(), retentionDescription(7));
  assert.match(rendered, /剩 [12] 天|今日到期/);
  assert.doesNotMatch(rendered, /仅手动删除|最多保留/);
  assert.doesNotMatch(rendered, /回收站内的会话仍占用空间/);
  const selected7 = findNode(
    overlay(),
    (node) => node.props?.["data-dsr-action"] === "retention-option" &&
      node.props?.["data-retention-days"] === "7",
  );
  assert.equal(selected7.props["aria-checked"], true);
  const selectedNever = findNode(
    overlay(),
    (node) => node.props?.["data-dsr-action"] === "retention-option" &&
      node.props?.["data-retention-days"] === "null",
  );
  assert.equal(selectedNever.props["aria-checked"], false);
  for (const days of [14, 30]) {
    store.emit({ trash: { ...state, retention: { ...retention, retentionDays: days } } });
    assert.equal(descriptionText(), retentionDescription(days));
  }

  store.emit({
    trash: {
      ...state,
      retention: { state: "manual", retentionDays: null, enabled: false, policyVersion: 0 },
    },
  });
  const keepText = textOf(overlay());
  assert.match(keepText, /会话会一直留在回收站，直到你手动彻底删除/);
  const selectedKeep = findNode(
    overlay(),
    (node) => node.props?.["data-dsr-action"] === "retention-option" &&
      node.props?.["data-retention-days"] === "null",
  );
  assert.equal(selectedKeep.props["aria-checked"], true);

  // 「一直保留」已是当前项时不重复发请求
  await store.requestRetentionChange(null);
  assert.equal(settingsBodies.length, 0);

  // 选择 7/14/30 天总是弹确认框；空回收站也须说明离线后果，确认后才保存
  existingCount = 0;
  await store.requestRetentionChange(14);
  assert.equal(store.getSnapshot().dialog.type, "retention");
  const emptyDialogText = textOf(overlay());
  assert.match(emptyDialogText, /开启 14 天自动清理？/);
  assert.match(emptyDialogText, /之后移入的会话将在 14 天后自动永久删除。/);
  assert.match(
    emptyDialogText,
    /会话从移入时开始计时；到期后会先从回收站列表消失，再在后台释放磁盘空间。若 DSH 已关闭，将在下次启动后自动处理，无法恢复。/,
  );
  assert.doesNotMatch(emptyDialogText, /仅新移入的会话|包括已有会话/);
  assert.equal(settingsBodies.length, 0);
  await store.confirmRetentionChange();
  assert.deepEqual(settingsBodies[0], { retentionDays: 14, applyToExisting: true });
  assert.equal(store.getSnapshot().trash.retention.retentionDays, 14);
  assert.equal(store.getSnapshot().trash.retention.state, "active");

  existingCount = 2;
  await store.requestRetentionChange(7);
  assert.equal(store.getSnapshot().dialog.type, "retention");
  const dialogText = textOf(overlay());
  assert.match(dialogText, /开启 7 天自动清理？/);
  assert.match(dialogText, /已有 2 个会话将从此刻起重新计时，7 天后自动永久删除。/);
  assert.match(
    dialogText,
    /之后移入的会话从移入时开始计时；到期后会先从回收站列表消失，再在后台释放磁盘空间。若 DSH 已关闭，将在下次启动后自动处理，无法恢复。/,
  );
  assert.doesNotMatch(dialogText, /仅新移入的会话|包括已有会话|retention-apply/);
  assert.equal(findNode(overlay(), (node) => node.props?.["data-dsr-action"] === "retention-apply-new"), null);
  await store.confirmRetentionChange();
  assert.deepEqual(settingsBodies[1], { retentionDays: 7, applyToExisting: true });
  assert.equal(store.getSnapshot().dialog.type, "trash");

  // 取消不做任何修改
  await store.requestRetentionChange(30);
  assert.equal(store.getSnapshot().dialog.type, "retention");
  assert.match(textOf(overlay()), /已有 2 个会话将从此刻起重新计时，30 天后自动永久删除。/);
  store.backToTrash();
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(settingsBodies.length, 2);
  assert.equal(store.getSnapshot().trash.retention.retentionDays, 7);

  // 一直保留 → x 天 → 一直保留 → x 天，每次确认都重新计时（applyToExisting 始终为 true）
  await store.requestRetentionChange(null);
  assert.deepEqual(settingsBodies[2], { retentionDays: null, applyToExisting: false });
  assert.equal(store.getSnapshot().trash.retention.retentionDays, null);
  assert.equal(store.getSnapshot().trash.retention.state, "manual");
  assert.equal(store.getSnapshot().trash.trash[0].expiresAt, undefined);
  await store.requestRetentionChange(7);
  assert.equal(store.getSnapshot().dialog.type, "retention");
  assert.match(textOf(overlay()), /已有 2 个会话将从此刻起重新计时，7 天后自动永久删除。/);
  await store.confirmRetentionChange();
  assert.deepEqual(settingsBodies[3], { retentionDays: 7, applyToExisting: true });
  // 重复选择当前 7 天也会重新确认并让所有会话从此刻重新计时
  await store.requestRetentionChange(7);
  assert.equal(store.getSnapshot().dialog.type, "retention");
  await store.confirmRetentionChange();
  assert.deepEqual(settingsBodies[4], { retentionDays: 7, applyToExisting: true });

  store.emit({
    trash: {
      ...state,
      cleanup: { status: "needs-attention", pendingCount: 2, stalledCount: 1 },
    },
  });
  assert.match(textOf(overlay()), /有 1 项清理需要检查/);

  // 即便快照带旧 pendingExpiredCount 字段也不再展示待确认提示或按钮，且绝不请求 /retention/confirm-expired
  store.emit({
    trash: {
      ...state,
      retention: { ...retention, pendingExpiredCount: 3 },
    },
  });
  const withoutPendingTree = overlay();
  assert.doesNotMatch(textOf(withoutPendingTree), /已超过保留期/);
  assert.equal(
    findNode(withoutPendingTree, (node) => node.props?.["data-dsr-action"] === "confirm-expired-retention"),
    null,
  );
  assert.equal(
    calls.some((call) => apiPath(call.url) === "/retention/confirm-expired"),
    false,
  );
});

test("到期自动清理：时钟暂停显示告警与校准入口，取消不发请求，确认调用 recalibrate 并处理过期事件", async (t) => {
  const { plugin } = loadClient();
  const pausedState = {
    trash: [ITEM],
    totalItems: 1,
    totalSessions: 2,
    totalBytes: 2048,
    revision: 2,
    retention: {
      state: "paused",
      retentionDays: 7,
      enabled: true,
      policyVersion: 1,
      pauseReason: "clock-rollback",
      pauseEventId: "evt-rollback-1",
      warning: "检测到系统时间回拨超过 10 分钟，已暂停自动清理。",
      isolatedCount: 2,
    },
    cleanup: { status: "idle" },
  };
  const refreshedPausedState = {
    ...pausedState,
    revision: 3,
    retention: {
      ...pausedState.retention,
      pauseEventId: "evt-rollback-2",
    },
  };
  const recoveredState = {
    ...pausedState,
    revision: 4,
    trash: [{ ...ITEM, expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() }],
    retention: {
      state: "active",
      retentionDays: 7,
      enabled: true,
      policyVersion: 2,
    },
  };
  let stateToReturn = pausedState;
  let recoverMode = "success";
  const calls = mockFetch(t, ({ url, body }) => {
    const route = apiPath(url);
    if (route === "/state") return { result: stateToReturn };
    if (route === "/settings/preview") {
      return {
        result: {
          retentionDays: body.retentionDays,
          existingCount: 1,
          alreadyOverdueCount: 0,
          recoveryRequired: true,
          pauseReason: "clock-rollback",
          pauseEventId: stateToReturn.retention.pauseEventId,
          warning: pausedState.retention.warning,
        },
      };
    }
    if (route === "/retention/recover") {
      if (recoverMode === "stale") {
        return {
          status: 409,
          payload: { ok: false, code: "stale-retention-event", error: "暂停状态已更新，请刷新后重试" },
        };
      }
      if (recoverMode === "fail") {
        return {
          status: 409,
          payload: { ok: false, code: "invalid-time", error: "当前系统时间仍异常" },
        };
      }
      return {
        result: {
          action: "recalibrate",
          zeroDeleted: true,
          retention: {
            ...recoveredState.retention,
            retentionDays: body.retentionDays ?? 7,
          },
          state: {
            ...recoveredState,
            retention: {
              ...recoveredState.retention,
              retentionDays: body.retentionDays ?? 7,
            },
          },
        },
      };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const { ctx } = makeCtx();
  ctx.slots = { inject() {} };
  plugin.apply(ctx);
  await flush();
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());
  await store.openTrash();

  const overlay = () => plugin.__testing.OverlayRoot();
  const trashTree = overlay();
  const trashText = textOf(trashTree);
  assert.match(trashText, /检测到系统时间回拨超过 10 分钟，已暂停自动清理。/);
  assert.match(trashText, /核对时间并重新计时/);
  assert.match(trashText, /有 2 个会话的时间信息异常，已跳过自动清理。/);
  // 隔离提示不阻塞恢复或彻底删除操作
  const restoreBtn = findNode(trashTree, (node) => node.props?.["data-dsr-action"] === "restore");
  assert.equal(restoreBtn.props.disabled, false);

  // 点击快捷按钮打开恢复确认弹窗，取消不发请求
  const recalibrateBtn = findNode(
    trashTree,
    (node) => node.props?.["data-dsr-action"] === "recalibrate-retention",
  );
  assert.ok(recalibrateBtn);
  const callsBeforeClick = calls.length;
  recalibrateBtn.props.onClick();
  assert.equal(store.getSnapshot().dialog.type, "retention-recover");
  assert.equal(store.getSnapshot().dialog.eventId, "evt-rollback-1");
  assert.equal(store.getSnapshot().dialog.retentionDays, 7);
  const recoverTree = overlay();
  const recoverText = textOf(recoverTree);
  assert.match(
    recoverText,
    /确认系统时间无误后，将把回收站内已有会话从此刻起重新计时，7 天后自动永久删除；本次不会删除任何会话。/,
  );
  const confirmRecoverBtn = findNode(
    recoverTree,
    (node) => node.props?.["data-dsr-action"] === "confirm-retention-recover",
  );
  assert.equal(textOf(confirmRecoverBtn), "确认并重新计时");
  store.backToTrash();
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(calls.length, callsBeforeClick);

  // 普通失败留在确认弹窗并展示错误，不丢失 trash
  recalibrateBtn.props.onClick();
  recoverMode = "fail";
  await store.confirmRetentionRecover();
  assert.equal(store.getSnapshot().dialog.type, "retention-recover");
  assert.equal(store.getSnapshot().dialogError, "当前系统时间仍异常");
  assert.equal(store.getSnapshot().trash.totalItems, 1);
  assert.match(textOf(overlay()), /当前系统时间仍异常/);

  // stale-retention-event 返回回收站并刷新状态以获取最新 eventId
  recoverMode = "stale";
  stateToReturn = refreshedPausedState;
  await store.confirmRetentionRecover();
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().dialogError, "暂停状态已更新，请刷新后重试");
  assert.equal(store.getSnapshot().trash.retention.pauseEventId, "evt-rollback-2");

  // 暂停时点击 14 天走 /settings/preview 的 recoveryRequired → 恢复确认而非 /settings
  recoverMode = "success";
  await store.requestRetentionChange(14);
  assert.equal(store.getSnapshot().dialog.type, "retention-recover");
  assert.equal(store.getSnapshot().dialog.retentionDays, 14);
  assert.equal(store.getSnapshot().dialog.eventId, "evt-rollback-2");
  assert.match(
    textOf(overlay()),
    /确认系统时间无误后，将把回收站内已有会话从此刻起重新计时，14 天后自动永久删除；本次不会删除任何会话。/,
  );
  await store.confirmRetentionRecover();
  const recoverCall = calls.at(-1);
  assert.equal(apiPath(recoverCall.url), "/retention/recover");
  assert.deepEqual(recoverCall.body, {
    action: "recalibrate",
    eventId: "evt-rollback-2",
    retentionDays: 14,
  });
  assert.equal(calls.some((call) => apiPath(call.url) === "/settings"), false);
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().trash.retention.state, "active");
  assert.equal(store.getSnapshot().trash.retention.retentionDays, 14);
  assert.equal(store.getSnapshot().toast.kind, "success");
});

test("到期自动清理：坏设置显示重置入口，点击 7/14/30 也走重置确认，确认发 reset-settings", async (t) => {
  const { plugin } = loadClient();
  const corruptState = {
    trash: [ITEM],
    totalItems: 1,
    totalSessions: 2,
    totalBytes: 2048,
    revision: 1,
    retention: {
      state: "paused",
      retentionDays: null,
      enabled: false,
      policyVersion: 0,
      pauseReason: "invalid-settings",
      pauseEventId: "evt-invalid-1",
      warning: "自动清理设置文件损坏，已暂停自动清理。",
      error: "settings.json 格式无效",
    },
    cleanup: { status: "idle" },
  };
  const manualState = {
    ...corruptState,
    revision: 2,
    retention: {
      state: "manual",
      retentionDays: null,
      enabled: false,
      policyVersion: 1,
    },
  };
  const calls = mockFetch(t, ({ url, body }) => {
    const route = apiPath(url);
    if (route === "/state") return { result: corruptState };
    if (route === "/settings/preview") {
      return {
        result: {
          retentionDays: body.retentionDays,
          existingCount: 1,
          alreadyOverdueCount: 0,
          recoveryRequired: true,
          pauseReason: "invalid-settings",
          pauseEventId: "evt-invalid-1",
          warning: corruptState.retention.warning,
        },
      };
    }
    if (route === "/retention/recover") {
      return {
        result: {
          action: "reset-settings",
          zeroDeleted: true,
          retention: manualState.retention,
          state: manualState,
        },
      };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const { ctx } = makeCtx();
  ctx.slots = { inject() {} };
  plugin.apply(ctx);
  await flush();
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());
  await store.openTrash();

  const overlay = () => plugin.__testing.OverlayRoot();
  const trashTree = overlay();
  assert.match(textOf(trashTree), /自动清理设置文件损坏，已暂停自动清理。/);
  const resetBtn = findNode(
    trashTree,
    (node) => node.props?.["data-dsr-action"] === "reset-retention-settings",
  );
  assert.ok(resetBtn);
  assert.equal(textOf(resetBtn), "重置为一直保留");
  assert.equal(
    findNode(trashTree, (node) => node.props?.["data-dsr-action"] === "recalibrate-retention"),
    null,
  );

  // 点击 7 天走 /settings/preview → recoveryRequired + invalid-settings → 打开重置确认，取消不发请求
  await store.requestRetentionChange(7);
  assert.equal(store.getSnapshot().dialog.type, "retention-reset");
  const resetTree = overlay();
  const resetText = textOf(resetTree);
  assert.match(resetText, /重置自动清理设置？/);
  assert.match(resetText, /备份损坏的设置文件/);
  assert.match(resetText, /一直保留/);
  assert.match(resetText, /本次不会删除任何会话/);
  const confirmResetBtn = findNode(
    resetTree,
    (node) => node.props?.["data-dsr-action"] === "confirm-retention-reset",
  );
  assert.equal(textOf(confirmResetBtn), "确认重置");
  const callsBeforeCancel = calls.length;
  store.backToTrash();
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(calls.length, callsBeforeCancel);

  // 点击快捷按钮打开重置确认并确认
  resetBtn.props.onClick();
  assert.equal(store.getSnapshot().dialog.type, "retention-reset");
  await store.confirmRetentionReset();
  const resetCall = calls.at(-1);
  assert.equal(apiPath(resetCall.url), "/retention/recover");
  assert.deepEqual(resetCall.body, { action: "reset-settings" });
  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().trash.retention.state, "manual");
  assert.equal(store.getSnapshot().trash.retention.retentionDays, null);
  assert.equal(store.getSnapshot().toast.kind, "success");
  assert.equal(
    findNode(overlay(), (node) => node.props?.["data-dsr-action"] === "reset-retention-settings"),
    null,
  );
});

test("到期自动清理：POST /settings 返回 409 retention-paused 时刷新状态并展示恢复入口，不静默重试", async (t) => {
  const { plugin } = loadClient();
  const activeState = {
    trash: [ITEM],
    totalItems: 1,
    totalSessions: 2,
    totalBytes: 2048,
    revision: 1,
    retention: { state: "manual", retentionDays: null, enabled: false, policyVersion: 0 },
    cleanup: { status: "idle" },
  };
  const pausedState = {
    ...activeState,
    revision: 2,
    retention: {
      state: "paused",
      retentionDays: 7,
      enabled: true,
      policyVersion: 1,
      pauseReason: "clock-jump",
      pauseEventId: "evt-jump-1",
      warning: "检测到系统时间大幅前跳，已暂停自动清理。",
    },
  };
  let stateCalls = 0;
  const calls = mockFetch(t, ({ url, body }) => {
    const route = apiPath(url);
    if (route === "/state") {
      stateCalls += 1;
      return { result: stateCalls <= 2 ? activeState : pausedState };
    }
    if (route === "/settings/preview") {
      return {
        result: {
          retentionDays: body.retentionDays,
          existingCount: 1,
          alreadyOverdueCount: 0,
          recoveryRequired: false,
        },
      };
    }
    if (route === "/settings") {
      return {
        status: 409,
        payload: {
          ok: false,
          code: "retention-paused",
          error: "自动清理已暂停，请先核对时间并重新计时",
        },
      };
    }
    throw new Error(`unexpected route ${route}`);
  });
  const { ctx } = makeCtx();
  ctx.slots = { inject() {} };
  plugin.apply(ctx);
  await flush();
  const store = plugin.__testing.getStore();
  t.after(() => store.dispose());
  await store.openTrash();

  await store.requestRetentionChange(7);
  assert.equal(store.getSnapshot().dialog.type, "retention");
  await store.confirmRetentionChange();

  assert.equal(store.getSnapshot().dialog.type, "trash");
  assert.equal(store.getSnapshot().dialogError, "自动清理已暂停，请先核对时间并重新计时");
  assert.equal(store.getSnapshot().trash.retention.state, "paused");
  assert.equal(calls.filter((call) => apiPath(call.url) === "/settings").length, 1);
  assert.equal(calls.filter((call) => apiPath(call.url) === "/retention/recover").length, 0);
  const tree = plugin.__testing.OverlayRoot();
  assert.match(textOf(tree), /检测到系统时间大幅前跳，已暂停自动清理。/);
  assert.ok(findNode(tree, (node) => node.props?.["data-dsr-action"] === "recalibrate-retention"));
});
