import { Bracket as B } from "fp-ts-bracket";
import { pipe } from "fp-ts/lib/function.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expectTypeOf, test } from "vitest";
import {
  type Acquire,
  pool,
  withPool,
  type WithPool,
  type WithPoolOptions,
} from "../lib/index.js";

interface Connection {
  readonly id: number;
}

interface DbError {
  readonly _tag: "DbError";
}

declare const connect: TE.TaskEither<DbError, Connection>;
declare const disconnect: (c: Connection) => TE.TaskEither<DbError, void>;

describe("withPool", () => {
  test("defaults to Error, as in 0.1", () => {
    const withDb = withPool({
      create: (): TE.TaskEither<Error, Connection> => TE.right({ id: 1 }),
      destroy: () => TE.right(undefined),
      min: 0,
      max: 1,
    });

    expectTypeOf(withDb).toEqualTypeOf<WithPool<Connection>>();
    expectTypeOf(withDb)
      .parameter(0)
      .parameter(0)
      .toEqualTypeOf<() => B.Bracket<Error, Connection>>();

    // an explicit result type still compiles, as in 0.1
    const run = withDb<number>((acquire) =>
      pipe(
        acquire(),
        B.use((c) => TE.right(c.id)),
      ),
    );
    expectTypeOf(run).toEqualTypeOf<TE.TaskEither<Error, number>>();
  });

  test("joins the factory's, the pool's and fn's error types", () => {
    const withDb = withPool({
      create: () => connect,
      destroy: disconnect,
      min: 0,
      max: 1,
    });

    const run = withDb((acquire) => {
      expectTypeOf(acquire).toEqualTypeOf<
        Acquire<DbError | Error, Connection>
      >();

      return pipe(
        acquire(),
        B.use((c) =>
          c.id > 0 ? TE.right(c.id) : TE.left("negative" as const),
        ),
      );
    });

    expectTypeOf(run).toEqualTypeOf<
      TE.TaskEither<DbError | Error | "negative", number>
    >();
  });

  test("a create that can't fail adds nothing but Error", () => {
    const run = withPool({
      create: () => TE.right(1),
      destroy: () => TE.right(undefined),
      min: 0,
      max: 1,
    })((acquire) =>
      pipe(
        acquire(),
        B.use((n) => TE.right(n)),
      ),
    );

    expectTypeOf(run).toEqualTypeOf<TE.TaskEither<Error, number>>();
  });
});

describe("pool", () => {
  test("is a Bracket of the acquire function", () => {
    const db = pool({
      create: () => connect,
      destroy: disconnect,
      max: 1,
      min: 0,
    });

    expectTypeOf(db).toEqualTypeOf<
      B.Bracket<DbError | Error, Acquire<DbError | Error, Connection>>
    >();
    expectTypeOf<B.ResourceOf<typeof db>>().toEqualTypeOf<
      Acquire<DbError | Error, Connection>
    >();
  });
});

describe("WithPoolOptions", () => {
  test("requires create, destroy, min and max", () => {
    expectTypeOf<WithPoolOptions<number>>().toHaveProperty("create");
    expectTypeOf<WithPoolOptions<number>>().toHaveProperty("min");

    const options = (o: WithPoolOptions<number>) => o;

    // @ts-expect-error -- max is required
    options({
      create: () => TE.right(1),
      destroy: () => TE.right(undefined),
      min: 0,
    });
  });
});
