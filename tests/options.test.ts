import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expect, test } from "vitest";
import { pool, type PoolOptions } from "../lib/index.js";

const run = (resource: unknown, options: unknown) =>
  pipe(
    pool(resource as B.Bracket<never, number>, options as PoolOptions),
    B.use((acquire) =>
      pipe(
        acquire(),
        B.use((n) => TE.right(n)),
      ),
    ),
  )();

const invalid = (message: string) =>
  E.left({ _tag: "InvalidPoolOptions", message });

// invalid options are a Left when the TaskEither runs, not a throw
describe("invalid options", () => {
  test.each<[string, unknown, unknown, string]>([
    [
      "1.0's options in place of a Bracket",
      { create: () => TE.right(1), destroy: () => TE.right(undefined) },
      { max: 1 },
      "the resource must be a Bracket",
    ],
    ["no options", B.of(1), undefined, "the options must be an object"],
    ["null options", B.of(1), null, "the options must be an object"],
    ["an option of 1.0", B.of(1), { max: 1, min: 0 }, "unknown option min"],
    [
      "no max",
      B.of(1),
      {},
      "max must be a whole number, at least 1, not undefined",
    ],
    [
      "a max of 0",
      B.of(1),
      { max: 0 },
      "max must be a whole number, at least 1, not 0",
    ],
    [
      "a fractional max",
      B.of(1),
      { max: 1.5 },
      "max must be a whole number, at least 1, not 1.5",
    ],
    [
      "a max that isn't a number",
      B.of(1),
      { max: "2" },
      "max must be a whole number, at least 1, not 2",
    ],
    [
      "a max that's an object",
      B.of(1),
      { max: { valueOf: () => 1 } },
      "max must be a whole number, at least 1, not an object",
    ],
    [
      "timeouts that aren't an object",
      B.of(1),
      { max: 1, timeout: null },
      "timeout must be an object",
    ],
    [
      "an unknown timeout",
      B.of(1),
      { max: 1, timeout: { idle: 1 } },
      "unknown timeout idle",
    ],
    [
      "a negative timeout",
      B.of(1),
      { max: 1, timeout: { acquire: -1 } },
      "timeout.acquire must be from 0 to 2147483647 ms, or Infinity, not -1",
    ],
    [
      "a NaN timeout",
      B.of(1),
      { max: 1, timeout: { use: NaN } },
      "timeout.use must be from 0 to 2147483647 ms, or Infinity, not NaN",
    ],
    [
      "a timeout longer than a timer can wait",
      B.of(1),
      { max: 1, timeout: { release: 2 ** 31 } },
      "timeout.release must be from 0 to 2147483647 ms, or Infinity, not 2147483648",
    ],
    [
      "a timeout that's a function",
      B.of(1),
      { max: 1, timeout: { use: () => 1_000 } },
      "timeout.use must be from 0 to 2147483647 ms, or Infinity, not a function",
    ],
    [
      "a timeout named after one of Object's methods",
      B.of(1),
      { max: 1, timeout: { constructor: 5 } },
      "unknown timeout constructor",
    ],
    [
      "a timeout named __proto__, as JSON.parse makes one",
      B.of(1),
      { max: 1, timeout: JSON.parse('{ "__proto__": 5 }') as unknown },
      "unknown timeout __proto__",
    ],
    [
      "a timeout inherited from a prototype",
      B.of(1),
      { max: 1, timeout: Object.create({ acquire: NaN }) as unknown },
      "timeout.acquire must be from 0 to 2147483647 ms, or Infinity, not NaN",
    ],
    [
      "a timeout that isn't a number",
      B.of(1),
      { max: 1, timeout: { acquire: "1000" } },
      "timeout.acquire must be from 0 to 2147483647 ms, or Infinity, not 1000",
    ],
  ])("%s", async (_, resource, options, message) => {
    expect(await run(resource, options)).toStrictEqual(invalid(message));
  });
});

describe("valid options", () => {
  test.each<[string, PoolOptions]>([
    ["only max", { max: 1 }],
    ["no timeouts", { max: 1, timeout: {} }],
    ["a timeout left undefined", { max: 1, timeout: { acquire: undefined } }],
    ["a timeout of 0", { max: 1, timeout: { use: 0 } }],
    [
      "the longest timeouts",
      { max: 1, timeout: { acquire: 2 ** 31 - 1, release: Infinity } },
    ],
  ])("%s", async (_, options) => {
    expect(await run(B.of(1), options)).toStrictEqual(E.right(1));
  });

  test("each option is read once, so what's checked is what's used", async () => {
    let reads = 0;
    const options = {
      get max() {
        reads += 1;
        // a max of 0 would leave the acquire waiting
        return reads === 1 ? 1 : 0;
      },
      timeout: { acquire: 100 },
    };

    expect(await run(B.of(1), options)).toStrictEqual(E.right(1));
    expect(reads).toBe(1);
  });
});
