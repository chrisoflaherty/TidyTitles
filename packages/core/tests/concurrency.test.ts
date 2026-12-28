import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { abortable, Limiter, mapConcurrent, OrderedProgress } from "../src/concurrency";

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

  it("keeps the order of the others when waiters leave from anywhere in the line", async () => {
    const limiter = new Limiter(1);
    let release!: () => void;
    const first = limiter.run(() => new Promise<void>((resolve) => (release = resolve)));
    const [a, b] = [new AbortController(), new AbortController()];
    const signals = [a.signal, undefined, b.signal, a.signal, b.signal, undefined, a.signal];
    const started: number[] = [];
    const wait = (i: number, signal?: AbortSignal) =>
      limiter.run(async () => started.push(i), signal);
    const settled = Promise.allSettled(signals.map((signal, i) => wait(i, signal)));
    a.abort(new Error("a stopped"));
    // Joining after the last waiter left still goes to the end of the line.
    const late = wait(7, b.signal);
    release();
    await Promise.all([first, late]);

    expect(started).toEqual([1, 2, 4, 5, 7]);
    expect((await settled).map((r) => (r.status === "rejected" ? r.reason.message : "ran"))).toEqual(
      ["a stopped", "ran", "ran", "a stopped", "ran", "ran", "a stopped"],
    );
    expect(getEventListeners(b.signal, "abort")).toHaveLength(0);
  });

  it("lets started tasks finish and rejects the waiters in order on abort", async () => {
    const limiter = new Limiter(2);
    const controller = new AbortController();
    const finish: Array<() => void> = [];
    const settled: string[] = [];
    const runs = [0, 1, 2, 3, 4].map((i) =>
      limiter
        .run(() => new Promise<void>((resolve) => finish.push(resolve)), controller.signal)
        .then(
          () => settled.push(`${i} done`),
          (error: Error) => settled.push(`${i} ${error.message}`),
        ),
    );
    controller.abort(new Error("stop"));
    await tick();
    expect(settled).toEqual(["2 stop", "3 stop", "4 stop"]);
    finish.forEach((done) => done());
    await Promise.all(runs);
    expect(settled.slice(3)).toEqual(["0 done", "1 done"]);
    expect(finish).toHaveLength(2);
    expect(await limiter.run(async () => "ok")).toBe("ok");
  });

  it("does not start a task whose signal aborts just after it got its slot", async () => {
    const limiter = new Limiter(1);
    const controller = new AbortController();
    let release!: () => void;
    const first = limiter.run(() => new Promise<void>((resolve) => (release = resolve)));
    const task = vi.fn(async () => undefined);
    const second = limiter.run(task, controller.signal);
    release();
    // Runs between the grant (no longer listening) and the start of the task.
    let listening: number | undefined;
    queueMicrotask(() => {
      listening = getEventListeners(controller.signal, "abort").length;
      controller.abort(new Error("stop"));
    });
    await first;
    await expect(second).rejects.toThrow("stop");
    expect(listening).toBe(0);
    expect(task).not.toHaveBeenCalled();
    expect(await limiter.run(async () => "ok")).toBe("ok");
  });

  it("rejects an invalid limit", () => {
    expect(() => new Limiter(0)).toThrow(RangeError);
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

describe("waiting on one signal", () => {
  it("adds one listener however many wait, and removes it with the last of them", async () => {
    const { signal } = new AbortController();
    const add = vi.spyOn(signal, "addEventListener");
    const limiter = new Limiter(2);
    const finish: Array<() => void> = [];
    const started: number[] = [];
    const runs = Array.from({ length: 1000 }, (_, i) =>
      abortable(
        limiter.run(async () => {
          started.push(i);
          if (i < 2) await new Promise<void>((resolve) => finish.push(resolve));
        }, signal),
        signal,
      ),
    );
    await tick();
    expect(add).toHaveBeenCalledTimes(1);
    expect(getEventListeners(signal, "abort")).toHaveLength(1);

    finish.forEach((done) => done());
    await Promise.all(runs);
    expect(started).toEqual(Array.from({ length: 1000 }, (_, i) => i));
    expect(getEventListeners(signal, "abort")).toHaveLength(0);

    // The signal can be waited on again, also after a rejection.
    const failed = abortable(Promise.reject(new Error("no")), signal);
    expect(getEventListeners(signal, "abort")).toHaveLength(1);
    await expect(failed).rejects.toThrow("no");
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("rejects in the order the waits began, with nothing left behind", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const order: string[] = [];
    const watch = (name: string, promise: Promise<unknown>) =>
      promise.catch((error: Error) => order.push(`${name} ${error.message}`));
    const limiter = new Limiter(1);
    void limiter.run(() => new Promise(() => undefined));
    let fail!: (error: Error) => void;
    const waits = [
      watch("first", abortable(new Promise((_, reject) => (fail = reject)), signal)),
      watch("second", abortable(new Promise(() => undefined), signal)),
      watch("third", abortable(new Promise(() => undefined), signal)),
    ];
    controller.abort(new Error("stop"));
    fail(new Error("too late"));
    // Already aborted: rejects at once, and the promise's own failure is handled.
    waits.push(watch("fourth", abortable(Promise.reject(new Error("unseen")), signal)));
    waits.push(watch("fifth", limiter.run(async () => undefined, signal)));
    await Promise.all(waits);
    await tick();
    expect(order).toEqual(["first stop", "second stop", "third stop", "fourth stop", "fifth stop"]);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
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
