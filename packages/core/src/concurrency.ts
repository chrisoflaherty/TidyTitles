/**
 * Small concurrency helpers for the rename workflow: a FIFO limiter, a
 * bounded `map`, abortable waits, and progress that is reported in input
 * order. Internal to core (not exported from the package index).
 */

import type { ProgressCallback } from "./renamer";

/**
 * What to call when a signal aborts, in the order it was asked for. A
 * signal scans its listeners on every add, so thousands of files waiting on
 * one signal share a single listener, which is removed with the last of them.
 */
interface AbortCallbacks {
  callbacks: Set<() => void>;
  listener: () => void;
}

const abortCallbacks = new WeakMap<AbortSignal, AbortCallbacks>();

/** Call `callback` (which must not throw) once if `signal`, not yet aborted, aborts. */
function onceAborted(signal: AbortSignal, callback: () => void): void {
  let shared = abortCallbacks.get(signal);
  if (!shared) {
    const callbacks = new Set<() => void>();
    const listener = (): void => {
      abortCallbacks.delete(signal);
      for (const call of callbacks) call();
    };
    shared = { callbacks, listener };
    abortCallbacks.set(signal, shared);
    signal.addEventListener("abort", listener, { once: true });
  }
  shared.callbacks.add(callback);
}

/** Undo `onceAborted`; does nothing once the signal has aborted. */
function forgetAborted(signal: AbortSignal, callback: () => void): void {
  const shared = abortCallbacks.get(signal);
  if (!shared?.callbacks.delete(callback) || shared.callbacks.size > 0) return;
  abortCallbacks.delete(signal);
  signal.removeEventListener("abort", shared.listener);
}

/** Reject with the signal's reason as soon as it aborts. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // The promise's own outcome no longer matters; keep it from going unhandled.
    promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    onceAborted(signal, onAbort);
    promise.then(
      (value) => {
        forgetAborted(signal, onAbort);
        resolve(value);
      },
      (error: unknown) => {
        forgetAborted(signal, onAbort);
        reject(error);
      },
    );
  });
}

function validateLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`Invalid limit: ${limit}`);
}

/** A task in line for a slot; the line is a doubly linked list. */
interface Waiter {
  grant: () => void;
  previous?: Waiter | undefined;
  next?: Waiter | undefined;
}

/** Runs at most `limit` tasks at once; waiting tasks start in the order they asked. */
export class Limiter {
  private active = 0;
  private first: Waiter | undefined;
  private last: Waiter | undefined;

  constructor(readonly limit: number) {
    validateLimit(limit);
  }

  /**
   * Run `task` when a slot is free. With a signal, a task that has not
   * started when the signal aborts never starts (the call rejects with the
   * signal's reason); a task that has started runs to completion.
   */
  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.active < this.limit) {
      this.active += 1;
    } else {
      await this.waitForSlot(signal);
    }
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      this.release();
    }
  }

  /** Wait in line for a slot; leaving the line on abort. */
  private waitForSlot(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        this.leave(waiter);
        reject(signal!.reason);
      };
      const waiter: Waiter = {
        grant: () => {
          if (signal) forgetAborted(signal, onAbort);
          resolve();
        },
        previous: this.last,
      };
      if (this.last) this.last.next = waiter;
      else this.first = waiter;
      this.last = waiter;
      if (signal) onceAborted(signal, onAbort);
    });
  }

  /** Take a waiter out of the line, wherever it stands. */
  private leave(waiter: Waiter): void {
    if (waiter.previous) waiter.previous.next = waiter.next;
    else this.first = waiter.next;
    if (waiter.next) waiter.next.previous = waiter.previous;
    else this.last = waiter.previous;
    waiter.previous = waiter.next = undefined;
  }

  private release(): void {
    const next = this.first;
    // The slot passes directly to the next waiter, so `active` stays the same.
    if (next) {
      this.leave(next);
      next.grant();
    } else {
      this.active -= 1;
    }
  }
}

/**
 * Map `items` with at most `limit` calls in flight. The result keeps input
 * order. The first rejection rejects the whole call; items not yet started
 * are not started.
 */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  validateLimit(limit);
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index]!, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * Progress for work that finishes out of order. Each item is reported when
 * it and every item before it are done, so `current` counts up 1, 2, ...,
 * `total` and the messages appear in input order whatever finishes first.
 *
 * While held (a selection prompt is open), nothing is reported; reports
 * that came due are sent when the hold is released.
 */
export class OrderedProgress {
  private readonly messages: Array<string | undefined>;
  private reported = 0;
  private holds = 0;

  constructor(
    readonly total: number,
    private readonly callback: ProgressCallback | undefined,
  ) {
    this.messages = new Array<string | undefined>(total);
  }

  /** Mark item `index` done, with the message to show for it. */
  complete(index: number, message: string): void {
    this.messages[index] = message;
    this.flush();
  }

  /** Stop reporting until `release` is called (holds nest). */
  hold(): void {
    this.holds += 1;
  }

  release(): void {
    this.holds = Math.max(0, this.holds - 1);
    this.flush();
  }

  private flush(): void {
    while (
      this.holds === 0 &&
      this.reported < this.total &&
      this.messages[this.reported] !== undefined
    ) {
      const message = this.messages[this.reported]!;
      this.messages[this.reported] = undefined;
      this.reported += 1;
      this.callback?.(this.reported, this.total, message);
    }
  }
}
