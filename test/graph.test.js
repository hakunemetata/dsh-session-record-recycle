import assert from "node:assert/strict";
import test from "node:test";
import { buildDeletionGroup, planTokenFor } from "../lib/graph.js";
import { assertRecycleError } from "./helpers.js";

function snap(id, options = {}) {
  return {
    header: {
      version: 4,
      id,
      createdAt: options.createdAt ?? 0,
      ...(options.parentSession === undefined ? {} : { parentSession: options.parentSession }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(options.delegationDepth === undefined ? {} : { delegationDepth: options.delegationDepth }),
    },
    revision: options.revision ?? 1,
    eventCount: options.eventCount ?? 3,
    sizeBytes: options.sizeBytes ?? 100,
    formatStatus: "current",
    location: options.location ?? { kind: "jsonl", path: `/root/project/${id}/session.v4.jsonl` },
  };
}

test("删除组只递归包含 origin=subagent 的后代，不包含 fork、side、rewind", () => {
  const snapshots = [
    snap("root", { createdAt: 1 }),
    snap("sub-old", { origin: "subagent", parentSession: "root", createdAt: 20 }),
    snap("sub-new", { origin: "subagent", parentSession: "root", createdAt: 30 }),
    snap("grandchild", { origin: "subagent", parentSession: "sub-new", createdAt: 40 }),
    snap("fork", { parentSession: "root", createdAt: 50 }),
    snap("side", { origin: "side", parentSession: "root", createdAt: 60 }),
    snap("rewind", { origin: "rewind", parentSession: "root", createdAt: 70 }),
    snap("unrelated", { origin: "subagent", parentSession: "someone-else", createdAt: 80 }),
  ];

  const group = buildDeletionGroup("root", snapshots);
  assert.deepEqual(group.sessionIds, ["root", "sub-old", "sub-new", "grandchild"]);
  assert.deepEqual(group.members.map((item) => item.header.id), group.sessionIds);
});

test("同级 subagent 按 createdAt 和 ID 稳定排序，按层展开后代", () => {
  const snapshots = [
    snap("root", { createdAt: 1 }),
    snap("b", { origin: "subagent", parentSession: "root", createdAt: 20 }),
    snap("a", { origin: "subagent", parentSession: "root", createdAt: 10 }),
    snap("aa", { origin: "subagent", parentSession: "a", createdAt: 30 }),
    snap("c", { origin: "subagent", parentSession: "root", createdAt: 20 }),
  ];
  const group = buildDeletionGroup("root", snapshots);
  assert.deepEqual(group.sessionIds, ["root", "a", "b", "c", "aa"]);
});

test("subagent 自身也能作为根，包含自己的 subagent 后代", () => {
  const snapshots = [
    snap("root"),
    snap("sub", { origin: "subagent", parentSession: "root" }),
    snap("grand", { origin: "subagent", parentSession: "sub" }),
  ];
  assert.deepEqual(buildDeletionGroup("sub", snapshots).sessionIds, ["sub", "grand"]);
});

test("planToken 对任一成员的元数据变化敏感且稳定", () => {
  const snapshots = [snap("root"), snap("sub", { origin: "subagent", parentSession: "root" })];
  const first = planTokenFor("root", snapshots);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(first, planTokenFor("root", snapshots));

  const moreEvents = structuredClone(snapshots);
  moreEvents[1].eventCount += 1;
  assert.notEqual(planTokenFor("root", moreEvents), first);

  const changedOrigin = structuredClone(snapshots);
  changedOrigin[1].header.origin = "side";
  assert.notEqual(planTokenFor("root", changedOrigin), first);
});

test("缺少根、非法根 ID、重复 ID、无效快照都明确报错", () => {
  assert.throws(
    () => buildDeletionGroup("missing", [snap("root")]),
    assertRecycleError("session-not-found"),
  );
  assert.throws(
    () => buildDeletionGroup("", [snap("root")]),
    assertRecycleError("invalid-session-id"),
  );
  assert.throws(
    () => buildDeletionGroup("root", [snap("root"), snap("root")]),
    assertRecycleError("duplicate-session-header"),
  );
  assert.throws(
    () => buildDeletionGroup("root", [{ header: { version: 4 } }]),
    assertRecycleError("invalid-session-snapshot"),
  );
  assert.throws(
    () => buildDeletionGroup("root", null),
    assertRecycleError("persistence-unavailable"),
  );
});

test("subagent 父指针成环时拒绝删除", () => {
  const snapshots = [
    snap("a", { origin: "subagent", parentSession: "b", createdAt: 1 }),
    snap("b", { origin: "subagent", parentSession: "a", createdAt: 2 }),
  ];
  assert.throws(
    () => buildDeletionGroup("a", snapshots),
    assertRecycleError("subagent-cycle"),
  );
});

test("接受未包装 header 的简化快照，但不会把普通 parentSession 当删除边", () => {
  const snapshots = [
    { id: "root", version: 4 },
    { id: "fork", version: 4, parentSession: "root" },
    { id: "sub", version: 4, origin: "subagent", parentSession: "root" },
  ];
  const group = buildDeletionGroup("root", snapshots);
  assert.deepEqual(group.sessionIds, ["root", "sub"]);
});
