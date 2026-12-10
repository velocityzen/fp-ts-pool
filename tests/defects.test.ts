import { Bracket as B } from "fp-ts-bracket";
import { pipe } from "fp-ts/lib/function.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expect, test } from "vitest";
import { withPool } from "../lib/index.js";
import { activeTimers, createResources, sleep } from "./fixtures.js";

// fp-ts-bracket 0.2 released on a Left only, so a throw or a rejection left
// the resource out of the pool, the pool undestroyed and tarn's reaping
// interval keeping the process alive (MM-1199)
const boom = new Error("boom");

const throwing = () => {
  throw boom;
};

const rejecting = () => () => Promise.reject(boom);

describe("a use or fn that throws or rejects", () => {
  test.each([
    ["use throws", throwing],
    ["use rejects", rejecting],
  ])(
    "%s: the run rejects, and every resource and the pool are destroyed",
    async (_, failing) => {
      const resources = createResources();
      const timers = activeTimers();

      const run = withPool({ ...resources.factory, min: 0, max: 2 })(
        (acquire) =>
          pipe(
            B.sequenceT(acquire(), acquire()),
            B.use(failing as () => TE.TaskEither<Error, never>),
          ),
      );

      await expect(run()).rejects.toBe(boom);
      expect(resources.created).toBe(2);
      expect(resources.live).toBe(0);
      expect(activeTimers()).toBeLessThanOrEqual(timers);
    },
  );

  test.each([
    ["fn throws", throwing],
    ["fn's TaskEither rejects", rejecting],
  ])("%s: the run rejects, and the pool is destroyed", async (_, failing) => {
    const resources = createResources();
    const timers = activeTimers();

    const run = withPool({ ...resources.factory, min: 0, max: 1 })((acquire) =>
      pipe(
        acquire(),
        B.use(() => TE.right(1)),
        TE.flatMap(failing as () => TE.TaskEither<Error, never>),
      ),
    );

    await expect(run()).rejects.toBe(boom);
    expect(resources.created).toBe(1);
    expect(resources.live).toBe(0);
    expect(activeTimers()).toBeLessThanOrEqual(timers);
  });

  test("a use that throws hands the resource back for the next acquire", async () => {
    const resources = createResources();
    const withTestPool = withPool({ ...resources.factory, min: 0, max: 1 });

    const run = withTestPool((acquire) =>
      pipe(
        () =>
          pipe(
            acquire(),
            B.use(throwing as () => TE.TaskEither<Error, never>),
          )().catch(() => undefined),
        TE.fromTask,
        TE.flatMap(() =>
          pipe(
            acquire(),
            B.use((resource) => TE.right(resource)),
          ),
        ),
      ),
    );

    expect(await run()).toStrictEqual({ _tag: "Right", right: 1 });
    expect(resources.log).toStrictEqual(["create 1", "destroy 1"]);
  });
});

describe("a create that throws or rejects", () => {
  test.each([
    ["throws", throwing],
    ["rejects", rejecting],
  ])(
    "%s: the acquire rejects with it, and nothing is left open",
    async (_, failing) => {
      const timers = activeTimers();

      const run = withPool({
        create: failing,
        destroy: () => TE.right(undefined),
        min: 0,
        max: 1,
      })((acquire) =>
        pipe(
          acquire(),
          B.use((resource) => TE.right(resource)),
        ),
      );

      await expect(run()).rejects.toBe(boom);
      // tarn retries nothing once the pool is destroyed
      await sleep(250);
      expect(activeTimers()).toBeLessThanOrEqual(timers);
    },
  );
});
