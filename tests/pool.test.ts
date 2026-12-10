import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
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
