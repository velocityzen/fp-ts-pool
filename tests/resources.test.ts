import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expect, test } from "vitest";
import { withPool } from "../lib/index.js";

// tarn took a falsy create result for "the callback will deliver it" and
// waited until the acquire timed out (MM-1198)
describe("falsy resources", () => {
  test.each([0, -0, "", false, null, undefined, NaN, 0n])(
    "hands out %s and destroys it",
    async (value) => {
      const destroyed: Array<unknown> = [];
      const run = withPool({
        create: () => TE.right(value),
        destroy: (resource) =>
          TE.fromIO(() => {
            destroyed.push(resource);
          }),
        min: 0,
        max: 1,
        acquireTimeoutMillis: 500,
      })((acquire) =>
        pipe(
          acquire(),
          B.use((resource) => TE.right(resource)),
        ),
      );

      expect(await run()).toStrictEqual(E.right(value));
      expect(destroyed).toStrictEqual([value]);
    },
  );

  test("reuses a falsy resource", async () => {
    let created = 0;
    const sequential = withPool({
      create: () =>
        TE.fromIO(() => {
          created += 1;
          return 0;
        }),
      destroy: () => TE.right(undefined),
      min: 0,
      max: 1,
    })((acquire) =>
      pipe(
        acquire(),
        B.use((a) => TE.right(a)),
        TE.flatMap((a) =>
          pipe(
            acquire(),
            B.use((b) => TE.right([a, b])),
          ),
        ),
      ),
    );

    expect(await sequential()).toStrictEqual(E.right([0, 0]));
    expect(created).toBe(1);
  });
});

// tarn finds a resource it gets back with ===, so NaN was never released,
// and the pool waited for it forever when it closed
describe("resources that aren't unique", () => {
  test.each([
    ["NaN", NaN],
    ["the same object", { id: 1 }],
  ])("hands out %s twice at once and releases both", async (_, value) => {
    const destroyed: Array<unknown> = [];
    const run = withPool({
      create: () => TE.right(value),
      destroy: (resource) =>
        TE.fromIO(() => {
          destroyed.push(resource);
        }),
      min: 0,
      max: 2,
      acquireTimeoutMillis: 500,
    })((acquire) =>
      pipe(
        B.sequenceT(acquire(), acquire()),
        B.use((pair) => TE.right(pair)),
      ),
    );

    expect(await run()).toStrictEqual(E.right([value, value]));
    expect(destroyed).toStrictEqual([value, value]);
  });
});
