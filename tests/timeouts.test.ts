import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type Acquire,
  type PoolError,
  type PoolOptions,
  withPool,
} from "../lib/index.js";
import {
  controlledResources,
  createResources,
  deferred,
  holding,
  job,
} from "./fixtures.js";

// setImmediate stays real, so flush can let promises settle without moving
// the clock
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.useRealTimers();
});

/** A run of a pool whose fn is `body`, which resolves with what fn returns. */
const program = <E, R, A>(
  resource: B.Bracket<E, R>,
  options: PoolOptions,
  body: (acquire: Acquire<E | PoolError, R>) => Promise<A>,
) =>
  withPool(
    resource,
    options,
  )((acquire) => () => body(acquire).then((a) => E.right(a)))();

describe("timeout.acquire", () => {
  test("an acquire that waits past it fails with AcquireTimeout, saying how full the pool was", async () => {
    const first = holding("first");

    const run = program(B.of(1), { max: 1, timeout: { acquire: 1000 } }, (a) =>
      Promise.all([job(a, first.use), job(a, () => TE.right("second"))]),
    );
    await vi.advanceTimersByTimeAsync(1000);
    first.end();

    expect(await run).toStrictEqual(
      E.right([
        E.right("first"),
        E.left({ _tag: "AcquireTimeout", timeout: 1000, inUse: 1, max: 1 }),
      ]),
    );
  });

  test("is 30 s by default", async () => {
    const first = holding("first");

    const run = program(B.of(1), { max: 1 }, (a) =>
      Promise.all([job(a, first.use), job(a, () => TE.right("second"))]),
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    first.end();

    expect(await run).toStrictEqual(
      E.right([
        E.right("first"),
        E.left({ _tag: "AcquireTimeout", timeout: 30_000, inUse: 1, max: 1 }),
      ]),
    );
  });

  test("an acquire that timed out leaves the line, and the next one gets the resource", async () => {
    const first = holding("first");

    const run = program(
      B.of(1),
      { max: 1, timeout: { acquire: 1000 } },
      (a) => {
        const jobs = [job(a, first.use), job(a, () => TE.right("second"))];
        return vi
          .advanceTimersByTimeAsync(500)
          .then(() => {
            jobs.push(job(a, () => TE.right("third")));
            return vi.advanceTimersByTimeAsync(700);
          })
          .then(() => {
            first.end();
            return Promise.all(jobs);
          });
      },
    );

    expect(await run).toStrictEqual(
      E.right([
        E.right("first"),
        E.left({ _tag: "AcquireTimeout", timeout: 1000, inUse: 1, max: 1 }),
        E.right("third"),
      ]),
    );
  });

  test("a resource's acquire that outlives it is abandoned, and released as soon as it arrives", async () => {
    const resources = controlledResources({ autoRelease: true });
    const jobs: Array<Promise<unknown>> = [];
    const halfway = deferred<undefined>();

    const run = program(
      resources.resource,
      { max: 1, timeout: { acquire: 1000 } },
      (a) => {
        jobs.push(job(a, (n) => TE.right(n)));
        return halfway.promise.then(() => {
          // asked while acquire 0 runs, so it waits for it
          jobs.push(job(a, (n) => TE.right(n)));
          return Promise.all(jobs);
        });
      },
    );
    await vi.advanceTimersByTimeAsync(500);
    halfway.resolve(undefined);
    await flush();
    await vi.advanceTimersByTimeAsync(500);

    // acquire 0 is abandoned, which frees its place for acquire 1
    expect(resources.acquires).toHaveLength(2);
    resources.give(0, 100);
    await flush();
    expect(resources.released).toStrictEqual([100]);
    resources.give(1, 1);

    expect(await run).toStrictEqual(
      E.right([
        E.left({ _tag: "AcquireTimeout", timeout: 1000, inUse: 0, max: 1 }),
        E.right(1),
      ]),
    );
    expect(resources.released).toStrictEqual([100, 1]);
  });

  test("a resource's acquire that fails after it was abandoned is ignored", async () => {
    const resources = controlledResources<string>();

    const run = program(
      resources.resource,
      { max: 1, timeout: { acquire: 1000 } },
      async (a) => {
        const first = job(a, (n) => TE.right(n));
        await vi.advanceTimersByTimeAsync(1000);
        resources.acquires[0]?.resolve(E.left("too late"));
        return first;
      },
    );

    expect(await run).toStrictEqual(
      E.right(
        E.left({ _tag: "AcquireTimeout", timeout: 1000, inUse: 0, max: 1 }),
      ),
    );
  });
  test("a resource's acquire abandoned as acquires time out starts another for those still waiting, under the one timer", async () => {
    const resources = controlledResources({ autoRelease: true });
    const timedOut = E.left({
      _tag: "AcquireTimeout",
      timeout: 1000,
      inUse: 0,
      max: 1,
    });

    const run = program(
      resources.resource,
      { max: 1, timeout: { acquire: 1000 } },
      (a) =>
        Promise.all([job(a, (n) => TE.right(n)), job(a, (n) => TE.right(n))]),
    );

    // at 1000 ms, the first acquire times out, its resource's acquire is
    // abandoned and another starts for the second, which then times out
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(resources.acquires).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);

    // closing waits for the second resource's acquire until it's abandoned
    await vi.advanceTimersByTimeAsync(1000);
    expect(await run).toStrictEqual(E.right([timedOut, timedOut]));
    expect(vi.getTimerCount()).toBe(0);
  });

  test("an acquire times out its whole timeout after it asked, though the pool's timer was set for an older one", async () => {
    const resources = createResources();
    const first = holding("first");
    const started = Date.now();
    const when = <A>(task: Promise<A>) =>
      task.then((result) => [result, Date.now() - started] as const);

    const run = program(
      resources.resource,
      { max: 1, timeout: { acquire: 1000 } },
      (a) =>
        Promise.all([
          when(job(a, first.use)),
          when(
            new Promise((resolve) => setTimeout(resolve, 600)).then(() =>
              job(a, (n) => TE.right(n)),
            ),
          ),
        ]),
    );

    // the first acquire waits for the resource's acquire, and the pool sets
    // its timer, due at 1000 ms; the second asks at 600 ms, due at 1600 ms
    await vi.advanceTimersByTimeAsync(600);
    await flush();
    await vi.advanceTimersByTimeAsync(999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    first.end();

    expect(await run).toStrictEqual(
      E.right([
        [E.right("first"), 1600],
        [
          E.left({ _tag: "AcquireTimeout", timeout: 1000, inUse: 1, max: 1 }),
          1600,
        ],
      ]),
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("timeout.use", () => {
  test("a use past it fails with UseTimeout at once; its resource is released once the use ends, never reused", async () => {
    const resources = createResources();
    const slow = holding("slow");

    const run = program(
      resources.resource,
      { max: 1, timeout: { use: 1000 } },
      async (a) => {
        const first = job(a, slow.use);
        const second = job(a, (n) => TE.right(n));
        await vi.advanceTimersByTimeAsync(1000);
        const results = await Promise.all([first, second]);

        // the first resource is still in use, and the pool doesn't wait
        expect(resources.log).toStrictEqual(["acquire 1", "acquire 2"]);
        slow.end();
        await vi.advanceTimersByTimeAsync(0);
        expect(resources.log).toStrictEqual([
          "acquire 1",
          "acquire 2",
          "release 1",
        ]);
        return results;
      },
    );

    expect(await run).toStrictEqual(
      E.right([E.left({ _tag: "UseTimeout", timeout: 1000 }), E.right(2)]),
    );
    expect(resources.log).toStrictEqual([
      "acquire 1",
      "acquire 2",
      "release 1",
      "release 2",
    ]);
  });

  test("uses that end out of order each give their resource back", async () => {
    const resources = createResources();
    const first = holding("first");
    const second = holding("second");
    const third = holding("third");

    const run = program(
      resources.resource,
      { max: 3, timeout: { use: 1000 } },
      async (a) => {
        const jobs = Promise.all([
          job(a, first.use),
          job(a, second.use),
          job(a, third.use),
        ]);
        await flush();
        second.end();
        await flush();
        third.end();
        await flush();
        first.end();
        const results = await jobs;
        return [results, await job(a, (n) => TE.right(n))];
      },
    );

    expect(await run).toStrictEqual(
      E.right([
        [E.right("first"), E.right("second"), E.right("third")],
        E.right(1),
      ]),
    );
    expect(resources.log).toHaveLength(6);
  });

  test("a use that rejects after it timed out has its resource released, and the rejection goes nowhere", async () => {
    const resources = createResources();
    const late = deferred<E.Either<never, string>>();

    const run = program(
      resources.resource,
      { max: 1, timeout: { use: 1000 } },
      (a) => job(a, () => () => late.promise),
    );
    await vi.advanceTimersByTimeAsync(1000);
    late.reject(new Error("too late"));

    expect(await run).toStrictEqual(
      E.right(E.left({ _tag: "UseTimeout", timeout: 1000 })),
    );
    await flush();
    expect(resources.log).toStrictEqual(["acquire 1", "release 1"]);
  });

  test("a use that ended in time doesn't time out later: its resource still counts towards max", async () => {
    const resources = createResources();
    const second = holding("second");

    const run = program(
      resources.resource,
      { max: 1, timeout: { use: 1000 } },
      async (a) => {
        await job(a, (n) => TE.right(n));
        // past the first use's deadline
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return Promise.all([job(a, second.use), job(a, (n) => TE.right(n))]);
      },
    );
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    second.end();

    expect(await run).toStrictEqual(E.right([E.right("second"), E.right(1)]));
    expect(resources.log).toStrictEqual(["acquire 1", "release 1"]);
  });

  test("closing doesn't wait for an abandoned use", async () => {
    const resources = createResources();
    const slow = holding("slow");

    const run = program(
      resources.resource,
      { max: 1, timeout: { use: 1000 } },
      async (a) => {
        void job(a, slow.use);
        // the job has its resource, so the pool waits for it
        await flush();
        return "done";
      },
    );
    await flush();
    await vi.advanceTimersByTimeAsync(1000);

    expect(await run).toStrictEqual(E.right("done"));
    expect(resources.live).toBe(1);
    slow.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(resources.live).toBe(0);
  });

  test("a use that ends in time gives its resource back; one timer serves every use, and none outlives the pool", async () => {
    const resources = createResources();

    const run = program(
      resources.resource,
      { max: 1, timeout: { use: 1000, acquire: Infinity } },
      async (a) => {
        const first = await job(a, (n) => TE.right(n));
        const second = await job(a, (n) => TE.right(n));
        const third = await Promise.all([
          job(a, (n) => TE.right(n)),
          job(a, (n) => TE.right(n)),
        ]);
        return [first, second, third, vi.getTimerCount()];
      },
    );

    expect(await run).toStrictEqual(
      E.right([E.right(1), E.right(1), [E.right(1), E.right(1)], 1]),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a use times out its whole timeout after it started, though the pool's timer was set for an older use", async () => {
    const resources = createResources();
    const first = holding("first");
    const second = holding("second");
    const started = Date.now();
    const when = <A>(task: Promise<A>) =>
      task.then((result) => [result, Date.now() - started] as const);

    const run = program(
      resources.resource,
      { max: 2, timeout: { use: 1000 } },
      (a) =>
        Promise.all([
          when(job(a, first.use)),
          when(
            new Promise((resolve) => setTimeout(resolve, 600)).then(() =>
              job(a, second.use),
            ),
          ),
        ]),
    );

    // the pool sets its timer for the first use, due at 1000 ms; the second
    // starts at 600 ms, and is due at 1600 ms
    await vi.advanceTimersByTimeAsync(600);
    await flush();
    first.end();
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    second.end();

    expect(await run).toStrictEqual(
      E.right([
        [E.right("first"), 600],
        [E.left({ _tag: "UseTimeout", timeout: 1000 }), 1600],
      ]),
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("timeout.release", () => {
  test("a release past it fails the run with ReleaseTimeout; the pool stops waiting", async () => {
    const resources = controlledResources();

    const run = program(
      resources.resource,
      { max: 1, timeout: { release: 1000 } },
      async (a) => {
        const used = job(a, (n) => TE.right(n));
        resources.give(0, 1);
        return used;
      },
    );
    await vi.advanceTimersByTimeAsync(1000);

    expect(await run).toStrictEqual(
      E.left({ _tag: "ReleaseTimeout", timeout: 1000 }),
    );
    // a release that ends later changes nothing
    resources.done(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(resources.released).toStrictEqual([1]);
  });

  test("is 5 s by default", async () => {
    const resources = controlledResources();

    const run = program(resources.resource, { max: 1 }, async (a) => {
      const used = job(a, (n) => TE.right(n));
      resources.give(0, 1);
      return used;
    });
    await vi.advanceTimersByTimeAsync(5000);

    expect(await run).toStrictEqual(
      E.left({ _tag: "ReleaseTimeout", timeout: 5000 }),
    );
  });
});

describe("Infinity", () => {
  test("sets no timers", async () => {
    const resources = controlledResources();
    const slow = holding("slow");
    const counts: Array<number> = [];

    const run = program(
      resources.resource,
      {
        max: 1,
        timeout: { acquire: Infinity, use: Infinity, release: Infinity },
      },
      async (a) => {
        const first = job(a, slow.use);
        const second = job(a, (n) => TE.right(n));
        await flush();
        counts.push(vi.getTimerCount());
        resources.give(0, 1);
        await flush();
        counts.push(vi.getTimerCount());
        slow.end();
        return [await first, await second];
      },
    );
    await flush();
    await flush();
    await flush();
    counts.push(vi.getTimerCount());
    resources.done(0);

    expect(await run).toStrictEqual(E.right([E.right("slow"), E.right(1)]));
    expect(counts).toStrictEqual([0, 0, 0]);
  });
});
