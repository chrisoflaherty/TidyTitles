/**
 * Names shown while a fetch still runs: collects the files whose lookup has
 * ended and hands their names on in batches. For display only; the plan is
 * made from all files when the fetch ends. No Electron imports.
 */

import { outputKindFor, type PlannedMediaFile } from "@tidytitles/core";
import type { EarlyName } from "../shared/ipc";

/** At most one batch in this time. */
export const EARLY_NAMES_MS = 100;
/**
 * At most this many names per batch; the rest wait for the next one. Lookups
 * over the network never get near it. When everything is cached, it keeps
 * naming files twice (here and in the plan) from slowing the fetch down.
 */
export const EARLY_NAMES_BATCH = 250;

export interface EarlyNamesOptions {
  /** Where each file would go on its own; undefined: no name to show. */
  destinations: (files: readonly PlannedMediaFile[]) => Promise<(string | undefined)[]>;
  send: (names: EarlyName[]) => void;
}

export class EarlyNames {
  private waiting: { id: number; file: PlannedMediaFile }[] = [];
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly options: EarlyNamesOptions) {}

  /** A lookup ended. Files without a match stay as they are until the plan says why. */
  add(id: number, file: PlannedMediaFile): void {
    if (this.closed || !file.matchedMetadata) return;
    this.waiting.push({ id, file });
    this.timer ??= setTimeout(() => void this.flush(), EARLY_NAMES_MS);
  }

  /** The fetch ended, however it did: nothing is sent from here on. */
  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.waiting = [];
  }

  private async flush(): Promise<void> {
    const batch = this.waiting.splice(0, EARLY_NAMES_BATCH);
    try {
      const destinations = await this.options.destinations(batch.map(({ file }) => file));
      if (this.closed) return;
      const names = batch.flatMap(({ id, file }, i): EarlyName[] => {
        const destination = destinations[i];
        const kind = outputKindFor(file.matchedMetadata);
        return destination !== undefined && kind ? [{ id, destination, kind }] : [];
      });
      if (names.length > 0) this.options.send(names);
    } catch {
      // Display only: a real problem comes up again when the plan is made.
    } finally {
      this.timer = undefined;
      if (this.waiting.length > 0) this.timer = setTimeout(() => void this.flush(), EARLY_NAMES_MS);
    }
  }
}
