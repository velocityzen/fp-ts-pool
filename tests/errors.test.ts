import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expect, test } from "vitest";
import {
  type Acquire,
  isPoolError,
  type PoolError,
  type PoolOptions,
  withPool,
} from "../lib/index.js";
import {
  controlledResources,
  createResources,
  holding,
  job,
} from "./fixtures.js";

const flush = () => new Promise((resolve) => setImmediate(resolve));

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

// a failing create was retried every 200 ms until the acquire timed out
// (MM-1202); it fails one acquire at once now
describe("a resource's acquire that fails", () => {
  test("fails the oldest acquire waiting, and the pool tries again for the next", async () => {
    const resources = controlledResources<string>({ autoRelease: true });

    const run = program(resources.resource, { max: 1 }, (a) =>
      Promise.all([job(a, (n) => TE.right(n)), job(a, (n) => TE.right(n))]),
    );
    await flush();
    resources.acquires[0]?.resolve(E.left("down"));
    await flush();
    resources.give(1, 7);

    expect(await run).toStrictEqual(E.right([E.left("down"), E.right(7)]));
  });

  test("with no acquire left waiting, is dropped", async () => {
    const resources = controlledResources<string>({ autoRelease: true });
    const first = holding("first");

    const run = program(resources.resource, { max: 2 }, async (a) => {
      const jobs: Array<Promise<unknown>> = [job(a, first.use)];
      await flush();
      resources.give(0, 1);
      await flush();
      // waits, and acquire 1 starts for it
      jobs.push(job(a, (n) => TE.right(n)));
      await flush();
      // the first job's resource comes back to it first
      first.end();
      await flush();
      resources.acquires[1]?.resolve(E.left("too late"));
      return Promise.all(jobs);
    });

    expect(await run).toStrictEqual(E.right([E.right("first"), E.right(1)]));
    expect(resources.released).toStrictEqual([1]);
  });
});

describe("closing", () => {
  test("fails the acquires still waiting with PoolClosed, and waits for resources in use", async () => {
    const resources = createResources();
    const first = holding("first");
    const jobs: Array<Promise<unknown>> = [];
    let closed = false;

    const run = program(resources.resource, { max: 1 }, async (a) => {
      jobs.push(
        job(a, first.use),
        job(a, (n) => TE.right(n)),
      );
      await flush();
      return "done";
    }).then((result) => {
      closed = true;
      return result;
    });
    await flush();

    expect(await jobs[1]).toStrictEqual(E.left({ _tag: "PoolClosed" }));
    expect(closed).toBe(false);
    first.end();
    expect(await run).toStrictEqual(E.right("done"));
    expect(await jobs[0]).toStrictEqual(E.right("first"));
    expect(resources.log).toStrictEqual(["acquire 1", "release 1"]);
  });

  test("releases a resource that arrives while the pool closes", async () => {
    const resources = controlledResources({ autoRelease: true });
    const jobs: Array<Promise<unknown>> = [];

    const run = program(resources.resource, { max: 1 }, (a) => {
      jobs.push(job(a, (n) => TE.right(n)));
      return Promise.resolve("done");
    });
    await flush();
    resources.give(0, 1);

    expect(await run).toStrictEqual(E.right("done"));
    expect(await jobs[0]).toStrictEqual(E.left({ _tag: "PoolClosed" }));
    expect(resources.released).toStrictEqual([1]);
  });

  test("drops a resource's acquire that fails while the pool closes", async () => {
    const resources = controlledResources<string>();
    const jobs: Array<Promise<unknown>> = [];

    const run = program(resources.resource, { max: 1 }, (a) => {
      jobs.push(job(a, (n) => TE.right(n)));
      return Promise.resolve("done");
    });
    await flush();
    resources.acquires[0]?.resolve(E.left("down"));

    expect(await run).toStrictEqual(E.right("done"));
    expect(await jobs[0]).toStrictEqual(E.left({ _tag: "PoolClosed" }));
  });

  test("a release's Left fails the run once every resource is released, and the first one wins", async () => {
    const resources = controlledResources<string>();
    let closed = false;

    const run = program(resources.resource, { max: 2 }, async (a) => {
      const jobs = [job(a, (n) => TE.right(n)), job(a, (n) => TE.right(n))];
      await flush();
      resources.give(0, 1);
      resources.give(1, 2);
      return Promise.all(jobs);
    }).then((result) => {
      closed = true;
      return result;
    });
    // the body's flush, then the jobs and close
    await flush();
    await flush();

    expect(resources.releases).toHaveLength(2);
    resources.releases[1]?.resolve(E.left("second"));
    await flush();
    expect(closed).toBe(false);
    resources.releases[0]?.resolve(E.left("first"));

    expect(await run).toStrictEqual(E.left("second"));
  });
});

describe("isPoolError", () => {
  test.each([
    { _tag: "AcquireTimeout", timeout: 1, inUse: 1, max: 1 },
    { _tag: "UseTimeout", timeout: 1 },
    { _tag: "ReleaseTimeout", timeout: 1 },
    { _tag: "PoolClosed" },
    { _tag: "InvalidPoolOptions", message: "" },
  ])("is true of $_tag", (error) => {
    expect(isPoolError(error)).toBe(true);
  });

  test.each([
    ["an Error", new Error("boom")],
    ["another tag", { _tag: "DbError" }],
    ["an object without a tag", {}],
    ["null", null],
    ["a string", "PoolClosed"],
  ])("is false of %s", (_, error) => {
    expect(isPoolError(error)).toBe(false);
  });
});
