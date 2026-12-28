import { stat } from "node:fs/promises";
import type { HistoryOperation } from "./config";
import type { FileFingerprint } from "./transfer";
import { volumeIds } from "./volumes";

function fingerprints(op: HistoryOperation): FileFingerprint[] {
  const all = [op.fingerprint, op.sourceFingerprint, op.tags?.fingerprint];
  for (const file of op.associatedFiles) all.push(file.fingerprint, file.sourceFingerprint);
  for (const file of op.createdFiles ?? []) all.push(file.fingerprint);
  return all.filter((f) => f !== undefined);
}

/** Enrich the history snapshot without changing the caller's transfer records. */
export async function recordVolumes(operations: HistoryOperation[]): Promise<HistoryOperation[]> {
  if (process.platform !== "darwin" && process.platform !== "linux") return operations;
  const devices = new Set(operations.flatMap(fingerprints).map((fp) => fp.dev));
  if (!devices.size) return operations;
  // Keep the common system-disk-only path free of volume enumeration.
  const root = await stat("/", { bigint: true }).catch(() => undefined);
  if (root) devices.delete(String(root.dev));
  if (!devices.size) return operations;
  const ids = await volumeIds();
  if (!ids.size) return operations;
  return operations.map((op) => {
    const copy = structuredClone(op);
    for (const fp of fingerprints(copy)) {
      const id = ids.get(fp.dev);
      if (id && devices.has(fp.dev)) fp.volumeId ??= id;
    }
    return copy;
  });
}

/** Translate only a verified volume. Keep the entry read from disk untouched
 * for the history lock's compare-and-replace check. */
export async function resolveVolumes(operations: HistoryOperation[]): Promise<(HistoryOperation | undefined)[]> {
  if (!operations.some((op) => fingerprints(op).some((fp) => fp.volumeId !== undefined))) return operations;
  const byId = new Map<string, string | undefined>();
  for (const [dev, id] of await volumeIds()) byId.set(id, byId.has(id) ? undefined : dev);
  return operations.map((op) => {
    const copy = structuredClone(op);
    for (const fp of fingerprints(copy)) {
      if (fp.volumeId === undefined) continue;
      const dev = byId.get(fp.volumeId);
      if (!dev || (dev !== fp.dev && fp.ino === "0")) return undefined;
      fp.dev = dev;
    }
    return copy;
  });
}
