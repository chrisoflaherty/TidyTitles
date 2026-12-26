import { afterEach, describe, expect, it, vi } from "vitest";
import { abortable, Limiter, mapConcurrent, OrderedProgress } from "../src/concurrency";

afterEach(() => {
  vi.useRealTimers();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Limiter", () => {
  it("runs at most `limit` tasks, starting waiters in order", async () => {
    const limiter = new Limiter(2);
    const started: number[] = [];
    const finish: Array<() => void> = [];
    const runs = [0, 1, 2, 3].map((i) =>
      limiter.run(
        () =>
          new Promise<number>((resolve) => {
            started.push(i);
            finish[i] = () => resolve(i);
          }),
      ),
    );
    await tick();
    expect(started).toEqual([0, 1]);
    finish[1]!();
    await tick();
    expect(started).toEqual([0, 1, 2]);
    finish[0]!();
    finish[2]!();
    await tick();
    finish[3]!();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3]);
  });

  it("a waiter that is aborted leaves the line without taking a slot", async () => {
    const limiter = new Limiter(1);
    let release!: () => void;
    const first = limiter.run(() => new Promise<void>((resolve) => (release = resolve)));
    const controller = new AbortController();
    const second = limiter.run(async () => "never", controller.signal);
    controller.abort(new Error("stop"));
    await expect(second).rejects.toThrow("stop");
    release();
    await first;
    expect(await limiter.run(async () => "ok")).toBe("ok");
  });

  it("does not start a task once the signal has aborted", async () => {
    const limiter = new Limiter(1);
    let ran = false;
    await expect(
      limiter.run(async () => {
        ran = true;
      }, AbortSignal.abort(new Error("gone"))),
    ).rejects.toThrow("gone");
    expect(ran).toBe(false);
  });

  it("rejects an invalid limit", () => {
    expect(() => new Limiter(0)).toThrow(RangeError);
  });
});

describe("Limiter jobs", () => {
  /** Jobs of one task each that all wait for the first one's task, except the last `own` jobs. */
  function sharingJobs(limiter: Limiter, sharing: number, own: number) {
    const started: string[] = [];
    let finish!: () => void;
    const shared = new Promise<void>((resolve) => (finish = resolve));
    const task = (name: string) => () => {
      started.push(name);
      return shared;
    };
    const jobs = [
      limiter.job((start) => start(task("shared"))),
      ...Array.from({ length: sharing - 1 }, () => limiter.job(() => shared)),
      ...Array.from({ length: own }, (_, i) => limiter.job((start) => start(task(`own ${i}`)))),
    ];
    return { started, finish, done: Promise.all(jobs) };
  }

  it("lets later jobs use the slots of jobs that only wait, evenly spread and up to the rate", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const limiter = new Limiter(6, 4);
    const { started, finish, done } = sharingJobs(limiter, 6, 7);
    const counts: number[] = [];
    for (let ms = 0; ms < 1500; ms += 250) {
      await vi.advanceTimersByTimeAsync(ms === 0 ? 249 : 250);
      counts.push(started.length);
    }
    expect(counts).toEqual([1, 2, 3, 4, 5, 6]); // 4 per second
    await vi.advanceTimersByTimeAsync(5000);
    expect(started).toHaveLength(6); // never more than 6 at once
    finish();
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no extra task while the oldest jobs reach the rate themselves", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const limiter = new Limiter(2, 4);
    const started: string[] = [];
    const run = (name: string, ms: number) => () => {
      started.push(name);
      return new Promise<void>((resolve) => setTimeout(resolve, ms));
    };
    const done = Promise.all([
      limiter.job(async (start) => {
        for (let i = 0; i < 20; i++) await start(run("oldest", 100));
      }),
      limiter.job(() => new Promise<void>((resolve) => setTimeout(resolve, 2000))),
      limiter.job((start) => start(run("extra", 100))),
    ]);
    await vi.advanceTimersByTimeAsync(1950);
    expect(started).toEqual(Array(20).fill("oldest"));
    await vi.advanceTimersByTimeAsync(1000);
    await done;
    expect(started).toHaveLength(21);
  });

  it("runs an extra task that failed again in its turn, but only after stopExtra", async () => {
    for (const trouble of [true, false]) {
      const limiter = new Limiter(2, Infinity);
      let finish!: () => void;
      const shared = new Promise<void>((resolve) => (finish = resolve));
      let calls = 0;
      const oldest = [limiter.job((start) => start(() => shared)), limiter.job(() => shared)];
      const extra = limiter.job((start) =>
        start(async () => {
          calls += 1;
          if (calls > 1) return "ok";
          if (trouble) limiter.stopExtra();
          throw new Error("failed");
        }),
      );
      const result = extra.catch((error: Error) => error.message);
      await tick();
      expect(calls).toBe(1);
      finish();
      await Promise.all(oldest);
      expect(await result).toBe(trouble ? "ok" : "failed");
      expect(calls).toBe(trouble ? 2 : 1);
    }
  });

  it("keeps later jobs waiting without a rate, and after stopExtra", async () => {
    for (const limiter of [new Limiter(6), new Limiter(6, Infinity)]) {
      limiter.stopExtra();
      const { started, finish, done } = sharingJobs(limiter, 6, 5);
      await new Promise((r) => setTimeout(r, 5));
      expect(started).toEqual(["shared"]);
      finish();
      await done;
      expect(started).toHaveLength(6);
    }
  });

  it("never holds back the oldest jobs, whatever the rate", async () => {
    const limiter = new Limiter(3, 1);
    const started: number[] = [];
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        limiter.run(async () => {
          started.push(i);
        }),
      ),
    );
    expect(started).toEqual(Array.from({ length: 30 }, (_, i) => i));
  });

  it("starts single tasks only in their turn, and extra tasks past them", async () => {
    const limiter = new Limiter(2, Infinity);
    const started: string[] = [];
    let finish!: () => void;
    const shared = new Promise<void>((resolve) => (finish = resolve));
    const task = (name: string) => () => {
      started.push(name);
      return shared;
    };
    const done = Promise.all([
      limiter.job((start) => start(task("shared"))),
      limiter.job(() => shared),
      limiter.run(task("single")),
      limiter.job((start) => start(task("extra"))),
    ]);
    await tick();
    expect(started).toEqual(["shared", "extra"]);
    finish();
    await done;
    expect(started).toEqual(["shared", "extra", "single"]);
  });

  it("does not deadlock when the oldest jobs wait for a request of a later job", async () => {
    const limiter = new Limiter(2);
    let answer!: () => void;
    const later = new Promise<void>((resolve) => (answer = resolve));
    await Promise.all([
      limiter.job(() => later),
      limiter.job(() => later),
      limiter.job((start) => start(async () => answer())),
    ]);
  });
});

describe("abortable", () => {
  it("passes results through and rejects on abort", async () => {
    expect(await abortable(Promise.resolve(1), new AbortController().signal)).toBe(1);
    const controller = new AbortController();
    const pending = abortable(new Promise(() => undefined), controller.signal);
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });
});

describe("mapConcurrent", () => {
  it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid limit %s", async (limit) => {
    await expect(mapConcurrent([1], limit, async (x) => x)).rejects.toThrow(RangeError);
  });

  it("keeps input order", async () => {
    const out = await mapConcurrent([30, 10, 20], 3, async (ms, i) => {
      await new Promise((r) => setTimeout(r, ms));
      return i;
    });
    expect(out).toEqual([0, 1, 2]);
  });

  it("handles an empty list", async () => {
    expect(await mapConcurrent([], 4, async () => 1)).toEqual([]);
  });
});

describe("OrderedProgress", () => {
  it("reports in index order and holds while asked to", () => {
    const events: Array<[number, number, string]> = [];
    const progress = new OrderedProgress(3, (c, t, m) => events.push([c, t, m]));
    progress.complete(1, "b");
    expect(events).toEqual([]);
    progress.hold();
    progress.complete(0, "a");
    expect(events).toEqual([]);
    progress.release();
    expect(events).toEqual([
      [1, 3, "a"],
      [2, 3, "b"],
    ]);
    progress.complete(2, "c");
    expect(events.at(-1)).toEqual([3, 3, "c"]);
  });
});
