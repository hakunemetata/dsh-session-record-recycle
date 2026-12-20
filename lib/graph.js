import { createHash } from "node:crypto";
import { RecycleError } from "./errors.js";

function headerOf(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return undefined;
  return snapshot.header ?? snapshot;
}

/**
 * Build the deletion group for a root session.
 *
 * Only `origin === "subagent"` children with a parent pointer are followed.
 * A plain `parentSession`, a fork, a side conversation and a rewind child are
 * deliberately not deletion edges: DSH uses those fields for lineage too.
 */
export function buildDeletionGroup(rootId, snapshots) {
  if (typeof rootId !== "string" || rootId.length === 0) {
    throw new RecycleError("invalid-session-id", "会话 ID 无效");
  }
  if (!Array.isArray(snapshots)) {
    throw new RecycleError("persistence-unavailable", "无法读取会话列表", { status: 500 });
  }

  const byId = new Map();
  for (const snapshot of snapshots) {
    const header = headerOf(snapshot);
    if (!header || typeof header.id !== "string" || header.id.length === 0) {
      throw new RecycleError(
        "invalid-session-snapshot",
        "会话列表中存在没有合法 ID 的条目",
        { status: 500 },
      );
    }
    if (byId.has(header.id)) {
      throw new RecycleError("duplicate-session-header", "会话列表中出现了重复的会话 ID", {
        status: 500,
      });
    }
    byId.set(header.id, snapshot);
  }

  if (!byId.has(rootId)) {
    throw new RecycleError("session-not-found", "找不到要删除的会话", { status: 404 });
  }

  const childrenByParent = new Map();
  for (const [id, snapshot] of byId) {
    const header = headerOf(snapshot);
    if (
      header.origin === "subagent" &&
      typeof header.parentSession === "string" &&
      header.parentSession.length > 0
    ) {
      const bucket = childrenByParent.get(header.parentSession) ?? [];
      bucket.push(snapshot);
      childrenByParent.set(header.parentSession, bucket);
    }
  }

  const orderedIds = [rootId];
  const seen = new Set([rootId]);
  for (let index = 0; index < orderedIds.length; index += 1) {
    const parentId = orderedIds[index];
    const children = [...(childrenByParent.get(parentId) ?? [])].sort((a, b) => {
      const ah = headerOf(a);
      const bh = headerOf(b);
      const byTime = Number(ah.createdAt ?? 0) - Number(bh.createdAt ?? 0);
      return byTime !== 0 ? byTime : ah.id.localeCompare(bh.id);
    });
    for (const child of children) {
      const childHeader = headerOf(child);
      if (seen.has(childHeader.id)) {
        throw new RecycleError(
          "subagent-cycle",
          "subagent 关系图存在重复或循环，已拒绝删除",
          { status: 409 },
        );
      }
      seen.add(childHeader.id);
      orderedIds.push(childHeader.id);
    }
  }

  return {
    rootId,
    sessionIds: orderedIds,
    members: orderedIds.map((id) => byId.get(id)),
  };
}

/**
 * Stable fingerprint of what the user was shown. Any reload, append, new
 * child or changed path makes it invalid and forces a fresh preview.
 */
export function planTokenFor(rootId, snapshots) {
  const parts = snapshots.map((snapshot) => {
    const header = headerOf(snapshot) ?? {};
    return {
      id: header.id,
      createdAt: header.createdAt,
      origin: header.origin ?? null,
      parentSession: header.parentSession ?? null,
      delegationDepth: header.delegationDepth ?? 0,
      revision: snapshot.revision ?? null,
      eventCount: snapshot.eventCount ?? null,
      sizeBytes: snapshot.sizeBytes ?? null,
      formatStatus: snapshot.formatStatus ?? null,
      location: snapshot.location
        ? { kind: snapshot.location.kind, path: snapshot.location.path }
        : null,
    };
  });
  return createHash("sha256")
    .update(JSON.stringify({ rootId, members: parts }))
    .digest("hex");
}
