import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import zlib from "node:zlib";

function commandOutput(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function macDiskInfo(volumeDir) {
  // diskutil accepts a device or mount point. Resolve the actual temp path to
  // its device first, since it may be on a separate (or non-APFS) volume.
  const device = commandOutput("df", ["-P", volumeDir]).split("\n").at(-1).trim().split(/\s+/)[0];
  if (!device.startsWith("/dev/")) return "";
  const info = commandOutput("diskutil", ["info", device]);
  let fsType = (/File System Personality:[ \t]*([^\n]+)/.exec(info) ??
    /Type \(Bundle\):[ \t]*([^\n]+)/.exec(info))?.[1].trim();
  if (!fsType) {
    // diskutil can be unavailable in sandboxed sessions while mount still
    // reports the filesystem on that device.
    const volume = commandOutput("mount", []).split("\n").find((line) => line.startsWith(`${device} on `));
    const mountedType = /\(([^(),]+)(?:, [^()]*)?\)$/.exec(volume)?.[1];
    fsType = mountedType === "apfs" ? "APFS" : mountedType;
  }
  const solidState = /Solid State:[ \t]*(Yes|No)\b/.exec(info)?.[1];
  const medium = solidState === "Yes" ? "SSD" : solidState === "No" ? "磁盘" : "";
  return [fsType, medium].filter(Boolean).join(" ");
}

export async function environmentInfo(volumeDir) {
  let cpus;
  try {
    cpus = os.cpus();
  } catch {
    cpus = [];
  }
  const cpuModel = cpus[0]?.model?.trim() || "unknown";
  let blockBytes = null;
  try {
    const stat = fs.statfsSync(volumeDir);
    blockBytes = stat.bsize ?? null;
  } catch {
    blockBytes = null;
  }
  const kernelRelease = os.release();
  const isMac = process.platform === "darwin";
  const diskExtra = isMac ? macDiskInfo(volumeDir) : "";
  const productVersion = isMac ? commandOutput("sw_vers", ["-productVersion"]) : "";
  const system = productVersion ? `macOS ${productVersion}` : `${isMac ? "Darwin" : os.platform()} ${kernelRelease}`;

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
    os: `${system} ${os.arch()}`,
    kernelRelease,
    cpu: `${cpuModel} × ${cpus.length} 逻辑核`,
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
