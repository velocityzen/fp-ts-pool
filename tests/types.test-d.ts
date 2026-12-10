import { Bracket as B } from "fp-ts-bracket";
import { pipe } from "fp-ts/lib/function.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { describe, expectTypeOf, test } from "vitest";
import {
  type Acquire,
  isPoolError,
  pool,
  type PoolError,
  type PoolOptions,
  withPool,
  type WithPool,
} from "../lib/index.js";

interface Connection {
  readonly id: number;
}

interface DbError {
  readonly _tag: "DbError";
}

declare const connect: TE.TaskEither<DbError, Connection>;
declare const disconnect: (c: Connection) => TE.TaskEither<DbError, void>;
const connection = B.Bracket(connect, disconnect);

describe("withPool", () => {
  test("joins the resource's, the pool's and fn's error types", () => {
    const withDb = withPool(connection, { max: 1 });
    expectTypeOf(withDb).toEqualTypeOf<WithPool<DbError, Connection>>();

    const run = withDb((acquire) => {
      expectTypeOf(acquire).toEqualTypeOf<
        Acquire<DbError | PoolError, Connection>
      >();

      return pipe(
        acquire(),
        B.use((c) =>
          c.id > 0 ? TE.right(c.id) : TE.left("negative" as const),
        ),
      );
    });

    expectTypeOf(run).toEqualTypeOf<
      TE.TaskEither<DbError | PoolError | "negative", number>
    >();
  });

  test("a resource that can't fail adds nothing but PoolError", () => {
    const run = withPool(B.of(1), { max: 1 })((acquire) =>
      pipe(
        acquire(),
        B.use((n) => TE.right(n)),
      ),
    );

    expectTypeOf(run).toEqualTypeOf<TE.TaskEither<PoolError, number>>();
  });

  test("an explicit result type still compiles", () => {
    const run = withPool(connection, { max: 1 })<number>((acquire) =>
      pipe(
        acquire(),
        B.use((c) => TE.right(c.id)),
      ),
    );
    expectTypeOf(run).toEqualTypeOf<
      TE.TaskEither<DbError | PoolError, number>
    >();
  });
});

describe("pool", () => {
  test("is a Bracket of the acquire function", () => {
    const db = pool(connection, { max: 1 });

    expectTypeOf(db).toEqualTypeOf<
      B.Bracket<DbError | PoolError, Acquire<DbError | PoolError, Connection>>
    >();
    expectTypeOf<B.ResourceOf<typeof db>>().toEqualTypeOf<
      Acquire<DbError | PoolError, Connection>
    >();
  });

  test("takes a Bracket, not the options of 1.0", () => {
    // @ts-expect-error -- the resource is a Bracket now
    pool({ create: () => connect, destroy: disconnect, max: 1 }, { max: 1 });
  });
});

describe("PoolOptions", () => {
  test("requires max; the timeouts are optional", () => {
    const options = (o: PoolOptions) => o;

    options({ max: 1 });
    options({ max: 1, timeout: { acquire: 1, use: Infinity } });
    // @ts-expect-error -- max is required
    options({ timeout: {} });
    // @ts-expect-error -- 1.0's options are gone
    options({ max: 1, acquireTimeoutMillis: 1 });
  });
});

describe("isPoolError", () => {
  test("narrows a joined error to the pool's", () => {
    const error = null as unknown as DbError | PoolError;
    if (isPoolError(error)) {
      expectTypeOf(error).toEqualTypeOf<PoolError>();
    }
  });
});
