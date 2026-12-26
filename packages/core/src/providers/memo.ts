/**
 * Most callers that share one failure. Every file of a show may wait for the
 * same request; when it fails, the others try again instead of all failing
 * with it, so one dropped connection does not lose a whole show.
 */
export const MAX_CALLERS_PER_FAILURE = 6;

/** A call in progress (or done) and how many callers have asked for it. */
export interface SharedCall<T> {
  promise: Promise<T>;
  callers: number;
}

/**
 * Join `call`. Past the first few callers, a failure runs `again` instead;
 * the owner of the call must have forgotten it by then.
 */
export function shareCall<T>(call: SharedCall<T>, again: () => Promise<T>): Promise<T> {
  call.callers += 1;
  return call.callers <= MAX_CALLERS_PER_FAILURE ? call.promise : call.promise.catch(again);
}

/**
 * In-memory results for the lifetime of one provider client.
 *
 * A client lives for one run (a CLI command, or one fetch in the desktop
 * app). Episode lookups ask for the same season listing, episode group, or
 * translation once per file; the response cache already answers repeats, but
 * it can be off, and reading and parsing a cache file per file is wasted
 * work. This keeps each result for the run, so one is requested once.
 *
 * Concurrent callers share the pending promise. A failure is forgotten, so
 * the next caller tries again; so do callers past the first few that were
 * waiting for it (`shareCall`).
 */
export class RunMemo {
  private readonly results = new Map<string, SharedCall<unknown>>();

  /** The result for `key`, starting `start` the first time. */
  run<T>(key: string, start: () => Promise<T>): Promise<T> {
    const existing = this.results.get(key);
    if (existing) return shareCall(existing as SharedCall<T>, () => this.run(key, start));
    const promise = start();
    const call: SharedCall<T> = { promise, callers: 1 };
    this.results.set(key, call);
    promise.catch(() => {
      if (this.results.get(key) === call) this.results.delete(key);
    });
    return promise;
  }
}
