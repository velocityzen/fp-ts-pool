import { Bracket as B } from "fp-ts-bracket";
import * as A from "fp-ts/lib/Array.js";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import * as T from "fp-ts/lib/Task.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expect, test } from "vitest";
import { type Acquire, pool, type PoolError, withPool } from "../lib/index.js";
import { createResources } from "./fixtures.js";

const useResource = <E, R>(acquire: Acquire<E, R>) =>
  pipe(
    acquire(),
    B.use((resource) => TE.right(resource)),
  );

// withPool only took a callback, so two pools meant nested callbacks
// (MM-1208)
describe("pool", () => {
  test("is a Bracket whose resource acquires from the pool", async () => {
    const resources = createResources();

    const result = await pipe(
      pool(resources.resource, { max: 1 }),
      B.use(useResource),
    )();

    expect(result).toStrictEqual(E.right(1));
    expect(resources.log).toStrictEqual(["acquire 1", "release 1"]);
  });

  test("lends a free resource again rather than acquiring another", async () => {
    const resources = createResources();

    const result = await pipe(
      pool(resources.resource, { max: 3 }),
      B.use((acquire) =>
        pipe(
          useResource(acquire),
          TE.flatMap(() => useResource(acquire)),
          TE.flatMap(() => useResource(acquire)),
        ),
      ),
    )();

    expect(result).toStrictEqual(E.right(1));
    expect(resources.log).toStrictEqual(["acquire 1", "release 1"]);
  });

  test("lends the resource that came back last first", async () => {
    const resources = createResources();

    const result = await pipe(
      pool(resources.resource, { max: 2 }),
      B.use((acquire) =>
        pipe(
          acquire(),
          B.use((first) =>
            pipe(
              acquire(),
              B.use((second) => TE.right([first, second])),
            ),
          ),
          TE.flatMap(() => useResource(acquire)),
        ),
      ),
    )();

    // 1 came back after 2
    expect(result).toStrictEqual(E.right(1));
  });

  test("combines with other brackets: two pools in one sequenceT", async () => {
    const numbers = createResources();
    const letters = createResources();

    const result = await pipe(
      B.sequenceT(
        pool(numbers.resource, { max: 1 }),
        pool(
          pipe(
            letters.resource,
            B.map((n) => "abc"[n - 1]),
          ),
          { max: 1 },
        ),
      ),
      B.use(([acquireNumber, acquireLetter]) =>
        pipe(
          B.sequenceT(acquireNumber(), acquireLetter()),
          B.use(([n, letter]) => TE.right(`${letter}${String(n)}`)),
        ),
      ),
    )();

    expect(result).toStrictEqual(E.right("a1"));
    expect(numbers.live).toBe(0);
    expect(letters.live).toBe(0);
  });

  test("takes a resource made of other brackets, and releases them all", async () => {
    const connections = createResources();
    const sessions = createResources();

    const result = await withPool(
      B.sequenceTSeq(connections.resource, sessions.resource),
      { max: 1 },
    )((acquire) =>
      pipe(
        acquire(),
        B.use(([c, s]) => TE.right(c + s)),
      ),
    )();

    expect(result).toStrictEqual(E.right(2));
    expect(connections.log).toStrictEqual(["acquire 1", "release 1"]);
    expect(sessions.log).toStrictEqual(["acquire 1", "release 1"]);
  });

  test("is closed when a sibling bracket fails to acquire", async () => {
    const leaked: { acquire?: Acquire<PoolError, number> } = {};

    const result = await pipe(
      B.sequenceTSeq(
        pipe(
          pool(B.of(1), { max: 1 }),
          B.map((acquire) => {
            leaked.acquire = acquire;
            return acquire;
          }),
        ),
        B.Bracket(TE.left(new Error("no cache")), () => TE.right(undefined)),
      ),
      B.use(() => TE.right("unreachable")),
    )();

    expect(result).toStrictEqual(E.left(new Error("no cache")));
    if (leaked.acquire === undefined) {
      throw new Error("the pool never ran");
    }
    const after = await useResource(leaked.acquire)();
    expect(after).toStrictEqual(E.left({ _tag: "PoolClosed" }));
  });

  test("each run is a new pool", async () => {
    const resources = createResources();
    const database = pool(resources.resource, { max: 1 });
    const run = pipe(database, B.use(useResource));

    expect(await run()).toStrictEqual(E.right(1));
    expect(await run()).toStrictEqual(E.right(2));
    expect(resources.log).toStrictEqual([
      "acquire 1",
      "release 1",
      "acquire 2",
      "release 2",
    ]);
  });

  test("concurrent runs are separate pools, each with its own max", async () => {
    const resources = createResources();
    const database = pool(resources.resource, { max: 1 });
    // each run holds its one resource until both runs have one
    const held = Promise.withResolvers<undefined>();
    let holding = 0;
    const run = pipe(
      database,
      B.use((acquire) =>
        pipe(
          acquire(),
          B.use((resource) => async () => {
            holding += 1;
            if (holding === 2) {
              held.resolve(undefined);
            }
            await held.promise;
            return E.right(resource);
          }),
        ),
      ),
    );

    const results = await Promise.all([run(), run()]);

    expect(results).toStrictEqual([E.right(1), E.right(2)]);
    expect(resources.created).toBe(2);
    expect(resources.live).toBe(0);
  });
});

describe("contention", () => {
  test.each([1, 3, 8])(
    "with max %i, never more than max resources are acquired or in use",
    async (max) => {
      const resources = createResources();
      let inUse = 0;
      let peak = 0;

      const result = await withPool(resources.resource, { max })((acquire) =>
        pipe(
          Array.from({ length: 40 }, (_, job) => job),
          A.traverse(TE.ApplicativePar)((job) =>
            pipe(
              acquire(),
              B.use(() =>
                pipe(
                  TE.fromIO(() => {
                    inUse += 1;
                    peak = Math.max(peak, inUse);
                  }),
                  TE.chainFirst(() =>
                    TE.fromTask(T.delay(job % 3)(T.of(undefined))),
                  ),
                  TE.map(() => {
                    inUse -= 1;
                    return job;
                  }),
                ),
              ),
            ),
          ),
        ),
      )();

      expect(result).toStrictEqual(
        E.right(Array.from({ length: 40 }, (_, job) => job)),
      );
      expect(peak).toBe(max);
      expect(resources.created).toBe(max);
      expect(resources.live).toBe(0);
    },
  );

  test("waiting acquires get resources in the order they asked", async () => {
    const order: Array<number> = [];

    // traverseArray starts the jobs in order; A.traverse with
    // ApplicativePar starts the last one first
    const result = await withPool(B.of("r"), { max: 1 })((acquire) =>
      pipe(
        [1, 2, 3, 4, 5],
        TE.traverseArray((job) =>
          pipe(
            acquire(),
            B.use(() =>
              TE.fromIO(() => {
                order.push(job);
              }),
            ),
          ),
        ),
      ),
    )();

    expect(E.isRight(result)).toBe(true);
    expect(order).toStrictEqual([1, 2, 3, 4, 5]);
  });

  test(
    "waiting acquires don't slow each other down: a job takes about as long with 50,000 waiting as with 2,500",
    // a timing, so a busy machine gets another go
    { retry: 2 },
    async () => {
      // tarn took them off an array with shift, which slows down past about
      // 16,000 (MM-1277): 1.0.0's jobs took 11 to 28 times as long with
      // 50,000 waiting as with 2,500, and this pool's 2 to 4 times
      const perJob = async (jobs: number) => {
        const started = performance.now();
        const result = await withPool(B.of(0), { max: 1 })((acquire) =>
          pipe(
            Array.from({ length: jobs }, (_, job) => job),
            TE.traverseArray((job) =>
              pipe(
                acquire(),
                B.use((n) => TE.right(n + job)),
              ),
            ),
            TE.map((all) => all.length),
          ),
        )();
        expect(result).toStrictEqual(E.right(jobs));
        return (performance.now() - started) / jobs;
      };

      // the fastest of a few, after a warm-up, is the least noisy
      await perJob(2_500);
      let few = Infinity;
      let many = Infinity;
      for (let round = 0; round < 3; round += 1) {
        few = Math.min(few, await perJob(2_500));
        many = Math.min(many, await perJob(50_000));
      }

      expect(many / few).toBeLessThan(6);
    },
  );
});

describe("error types", () => {
  test("a Left of any type from the resource's acquire is the acquire's Left, unchanged", async () => {
    const values: Array<unknown> = [
      "down",
      undefined,
      null,
      0,
      { code: 503 },
      Object.create(null),
    ];

    for (const value of values) {
      const result = await withPool(
        B.Bracket(TE.left(value), () => TE.right(undefined)),
        { max: 1 },
      )(useResource)();

      expect(result).toStrictEqual(E.left(value));
    }
  });

  test("a Left of any type from the resource's release fails the pool's release, unchanged", async () => {
    for (const value of ["cannot close", undefined, Object.create(null)]) {
      const result = await withPool(
        B.Bracket(TE.right(1), () => TE.left(value)),
        { max: 1 },
      )(useResource)();

      expect(result).toStrictEqual(E.left(value));
    }
  });

  test("fn may fail with its own error type", async () => {
    const result = await withPool(B.of(1), { max: 1 })((acquire) =>
      pipe(
        acquire(),
        B.use(() => TE.left({ _tag: "NotFound" as const })),
      ),
    )();

    expect(result).toStrictEqual(E.left({ _tag: "NotFound" }));
  });
});
