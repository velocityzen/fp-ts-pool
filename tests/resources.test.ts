import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expect, test } from "vitest";
import { withPool } from "../lib/index.js";

const recorded = <R>(value: R) => {
  const released: Array<unknown> = [];
  const resource = B.Bracket(TE.right(value), (r: R) =>
    TE.fromIO(() => {
      released.push(r);
    }),
  );
  return { released, resource };
};

// tarn took a falsy create result for "the callback will deliver it" and
// waited until the acquire timed out (MM-1198)
describe("falsy resources", () => {
  test.each([0, -0, "", false, null, undefined, NaN, 0n])(
    "hands out %s and releases it",
    async (value) => {
      const { released, resource } = recorded(value);
      const run = withPool(resource, { max: 1 })((acquire) =>
        pipe(
          acquire(),
          B.use((r) => TE.right(r)),
        ),
      );

      expect(await run()).toStrictEqual(E.right(value));
      expect(released).toStrictEqual([value]);
    },
  );

  test("reuses a falsy resource", async () => {
    let created = 0;
    const sequential = withPool(
      B.Bracket(
        TE.fromIO(() => {
          created += 1;
          return 0;
        }),
        () => TE.right(undefined),
      ),
      { max: 1 },
    )((acquire) =>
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

// tarn found a resource it got back with ===, so NaN was never released,
// and the pool waited for it forever when it closed
describe("resources that aren't unique", () => {
  test.each([
    ["NaN", NaN],
    ["the same object", { id: 1 }],
  ])("hands out %s twice at once and releases both", async (_, value) => {
    const { released, resource } = recorded(value);
    const run = withPool(resource, { max: 2 })((acquire) =>
      pipe(
        B.sequenceT(acquire(), acquire()),
        B.use((pair) => TE.right(pair)),
      ),
    );

    expect(await run()).toStrictEqual(E.right([value, value]));
    expect(released).toStrictEqual([value, value]);
  });
});
