/** Resolve filesystem UUIDs once per history batch. Device numbers can be
 * reused for another disk on the next mount, so never cache across batches. */
import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const limits = { timeout: 3_000, maxBuffer: 4 * 1024 * 1024 };

async function macVolumes(): Promise<[string, string][]> {
  // Use device nodes, not mount paths supplied by a disk label. Convert the
  // property list with the system parser so nested APFS volumes work too.
  const { stdout } = await run("/usr/sbin/diskutil", ["list", "-plist"], limits);
  const json = run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], limits);
  json.child.stdin?.on("error", () => {}).end(stdout);
  const devices: [string, string][] = [];
  function visit(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const { DeviceIdentifier: disk, VolumeUUID: id, MountPoint: mount } = value as Record<string, unknown>;
    if (typeof disk === "string" && /^disk\d+(s\d+)*$/.test(disk) && typeof id === "string" && mount) {
      devices.push([`/dev/${disk}`, id]);
    }
    for (const child of Object.values(value)) visit(child);
  }
  visit(JSON.parse((await json).stdout));
  return devices;
}

/** Map OS device numbers to filesystem UUIDs. The caller rejects ambiguous IDs. */
export async function volumeIds(): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  try {
    const devices: [string, string][] = process.platform === "darwin"
      ? await macVolumes()
      : process.platform === "linux"
        ? (await readdir("/dev/disk/by-uuid")).map((id) => [`/dev/disk/by-uuid/${id}`, id])
        : [];
    for (const [node, uuid] of devices) {
      if (!/^[0-9a-f-]{8,64}$/i.test(uuid)) continue;
      const info = await stat(node, { bigint: true }).catch(() => undefined);
      if (info?.isBlockDevice()) ids.set(String(info.rdev), uuid.toLowerCase());
    }
  } catch {
    // Unsupported hosts or unavailable system utilities: use strict device
    // checks for new entries, and leave previously identified volumes alone.
    return new Map();
  }
  return ids;
}
