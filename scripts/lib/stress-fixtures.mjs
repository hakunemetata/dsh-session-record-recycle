import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { ManifestStore } from "../../lib/manifest.js";

const RECYCLE_DIR = "session-recycle";

function missingAs(fallback) {
  return (error) => {
    if (error.code === "ENOENT") return fallback;
    throw error;
  };
}

export function auditExists(filePath) {
  return fsp.access(filePath).then(() => true).catch(missingAs(false));
}

export function auditDirectory(dirPath) {
  return fsp.readdir(dirPath).catch(missingAs([]));
}

export async function auditEntries(filePath, key) {
  const contents = await fsp.readFile(filePath, "utf8").catch(missingAs(null));
  if (contents === null) return [];
  const entries = JSON.parse(contents)?.[key];
  if (!Array.isArray(entries)) throw new Error(`invalid audit file ${filePath}: expected ${key} array`);
  return entries;
}

export function hashOf(data) {
  return createHash("sha256").update(data).digest("hex");
}

export function imageRecord(hash) {
  return {
    type: "message",
    content: [
      {
        type: "image",
        attachment: {
          attachmentId: `sha256:${hash}`,
          mediaType: "image/png",
          bytes: 1,
          width: 1,
          height: 1,
          name: hash,
        },
      },
    ],
  };
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(lanes);
  return results;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create an isolated synthetic fixture root. Everything lives below `root`:
 *   home/ tmp/ sessions/ dsh/ sentinels/
 * Only `dsh/session-recycle` holds recycle-bin metadata; the target sessions
 * are already in the trash with a valid manifest and v4 JSONL logs.
 */
export async function createFixture(options = {}) {
  const seed = Number.isInteger(options.seed) ? options.seed : 20261231;
  const scenario = options.scenario ?? "clear";
  const items = Number.isInteger(options.items) && options.items >= 1 ? options.items : 20;
  const bytesPerSession = Number.isFinite(options.bytesPerSession) && options.bytesPerSession >= 256
    ? Math.floor(options.bytesPerSession)
    : 5_000_000;
  const backgroundSessions = Number.isInteger(options.backgroundSessions) && options.backgroundSessions >= 0
    ? options.backgroundSessions
    : 100;
  const backgroundStorages = Number.isInteger(options.backgroundStorages) && options.backgroundStorages >= 0
    ? options.backgroundStorages
    : 100;
  const exclusiveImages = Number.isInteger(options.exclusiveImages) && options.exclusiveImages >= 0
    ? Math.min(options.exclusiveImages, items)
    : Math.min(100, items);
  const root = path.resolve(options.root);

  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  const dshHome = path.join(root, "dsh");
  const sessionRoot = path.join(root, "sessions");
  const sentinelDir = path.join(root, "sentinels");
  const store = new ManifestStore(path.join(dshHome, RECYCLE_DIR), { boundaryRoot: dshHome });

  await Promise.all([
    fsp.mkdir(home, { recursive: true }),
    fsp.mkdir(tmp, { recursive: true }),
    fsp.mkdir(dshHome, { recursive: true }),
    fsp.mkdir(sessionRoot, { recursive: true }),
    fsp.mkdir(sentinelDir, { recursive: true }),
  ]);
  await store.ensureDirs();

  async function addImageObject(label, content) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const hash = hashOf(data);
    const objectPath = path.join(dshHome, "attachments", "v1", "objects", hash.slice(0, 2), hash);
    await fsp.mkdir(path.dirname(objectPath), { recursive: true });
    await fsp.writeFile(objectPath, data);
    return { label, hash, objectPath, bytes: data.length };
  }

  const sharedImage = await addImageObject("shared", `stress-shared-image-${seed}`);
  const orphanImage = await addImageObject("orphan", `stress-orphan-image-${seed}`);

  const exclusiveObjects = [];
  for (let i = 0; i < exclusiveImages; i += 1) {
    exclusiveObjects.push(await addImageObject(`exclusive-${i}`, `stress-exclusive-image-${seed}-${i}`));
  }

  // Sentinels that must never be touched by purge.
  const sentinels = {
    workspace: path.join(sentinelDir, "workspace-sentinel.txt"),
    userOriginal: path.join(sentinelDir, "user-original.png"),
    searchIndex: path.join(sentinelDir, "search-index.sqlite"),
  };
  await fsp.writeFile(sentinels.workspace, "stress workspace sentinel\n", "utf8");
  await fsp.writeFile(sentinels.userOriginal, Buffer.from("stress-user-original-image"));
  await fsp.writeFile(sentinels.searchIndex, Buffer.from("stress-search-index"));

  // Background live sessions scanned by every retained-image re-scan.
  const sharedLine = JSON.stringify(imageRecord(sharedImage.hash)) + "\n";
  const probeSessionId = options.probeSessionId ?? "bench-live-0";
  let probeLogPath = null;
  let probeLogBytes = 0;
  const liveIds = Array.from({ length: backgroundSessions }, (_, i) => `bench-live-${i}`);
  await mapLimit(liveIds, 64, async (id, i) => {
    const dir = path.join(sessionRoot, "background", id);
    await fsp.mkdir(dir, { recursive: true });
    const header = JSON.stringify({
      type: "session",
      version: 4,
      id,
      createdAt: 1000 + i,
      cwd: null,
    }) + "\n";
    const text = header + (i < 20 ? sharedLine : "");
    const logPath = path.join(dir, "session.v4.jsonl");
    await fsp.writeFile(logPath, text, "utf8");
    if (id === probeSessionId) {
      probeLogPath = logPath;
      probeLogBytes = Buffer.byteLength(text, "utf8");
    }
  });

  let probeSnapshot = null;
  if (probeLogPath) {
    probeSnapshot = {
      header: { version: 4, id: probeSessionId, createdAt: 1000, cwd: null },
      formatStatus: "current",
      revision: 1,
      eventCount: 2,
      sizeBytes: probeLogBytes,
      location: { kind: "jsonl", path: probeLogPath },
    };
  }

  // Retained storage JSON files; every one references the shared image.
  const storageDir = path.join(dshHome, "storages", "bench-retained");
  if (backgroundStorages > 0) {
    await fsp.mkdir(storageDir, { recursive: true });
    const storagePrefix = `{"attachmentId":"sha256:${sharedImage.hash}","note":"stress-retained-`;
    await mapLimit(Array.from({ length: backgroundStorages }, (_, i) => i), 64, async (i) => {
      await fsp.writeFile(
        path.join(storageDir, `bench-retained-${String(i).padStart(5, "0")}.json`),
        `${storagePrefix}${i}"}\n`,
        "utf8",
      );
    });
  }

  // Targets: valid v4 JSONL logs moved into trash, with a matching manifest.
  const cacheDir = path.join(dshHome, "storages", "session_projcache", "sessions");
  if (items > 0) await fsp.mkdir(cacheDir, { recursive: true });

  const fillerLine = `${JSON.stringify({
    type: "message",
    content: `stress-filler-${seed}-${"x".repeat(140)}`,
  })}\n`;
  const fillerByteLength = Buffer.byteLength(fillerLine, "utf8");
  const fillerLinesPerChunk = Math.max(1, Math.floor(48_000 / fillerByteLength));
  const fillerChunk = Buffer.from(fillerLine.repeat(fillerLinesPerChunk), "utf8");
  const maxExclusive = exclusiveImages;

  const targetItems = await mapLimit(
    Array.from({ length: items }, (_, i) => i),
    8,
    async (i) => {
      const sessionId = `target-${String(i).padStart(5, "0")}`;
      const itemId = `r-stress-${String(i).padStart(5, "0")}`;
      const project = `bench-project-${i % 7}`;
      const relative = `${project}/${sessionId}`;
      const itemDir = path.join(store.trashDir, itemId);
      const logDir = path.join(itemDir, ...relative.split("/"));
      await fsp.mkdir(logDir, { recursive: true });
      const logPath = path.join(logDir, "session.v4.jsonl");

      const header = JSON.stringify({
        type: "session",
        version: 4,
        id: sessionId,
        createdAt: 1000 + i,
        cwd: null,
      }) + "\n";
      const prefix = [
        header,
        i < 20 ? sharedLine : "",
        i < maxExclusive ? `${JSON.stringify(imageRecord(exclusiveObjects[i].hash))}\n` : "",
      ].join("");
      let written = Buffer.byteLength(prefix, "utf8");
      const appendHandle = await fsp.open(logPath, "w");
      try {
        await appendHandle.write(prefix, null, "utf8");
        while (written + fillerChunk.length <= bytesPerSession) {
          await appendHandle.write(fillerChunk);
          written += fillerChunk.length;
        }
        if (written < bytesPerSession) {
          // Keep the file valid JSONL: write complete filler lines only,
          // possibly slightly over the byte target.
          const tailCount = Math.max(1, Math.ceil((bytesPerSession - written) / fillerByteLength));
          const tail = Buffer.from(fillerLine.repeat(tailCount), "utf8");
          await appendHandle.write(tail);
          written += tail.length;
        }
        await appendHandle.sync();
      } finally {
        await appendHandle.close();
      }
      const stat = await fsp.stat(logPath);
      const lifecycle = { createdAt: 1000 + i, cwd: null, isSeeded: false };
      const member = {
        sessionId,
        origin: null,
        isRoot: true,
        sizeBytes: stat.size,
        relative,
        lifecycle,
      };
      const item = {
        id: itemId,
        rootId: sessionId,
        rootLabel: sessionId,
        deletedAt: new Date(Date.now() - 3600_000).toISOString(),
        sessionIds: [sessionId],
        members: [member],
        totalBytes: stat.size,
        workspaceState: { memberships: [], archivedSessionIds: [], pinnedSessionIds: [] },
      };
      if (i < 20) {
        await fsp.writeFile(
          path.join(cacheDir, `${sessionId}.json`),
          JSON.stringify({
            identity: lifecycle,
            attachmentId: `sha256:${i < maxExclusive ? exclusiveObjects[i].hash : sharedImage.hash}`,
          }),
          "utf8",
        );
      }
      return { item, itemId, sessionId, itemDir, logPath, relative, sizeBytes: stat.size };
    },
  );

  const manifest = {
    version: 2,
    revision: 0,
    sessionRoot,
    items: targetItems.map((entry) => entry.item),
  };
  await store.save(manifest);

  const actualInputBytes = targetItems.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  const fixture = {
    root,
    home,
    tmp,
    dshHome,
    sessionRoot,
    sentinelDir,
    scenario,
    seed,
    items,
    bytesPerSession,
    inputBytes: actualInputBytes,
    backgroundSessions,
    backgroundStorages,
    probeSessionId,
    probeSnapshot,
    sharedImage,
    orphanImage,
    exclusiveImages: exclusiveObjects.map((image, index) => ({
      index,
      ...image,
      itemIndex: index < maxExclusive ? index : null,
    })),
    sentinels,
    storageDir,
    cacheDir,
    targetItems: targetItems.map((entry) => ({
      itemId: entry.itemId,
      sessionId: entry.sessionId,
      itemDir: entry.itemDir,
      logPath: entry.logPath,
      relative: entry.relative,
      sizeBytes: entry.sizeBytes,
    })),
    manifestItemIds: targetItems.map((entry) => entry.itemId),
    manifestPath: path.join(dshHome, RECYCLE_DIR, "manifest.json"),
    recycleDir: path.join(dshHome, RECYCLE_DIR),
    liveLogSamplePaths: [
      path.join(sessionRoot, "background", "bench-live-0", "session.v4.jsonl"),
      backgroundSessions > 1
        ? path.join(sessionRoot, "background", `bench-live-${backgroundSessions - 1}`, "session.v4.jsonl")
        : null,
    ].filter(Boolean),
  };
  return fixture;
}

export { sleep };
