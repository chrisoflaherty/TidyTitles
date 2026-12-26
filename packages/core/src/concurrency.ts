/**
 * Small concurrency helpers for the rename workflow: a FIFO limiter, a gate
 * for the requests of a lookup, a bounded `map`, abortable waits, and
 * progress that is reported in input order. Internal to core (not exported
 * from the package index).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { ProgressCallback } from "./renamer";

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
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function validateLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`Invalid limit: ${limit}`);
}

/** Extra tasks are counted over this long. */
const RATE_WINDOW_MS = 1000;

/** How long nothing may run before a job that is not one of the oldest starts anyway. */
const STALLED_MS = 50;

/**
 * Runs at most `limit` tasks at once; waiting tasks start in the order they
 * asked.
 *
 * A `job` is a lookup of several tasks (requests). The oldest `limit` jobs
 * send theirs as soon as there is room. When they leave room, because they
 * wait for a request they share, later jobs may use it for extra starts. Those
 * are spread evenly and only fill up to `extraPerSecond` starts per second in
 * all. After `stopExtra` there are none: a job waits until it is one of the
 * oldest, as if each job held a slot from start to end, and an extra task that
 * failed by then is run once more in its turn. A single task (`run`) never
 * starts early.
 */
export class Limiter {
  private active = 0;
  private turns = 0;
  /** Turns of unfinished jobs and single tasks, oldest first. */
  private readonly unfinished: number[] = [];
  /** Waiting tasks, by turn. */
  private readonly waiting: Array<{ turn: number; early: boolean; grant: (extra: boolean) => void }> = [];
  /** When the latest tasks started (at most `extraPerSecond`), oldest first. */
  private readonly starts: number[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly limit: number,
    private extraPerSecond = 0,
  ) {
    validateLimit(limit);
  }

  /**
   * Run `task` when a slot is free. With a signal, a task that has not
   * started when the signal aborts never starts (the call rejects with the
   * signal's reason); a task that has started runs to completion.
   */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.job((start) => start(task), signal, false);
  }

  /** Run `job`, which passes each of its tasks to the function it is given. */
  async job<T>(job: (start: RequestGate) => Promise<T>, signal?: AbortSignal, early = true): Promise<T> {
    signal?.throwIfAborted();
    const turn = this.turns++;
    this.unfinished.push(turn);
    try {
      return await job((task) => this.runTask(task, signal, turn, early));
    } finally {
      this.unfinished.splice(this.unfinished.indexOf(turn), 1);
      this.startWaiting();
    }
  }

  /** From now on only the oldest jobs start tasks. */
  stopExtra(): void {
    this.extraPerSecond = 0;
  }

  private async runTask<T>(
    task: () => Promise<T>,
    signal: AbortSignal | undefined,
    turn: number,
    early: boolean,
  ): Promise<T> {
    signal?.throwIfAborted();
    const extra = await this.waitForSlot(signal, turn, early);
    try {
      signal?.throwIfAborted();
      return await task();
    } catch (error) {
      // Extra tasks stopped because of trouble; this one ran into it only because it was early.
      if (!extra || this.extraPerSecond > 0 || signal?.aborted) throw error;
    } finally {
      this.active -= 1;
      this.startWaiting();
    }
    return this.runTask(task, signal, turn, false);
  }

  /** Wait in line for a slot (true for an extra start); leaving the line on abort. */
  private waitForSlot(signal: AbortSignal | undefined, turn: number, early: boolean): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) this.waiting.splice(index, 1);
        this.startWaiting();
        reject(signal!.reason);
      };
      const grant = (extra: boolean): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve(extra);
      };
      const waiter = { turn, early, grant };
      let place = this.waiting.length;
      while (place > 0 && this.waiting[place - 1]!.turn > turn) place -= 1;
      this.waiting.splice(place, 0, waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.startWaiting();
    });
  }

  /** Start waiting tasks: those of the oldest jobs, then extra ones, in line. */
  private startWaiting(): void {
    clearTimeout(this.timer);
    while (this.waiting.length > 0 && this.active < this.limit) {
      if (this.waiting[0]!.turn <= (this.unfinished[this.limit - 1] ?? Infinity)) {
        this.start(0, false);
        continue;
      }
      const next = this.extraPerSecond > 0 ? this.waiting.findIndex((waiter) => waiter.early) : -1;
      if (next < 0) {
        // The oldest jobs may all be waiting for a later one: do not wait forever.
        if (this.active === 0) this.timer = setTimeout(() => this.start(0, false), STALLED_MS);
        return;
      }
      const delay = this.extraDelay();
      if (delay > 0) {
        this.timer = setTimeout(() => this.startWaiting(), Math.ceil(delay));
        return;
      }
      this.start(next, true);
    }
  }

  private start(place: number, extra: boolean): void {
    this.active += 1;
    this.starts.push(performance.now());
    while (this.starts.length > this.extraPerSecond) this.starts.shift();
    this.waiting.splice(place, 1)[0]!.grant(extra);
  }

  /** Milliseconds until the rate allows an extra task. */
  private extraDelay(): number {
    const { starts, extraPerSecond } = this;
    if (starts.length === 0) return 0;
    const spaced = starts.at(-1)! + RATE_WINDOW_MS / extraPerSecond;
    const next = starts.length < extraPerSecond ? spaced : Math.max(spaced, starts[0]! + RATE_WINDOW_MS);
    return next - performance.now();
  }
}

/** Sends one request when there is room for it. */
export type RequestGate = <T>(send: () => Promise<T>) => Promise<T>;

const requestGate = new AsyncLocalStorage<{ send: RequestGate; onTrouble: () => void }>();

/**
 * Run a lookup whose provider sends its requests `throughRequestGate`. The
 * gate follows the lookup through its awaits, so providers do not pass it
 * along; calls outside a lookup (a search from a prompt) have none.
 * `onTrouble` is called when a request fails or the server is overloaded.
 */
export function withRequestGate<T>(send: RequestGate, onTrouble: () => void, lookup: () => Promise<T>): Promise<T> {
  return requestGate.run({ send, onTrouble }, lookup);
}

/** Send a request through the current lookup's gate, or at once without one. */
export function throughRequestGate<T>(send: () => Promise<T>): Promise<T> {
  const gate = requestGate.getStore();
  return gate ? gate.send(send) : send();
}

/** Tell the current lookup's gate, if any, that the server or the connection is in trouble. */
export function reportRequestTrouble(): void {
  requestGate.getStore()?.onTrouble();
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
