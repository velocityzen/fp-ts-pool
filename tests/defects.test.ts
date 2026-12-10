import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expect, test } from "vitest";
import { withPool } from "../lib/index.js";
import { activeTimers, createResources } from "./fixtures.js";

// fp-ts-bracket 0.2 released on a Left only, so a throw or a rejection left
// the resource out of the pool and the pool unclosed (MM-1199)
const boom = new Error("boom");

const throwing = () => {
  throw boom;
};

const rejecting = () => () => Promise.reject(boom);

/** a TaskEither that throws when it runs, or rejects */
const throwingTask = (() => {
  throw boom;
}) as TE.TaskEither<never, number>;
const rejectingTask: TE.TaskEither<never, number> = () => Promise.reject(boom);

describe("a use or fn that throws or rejects", () => {
  test.each([
    ["use throws", throwing],
    ["use rejects", rejecting],
  ])(
    "%s: the run rejects, and every resource is released",
    async (_, failing) => {
      const resources = createResources();
      const timers = activeTimers();

      const run = withPool(resources.resource, { max: 2 })((acquire) =>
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
    ["use throws", throwing],
    ["use rejects", rejecting],
  ])(
    "%s with a use timeout: the run rejects, and the timer is cleared",
    async (_, failing) => {
      const resources = createResources();
      const timers = activeTimers();

      const run = withPool(resources.resource, {
        max: 1,
        timeout: { use: 60_000 },
      })((acquire) =>
        pipe(acquire(), B.use(failing as () => TE.TaskEither<Error, never>)),
      );

      await expect(run()).rejects.toBe(boom);
      expect(resources.live).toBe(0);
      expect(activeTimers()).toBeLessThanOrEqual(timers);
    },
  );

  test.each([
    ["fn throws", throwing],
    ["fn's TaskEither rejects", rejecting],
  ])("%s: the run rejects, and the pool is closed", async (_, failing) => {
    const resources = createResources();
    const timers = activeTimers();

    const run = withPool(resources.resource, { max: 1 })((acquire) =>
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

    const run = withPool(resources.resource, { max: 1 })((acquire) =>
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

    expect(await run()).toStrictEqual(E.right(1));
    expect(resources.log).toStrictEqual(["acquire 1", "release 1"]);
  });
});

describe("a resource whose acquire throws or rejects", () => {
  test.each([
    ["throws", throwingTask],
    ["rejects", rejectingTask],
  ])(
    "%s: the acquire rejects with it, and nothing is left open",
    async (_, failing) => {
      const timers = activeTimers();

      const run = withPool(
        B.Bracket(failing, () => TE.right(undefined)),
        { max: 1 },
      )((acquire) =>
        pipe(
          acquire(),
          B.use((resource) => TE.right(resource)),
        ),
      );

      await expect(run()).rejects.toBe(boom);
      expect(activeTimers()).toBeLessThanOrEqual(timers);
    },
  );
});

describe("a resource whose release throws or rejects", () => {
  test.each([
    ["throws", throwing],
    ["rejects", rejecting],
  ])("%s: the run rejects with it once the pool closes", async (_, failing) => {
    const run = withPool(
      B.Bracket(TE.right(1), failing as () => TE.TaskEither<never, void>),
      { max: 1 },
    )((acquire) =>
      pipe(
        acquire(),
        B.use((resource) => TE.right(resource)),
      ),
    );

    await expect(run()).rejects.toBe(boom);
  });
});

describe("a resource that isn't a proper Bracket", () => {
  test("one that ends without calling use makes the acquire reject", async () => {
    const broken: B.Bracket<never, number> = () => TE.right(undefined as never);

    const run = withPool(broken, { max: 1 })((acquire) =>
      pipe(
        acquire(),
        B.use((resource) => TE.right(resource)),
      ),
    );

    await expect(run()).rejects.toStrictEqual(
      new Error("fp-ts-pool: the resource's bracket never called use"),
    );
  });

  test("one that throws when called makes the acquire reject with what it threw", async () => {
    const broken = throwing as B.Bracket<never, number>;

    const run = withPool(broken, { max: 1 })((acquire) =>
      pipe(
        acquire(),
        B.use((resource) => TE.right(resource)),
      ),
    );

    await expect(run()).rejects.toBe(boom);
  });

  test("one that calls use twice gives the pool the first resource only", async () => {
    const twice: B.Bracket<never, number> = (use) => () =>
      use(1)().then(() => use(2)());

    const run = withPool(twice, { max: 1 })((acquire) =>
      pipe(
        acquire(),
        B.use((resource) => TE.right(resource)),
      ),
    );

    expect(await run()).toStrictEqual(E.right(1));
  });
});
