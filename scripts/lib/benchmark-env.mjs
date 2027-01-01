import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import zlib from "node:zlib";

export async function environmentInfo() {
  let cpuModel = "";
  try {
    cpuModel = os.cpus()?.[0]?.model?.trim() ?? "";
  } catch {
    cpuModel = "";
  }
  const cpuCount = os.cpus()?.length ?? 0;
  let blockBytes = null;
  try {
    const stat = fs.statfsSync(os.tmpdir());
    blockBytes = stat.bsize ?? null;
  } catch {
    blockBytes = null;
  }
  let diskExtra = "";
  try {
    if (process.platform === "darwin") {
      const info = execFileSync("diskutil", ["info", "/"], { encoding: "utf8", timeout: 2000 });
      const fsType = info
        .split("\n")
        .find((line) => /File System Personality|Type \(Bundle\)/.test(line))
        ?.split(":")[1]
        ?.trim();
      const ssd = info
        .split("\n")
        .find((line) => /Solid State/.test(line))
        ?.split(":")[1]
        ?.trim();
      if (fsType) diskExtra = fsType;
      if (ssd) diskExtra = `${diskExtra ? `${diskExtra} ` : ""}${ssd === "Yes" ? "SSD" : "磁盘"}`;
    }
  } catch {
    // best effort only
  }
  const osLabel = process.platform === "darwin"
    ? `macOS ${os.release()} ${os.arch()}`
    : `${os.platform()} ${os.release()} ${os.arch()}`;

  let zstdInfo = null;
  let multiFrameStream = false;
  let streamApi = false;
  try {
    streamApi = typeof zlib.createZstdDecompress === "function";
    zstdInfo = process.versions.zstd ?? null;
    const probe = Buffer.concat([
      zlib.zstdCompressSync(Buffer.from("a")),
      zlib.zstdCompressSync(Buffer.from("b")),
    ]);
    const dec = zlib.createZstdDecompress();
    const chunks = [];
    await new Promise((resolve) => {
      dec.on("data", (chunk) => chunks.push(chunk));
      dec.on("end", () => {
        multiFrameStream = Buffer.concat(chunks).toString("utf8") === "ab";
        resolve();
      });
      dec.on("error", () => resolve());
      dec.end(probe);
    });
  } catch {
    streamApi = false;
    multiFrameStream = false;
  }

  return {
    os: osLabel,
    cpu: `${cpuModel || "unknown"} × ${cpuCount} 逻辑核`,
    disk: `${diskExtra || "本地临时卷"} · ${blockBytes ?? "unknown"} B 块`,
    node: process.version,
    zstd: {
      library: zstdInfo,
      streamApi,
      multiFrameStream,
      pluginPath: multiFrameStream ? "native" : "fallback",
    },
  };
}
