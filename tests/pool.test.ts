import { Bracket as B } from "fp-ts-bracket";
import * as A from "fp-ts/lib/Array.js";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import * as T from "fp-ts/lib/Task.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expect, test } from "vitest";
import { type Acquire, pool, withPool } from "../lib/index.js";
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
      pool({ ...resources.factory, min: 0, max: 1 }),
      B.use(useResource),
    )();

    expect(result).toStrictEqual(E.right(1));
    expect(resources.log).toStrictEqual(["create 1", "destroy 1"]);
  });

  test("combines with other brackets: two pools in one sequenceT", async () => {
    const numbers = createResources();
    const letters = createResources();

    const result = await pipe(
      B.sequenceT(
        pool({ ...numbers.factory, min: 0, max: 1 }),
        pool({
          create: () =>
            pipe(
              letters.factory.create(),
              TE.map((n) => "abc"[n - 1]),
            ),
          destroy: () => letters.factory.destroy(0),
          min: 0,
          max: 1,
        }),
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

  test("is destroyed when a sibling bracket fails to acquire", async () => {
    const leaked: { acquire?: Acquire<Error, number> } = {};

    const result = await pipe(
      B.sequenceTSeq(
        pipe(
          pool({
            create: () => TE.right(1),
            destroy: () => TE.right(undefined),
            min: 0,
            max: 1,
          }),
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
    expect(after).toStrictEqual(
      E.left(new Error("fp-ts-pool: acquire after the pool closed")),
    );
  });

  test("each run is a new pool", async () => {
    const resources = createResources();
    const database = pool({ ...resources.factory, min: 0, max: 1 });
    const run = pipe(database, B.use(useResource));

    expect(await run()).toStrictEqual(E.right(1));
    expect(await run()).toStrictEqual(E.right(2));
    expect(resources.log).toStrictEqual([
      "create 1",
      "destroy 1",
      "create 2",
      "destroy 2",
    ]);
  });

  test("concurrent runs are separate pools, each with its own max", async () => {
    const resources = createResources();
    const database = pool({ ...resources.factory, min: 0, max: 1 });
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
    "with max %i, never more than max resources are created or in use",
    async (max) => {
      const resources = createResources();
      let inUse = 0;
      let peak = 0;

      const result = await withPool({ ...resources.factory, min: 0, max })(
        (acquire) =>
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
});

describe("error types", () => {
  test("a create Left of any type is the acquire's Left, unchanged", async () => {
    const values: Array<unknown> = [
      "down",
      undefined,
      null,
      0,
      { code: 503 },
      Object.create(null),
    ];

    for (const value of values) {
      const result = await withPool({
        create: () => TE.left(value),
        destroy: () => TE.right(undefined),
        min: 0,
        max: 1,
      })(useResource)();

      expect(result).toStrictEqual(E.left(value));
    }
  });

  test("a destroy Left of any type fails the pool's release, unchanged", async () => {
    for (const value of ["cannot close", undefined, Object.create(null)]) {
      const result = await withPool({
        create: () => TE.right(1),
        destroy: () => TE.left(value),
        min: 0,
        max: 1,
      })(useResource)();

      expect(result).toStrictEqual(E.left(value));
    }
  });

  test("fn may fail with its own error type", async () => {
    const result = await withPool({
      create: () => TE.right(1),
      destroy: () => TE.right(undefined),
      min: 0,
      max: 1,
    })((acquire) =>
      pipe(
        acquire(),
        B.use(() => TE.left({ _tag: "NotFound" as const })),
      ),
    )();

    expect(result).toStrictEqual(E.left({ _tag: "NotFound" }));
  });
});
