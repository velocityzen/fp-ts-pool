import { createRequire } from "node:module";
import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import * as T from "fp-ts/lib/Task.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { Pool, TimeoutError } from "tarn";
import { describe, expect, test, vi } from "vitest";
import { withPool } from "../lib/index.js";
import { createResources, sleep } from "./fixtures.js";

// tarn clears its intervals with require("timers").clearInterval, which
// Vitest doesn't fake; an ES namespace can't be reassigned, so take the module
const timers = createRequire(import.meta.url)("timers") as {
  clearInterval: typeof clearInterval;
};

/** Runs `f` on fake timers, intervals included, and back on real ones. */
async function onFakeTimers(f: () => Promise<void>): Promise<void> {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
  const realClearInterval = timers.clearInterval;
  timers.clearInterval = globalThis.clearInterval;

  try {
    await f();
  } finally {
    timers.clearInterval = realClearInterval;
    vi.useRealTimers();
  }
}

const useResource = <R>(acquire: () => B.Bracket<Error, R>) =>
  pipe(
    acquire(),
    B.use((resource) => TE.right(resource)),
  );

const leftOf = async <A>(run: TE.TaskEither<Error, A>): Promise<Error> => {
  const result = await run();
  if (E.isRight(result)) {
    throw new Error(`expected a Left, got Right(${String(result.right)})`);
  }
  return result.left;
};

// a failing create was retried every 200 ms until the acquire timed out,
// 30 s by default, and timeouts said "operation timed out for an unknown
// reason" (MM-1202)
describe("create", () => {
  test("a Left is the acquire's Left at once", async () => {
    const down = new Error("cannot connect");
    let creates = 0;

    const started = Date.now();
    const error = await leftOf(
      withPool({
        create: () => {
          creates += 1;
          return TE.left(down);
        },
        destroy: () => TE.right(undefined),
        min: 0,
        max: 1,
      })(useResource),
    );

    expect(error).toBe(down);
    expect(creates).toBe(1);
    expect(Date.now() - started).toBeLessThan(150);
  });

  test("with propagateCreateError: false, it retries until the acquire times out, and the timeout carries the last error", async () => {
    const down = new Error("cannot connect");
    let creates = 0;

    const error = await leftOf(
      withPool({
        create: () => {
          creates += 1;
          return TE.left(down);
        },
        destroy: () => TE.right(undefined),
        min: 0,
        max: 1,
        propagateCreateError: false,
        createRetryIntervalMillis: 10,
        acquireTimeoutMillis: 100,
      })(useResource),
    );

    expect(error.message).toMatch(
      /^fp-ts-pool: no resource after \d+ ms, with 0 of 1 in use$/,
    );
    expect(error.cause).toBe(down);
    expect(creates).toBeGreaterThan(1);
  });

  test("with propagateCreateError: false, a create that recovers hands out its resource", async () => {
    let creates = 0;

    const result = await withPool({
      create: () => {
        creates += 1;
        return creates < 3 ? TE.left(new Error("not yet")) : TE.right(creates);
      },
      destroy: () => TE.right(undefined),
      min: 0,
      max: 1,
      propagateCreateError: false,
      createRetryIntervalMillis: 5,
    })(useResource)();

    expect(result).toStrictEqual(E.right(3));
  });

  test("a create that outlives createTimeoutMillis fails the acquire, and its resource is destroyed when it arrives", async () => {
    let destroyed = 0;

    const error = await leftOf(
      withPool({
        create: () => pipe(T.delay(60)(T.of(1)), TE.fromTask),
        destroy: () =>
          TE.fromIO(() => {
            destroyed += 1;
          }),
        min: 0,
        max: 1,
        createTimeoutMillis: 10,
      })(useResource),
    );

    expect(error.message).toMatch(/^fp-ts-pool: no resource after \d+ ms/);
    expect(error.cause).toBeInstanceOf(TimeoutError);
    await sleep(100);
    expect(destroyed).toBe(1);
  });
});

describe("timeouts", () => {
  test("an acquire that waits past acquireTimeoutMillis says how full the pool was", async () => {
    const resources = createResources();

    // max 1, so the inner acquire waits for the resource the outer one holds
    const error = await leftOf(
      withPool({
        ...resources.factory,
        min: 0,
        max: 1,
        acquireTimeoutMillis: 50,
      })((acquire) =>
        pipe(
          acquire(),
          B.use(() => useResource(acquire)),
        ),
      ),
    );

    expect(error.message).toMatch(
      /^fp-ts-pool: no resource after \d+ ms, with 1 of 1 in use$/,
    );
    expect(error.cause).toBeInstanceOf(TimeoutError);
    expect(resources.log).toStrictEqual(["create 1", "destroy 1"]);
  });

  test("one parallel group can't acquire more than max resources", async () => {
    const resources = createResources();

    const error = await leftOf(
      withPool({
        ...resources.factory,
        min: 0,
        max: 2,
        acquireTimeoutMillis: 50,
      })((acquire) =>
        pipe(
          B.sequenceT(acquire(), acquire(), acquire()),
          B.use(() => TE.right(undefined)),
        ),
      ),
    );

    expect(error.message).toMatch(/with 2 of 2 in use$/);
    expect(resources.created).toBe(2);
    expect(resources.live).toBe(0);
  });
});

// tarn caught destroy's failures and only passed them to log, so a run whose
// destroy failed returned Right (MM-1201)
describe("destroy", () => {
  test("a Left fails the run once every resource is destroyed", async () => {
    const resources = createResources();
    const failed = new Error("cannot close 1");

    const result = await withPool({
      create: resources.factory.create,
      destroy: (resource) =>
        resource === 1
          ? pipe(
              resources.factory.destroy(resource),
              TE.flatMap(() => TE.left(failed)),
            )
          : resources.factory.destroy(resource),
      min: 0,
      max: 2,
    })((acquire) =>
      pipe(
        B.sequenceT(acquire(), acquire()),
        B.use(() => TE.right("done")),
      ),
    )();

    expect(result).toStrictEqual(E.left(failed));
    expect(resources.live).toBe(0);
  });

  test.each([
    [
      "throws",
      () => {
        throw new Error("boom");
      },
    ],
    ["rejects", () => () => Promise.reject(new Error("boom"))],
  ])(
    "one that %s makes the run reject once every resource is destroyed",
    async (_, failing) => {
      const resources = createResources();

      const run = withPool({
        create: resources.factory.create,
        destroy: (resource) =>
          resource === 1
            ? pipe(
                resources.factory.destroy(resource),
                TE.flatMap(failing as () => TE.TaskEither<Error, void>),
              )
            : resources.factory.destroy(resource),
        min: 0,
        max: 2,
      })((acquire) =>
        pipe(
          B.sequenceT(acquire(), acquire()),
          B.use(() => TE.right("done")),
        ),
      );

      await expect(run()).rejects.toThrow("boom");
      expect(resources.live).toBe(0);
    },
  );

  test("a failure while the pool runs is reported when it closes", async () => {
    const resources = createResources();
    const failed = new Error("cannot close 1");

    // validate rejects resource 1, so tarn destroys it during the run
    const result = await withPool({
      create: resources.factory.create,
      destroy: (resource) =>
        pipe(
          resources.factory.destroy(resource),
          TE.flatMap(() =>
            resource === 1 ? TE.left(failed) : TE.right(undefined),
          ),
        ),
      validate: (resource) => TE.right(resource !== 1),
      min: 0,
      max: 1,
    })(useResource)();

    expect(result).toStrictEqual(E.left(failed));
    expect(resources.log).toStrictEqual([
      "create 1",
      "destroy 1",
      "create 2",
      "destroy 2",
    ]);
  });

  test("a failure while reaping idle resources is reported when the pool closes", async () => {
    const failed = new Error("cannot close");

    const result = await withPool({
      create: () => TE.right(1),
      destroy: () => TE.left(failed),
      min: 0,
      max: 1,
      idleTimeoutMillis: 10,
      reapIntervalMillis: 10,
    })((acquire) =>
      pipe(
        useResource(acquire),
        // the resource is free now; let the reaper destroy it
        TE.tapTask(() => T.delay(60)(T.of(undefined))),
      ),
    )();

    expect(result).toStrictEqual(E.left(failed));
  });

  test("the first failure wins", async () => {
    let failures = 0;

    const result = await withPool({
      create: () => TE.right(1),
      destroy: () => TE.left(new Error(`failure ${String((failures += 1))}`)),
      validate: () => TE.right(false),
      min: 0,
      max: 1,
      acquireTimeoutMillis: 30,
    })(useResource)();

    expect(result).toStrictEqual(E.left(new Error("failure 1")));
    expect(failures).toBeGreaterThan(1);
  });

  test("one that outlives destroyTimeoutMillis fails the run", async () => {
    const result = await withPool({
      create: () => TE.right(1),
      destroy: () => pipe(T.delay(100)(T.of(undefined)), TE.fromTask),
      min: 0,
      max: 1,
      destroyTimeoutMillis: 10,
    })(useResource)();

    expect(result).toStrictEqual(
      E.left(new Error("fp-ts-pool: destroy timed out")),
    );
    expect(E.isLeft(result) && result.left.cause).toBeInstanceOf(TimeoutError);
  });

  // tarn destroys the resource of a create that outlived createTimeoutMillis
  // when it arrives, and its destroy() didn't wait for that, so the run
  // settled first and the failure was lost (MM-1270)
  const late = (destroy: TE.TaskEither<Error, void>) =>
    withPool({
      create: () => pipe(T.delay(20)(T.of(1)), TE.fromTask),
      destroy: () => destroy,
      min: 0,
      max: 1,
      createTimeoutMillis: 10,
      destroyTimeoutMillis: 50,
    })((acquire) =>
      pipe(
        // fails at 10 ms, when the create times out
        useResource(acquire),
        TE.orElse(() => TE.right(0)),
        // the resource arrives at 20 ms, while fn still runs, and tarn
        // starts destroying it
        TE.tapTask(() => T.delay(15)(T.of(undefined))),
      ),
    );

  test("the pool waits for the destroy of a resource whose create timed out, and reports its failure", async () => {
    const failed = new Error("cannot close the late one");

    const result = await late(
      pipe(
        T.delay(30)(T.of(undefined)),
        TE.fromTask,
        TE.flatMap(() => TE.left(failed)),
      ),
    )();

    expect(result).toStrictEqual(E.left(failed));
  });

  test("the pool also waits for a resource that arrives while it waits", async () => {
    const destroyed: Array<number> = [];

    const result = await withPool({
      // both creates time out at 10 ms; their resources arrive at 20 and 40
      create: (() => {
        let n = 0;
        return () => {
          n += 1;
          return pipe(T.delay(20 * n)(T.of(n)), TE.fromTask);
        };
      })(),
      destroy: (resource) =>
        pipe(
          T.delay(30)(T.of(undefined)),
          TE.fromTask,
          TE.map(() => {
            destroyed.push(resource);
          }),
        ),
      min: 0,
      max: 2,
      createTimeoutMillis: 10,
    })((acquire) =>
      pipe(
        B.sequenceT(acquire(), acquire()),
        B.use(() => TE.right(undefined)),
        TE.orElse(() => TE.right(undefined)),
        // the pool closes at 25 ms, while resource 1 is being destroyed;
        // resource 2 arrives at 40, before that destroy ends at 50
        TE.tapTask(() => T.delay(15)(T.of(undefined))),
      ),
    )();

    expect(result).toStrictEqual(E.right(undefined));
    expect(destroyed).toStrictEqual([1, 2]);
  });

  test("the pool waits for that destroy at most destroyTimeoutMillis", async () => {
    const started = Date.now();

    const result = await late(
      pipe(T.delay(1000)(T.of(undefined)), TE.fromTask),
    )();

    expect(result).toStrictEqual(
      E.left(new Error("fp-ts-pool: destroy timed out")),
    );
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("log hears about each failure, and a log that throws changes nothing", async () => {
    const log = vi.fn((message: string) => {
      if (message.startsWith("fp-ts-pool")) {
        throw new Error("log is broken");
      }
    });

    const result = await withPool({
      create: () => TE.right(1),
      destroy: () => TE.left(new Error("cannot close")),
      log,
      min: 0,
      max: 1,
    })(useResource)();

    expect(result).toStrictEqual(E.left(new Error("cannot close")));
    expect(log).toHaveBeenCalledWith(
      "fp-ts-pool: destroy failed: cannot close",
    );
  });
});

describe("validate", () => {
  test.each([
    ["Right(false)", () => TE.right(false)],
    ["a Left", () => TE.left(new Error("invalid"))],
    [
      "a throw",
      () => {
        throw new Error("invalid");
      },
    ],
    ["a rejection", () => () => Promise.reject(new Error("invalid"))],
  ])(
    "a resource that fails with %s is destroyed and replaced",
    async (_, failing) => {
      const resources = createResources();

      const result = await withPool({
        ...resources.factory,
        validate: (resource) =>
          resource === 1
            ? (failing as () => TE.TaskEither<Error, boolean>)()
            : TE.right(true),
        min: 0,
        max: 1,
      })(useResource)();

      expect(result).toStrictEqual(E.right(2));
      expect(resources.log).toStrictEqual([
        "create 1",
        "destroy 1",
        "create 2",
        "destroy 2",
      ]);
    },
  );

  // MM-1286: tarn logs a failed validation inside a promise chain, where a
  // throw left the resource in use and the pool unable to close
  test("a log that throws on tarn's warning changes nothing", async () => {
    const resources = createResources();
    const log = vi.fn(() => {
      throw new Error("log is broken");
    });

    const result = await withPool({
      ...resources.factory,
      validate: (resource) =>
        resource === 1 ? TE.left(new Error("invalid")) : TE.right(true),
      log,
      min: 0,
      max: 1,
    })(useResource)();

    expect(result).toStrictEqual(E.right(2));
    expect(resources.log).toStrictEqual([
      "create 1",
      "destroy 1",
      "create 2",
      "destroy 2",
    ]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("Tarn: resource validator threw an exception"),
    );
  });
});

describe("the pool's lifetime", () => {
  // MM-1295: tarn restarts reaping when a validation ends while it closes,
  // and the interval destroys free resources a second time
  test("closing while a validation runs destroys each resource once", () =>
    onFakeTimers(async () => {
      const destroyed: Array<number> = [];
      const running = withPool({
        create: () => TE.right(1),
        // still running when the interval would tick
        destroy: (resource) =>
          TE.fromTask(
            T.delay(2000)(T.fromIO(() => void destroyed.push(resource))),
          ),
        validate: () => TE.fromTask(T.delay(20)(T.of(true))),
        min: 0,
        max: 1,
        idleTimeoutMillis: 1,
        reapIntervalMillis: 10,
      })((acquire) =>
        pipe(
          TE.fromIO(() => {
            // a job the program doesn't wait for, which holds its resource
            // until tarn's close has waited for the validation, then gives
            // it back to be destroyed while the interval ticks
            void pipe(
              acquire(),
              B.use(() => TE.fromTask(T.delay(130)(T.of(undefined)))),
            )();
          }),
          // the pool closes while that job's validation runs
          TE.tapTask(() => T.delay(5)(T.of(undefined))),
        ),
      )();

      await vi.advanceTimersByTimeAsync(10_000);

      expect(await running).toStrictEqual(E.right(undefined));
      expect(destroyed).toStrictEqual([1]);
    }));

  test("closing while a validation runs leaves no timer behind", () =>
    onFakeTimers(async () => {
      const running = withPool({
        create: () => TE.right(1),
        destroy: () => TE.right(undefined),
        validate: () => TE.fromTask(T.delay(20)(T.of(true))),
        min: 0,
        max: 1,
      })((acquire) =>
        pipe(
          TE.fromIO(() => {
            // a job the program doesn't wait for
            void useResource(acquire)();
          }),
          // the pool closes while that job's validation runs
          TE.tapTask(() => T.delay(5)(T.of(undefined))),
        ),
      )();

      await vi.advanceTimersByTimeAsync(200);

      expect(await running).toStrictEqual(E.right(undefined));
      expect(vi.getTimerCount()).toBe(0);
    }));

  test("an acquire after the pool closed is a Left", async () => {
    let leaked: (() => B.Bracket<Error, number>) | undefined;

    await withPool({
      create: () => TE.right(1),
      destroy: () => TE.right(undefined),
      min: 0,
      max: 1,
    })((acquire) => {
      leaked = acquire;
      return TE.right(undefined);
    })();

    expect(leaked).toBeDefined();
    const error = await leftOf(
      useResource(leaked as () => B.Bracket<Error, number>),
    );
    expect(error.message).toBe("fp-ts-pool: acquire after the pool closed");
  });

  test("an acquire still waiting when the pool closes is a Left", async () => {
    const resources = createResources();
    let waiting: Promise<E.Either<Error, number>> | undefined;

    const result = await withPool({ ...resources.factory, min: 0, max: 1 })(
      (acquire) => {
        // started and not waited for, so fn settles, and the pool closes,
        // before the resource arrives
        waiting = useResource(acquire)();
        return TE.right(undefined);
      },
    )();

    expect(result).toStrictEqual(E.right(undefined));
    const error = await leftOf(
      () => waiting as Promise<E.Either<Error, never>>,
    );
    expect(error.message).toBe(
      "fp-ts-pool: the pool closed while an acquire waited",
    );
    expect(error.cause).toStrictEqual(new Error("aborted"));
    expect(resources.log).toStrictEqual(["create 1", "destroy 1"]);
  });

  test.each([
    ["a value", "nope", new Error("nope")],
    ["an Error", new Error("nope"), new Error("nope")],
  ])(
    "an acquire tarn rejects with %s it doesn't know is a Left",
    async (_, rejection, expected) => {
      const acquire = vi
        .spyOn(Pool.prototype, "acquire")
        .mockImplementationOnce(function (this: Pool<unknown>) {
          // the once implementation is used up, so this is tarn's acquire
          const pending = this.acquire();
          // tarn types the reason as an Error, but rejects with anything a
          // create throws
          pending.reject(rejection as Error);
          return pending;
        });

      try {
        const error = await leftOf(
          withPool({
            create: () => TE.right(1),
            destroy: () => TE.right(undefined),
            min: 0,
            max: 1,
          })(useResource),
        );

        expect(error).toStrictEqual(expected);
      } finally {
        acquire.mockRestore();
      }
    },
  );

  test.each([
    ["min > max", { min: 2, max: 1 }, /opt\.max is smaller than opt\.min/],
    ["max 0", { min: 0, max: 0 }, /opt\.max must be an integer > 0/],
    [
      "an unknown option",
      { min: 0, max: 1, unknown: true },
      /unsupported option opt\.unknown/,
    ],
    // Node would run these timers after 1 ms
    [
      "an acquireTimeoutMillis of Infinity",
      { min: 0, max: 1, acquireTimeoutMillis: Number.POSITIVE_INFINITY },
      /^fp-ts-pool: acquireTimeoutMillis can be at most 2147483647 ms, the longest a timer can wait, not Infinity$/,
    ],
    [
      "a reapIntervalMillis past the longest timer",
      { min: 0, max: 1, reapIntervalMillis: 2 ** 31 },
      /^fp-ts-pool: reapIntervalMillis can be at most 2147483647 ms/,
    ],
  ])("%s is a Left when the TaskEither runs", async (_, options, message) => {
    const run = withPool({
      create: () => TE.right(1),
      destroy: () => TE.right(undefined),
      ...options,
    })(useResource);

    expect((await leftOf(run)).message).toMatch(message);
  });
});
