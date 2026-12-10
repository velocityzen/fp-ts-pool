import { Bracket as B } from "fp-ts-bracket";
import * as A from "fp-ts/lib/Array.js";
import { pipe } from "fp-ts/lib/function.js";
import * as T from "fp-ts/lib/Task.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import {
  expectLeftTaskEither,
  expectRightTaskEither,
} from "jest-fp-ts-matchers";
import { expect } from "vitest";
import { withPool } from "../lib/index.js";
import { flattenErrors, fromSeparated, testTaskEither } from "./helpers.js";

type Client = () => TE.TaskEither<Error, number>;

/** clients numbered as they're asked for; `clients` counts those not released */
function clientPool(create: (n: number) => TE.TaskEither<Error, Client>) {
  const state = { asked: 0, clients: 0 };
  const resource = B.Bracket<Error, Client>(
    () => {
      state.asked += 1;
      return pipe(
        create(state.asked),
        TE.map((client) => {
          state.clients += 1;
          return client;
        }),
      )();
    },
    () =>
      TE.fromIO(() => {
        state.clients -= 1;
      }),
  );
  return { state, withTestPool: withPool(resource, { max: 10 }) };
}

const run = (
  withTestPool: ReturnType<typeof clientPool>["withTestPool"],
  parallel: boolean,
  check?: (s: { left: Array<unknown>; right: Array<number> }) => void,
) =>
  withTestPool((acquire) => {
    const wilt = parallel ? A.wilt(T.ApplicativePar) : A.wilt(T.ApplicativeSeq);

    return pipe(
      [10, 20, 30],
      wilt((n) =>
        pipe(
          acquire(),
          B.use((client) =>
            pipe(
              client(),
              TE.map((i) => n + i),
            ),
          ),
        ),
      ),
      T.tapIO((s) => () => {
        check?.(s);
      }),
      T.map(fromSeparated),
      TE.mapLeft((errors) =>
        flattenErrors(
          errors.map((e) =>
            e instanceof Error ? e : new Error(JSON.stringify(e)),
          ),
        ),
      ),
    );
  });

testTaskEither("acquire only one client when running in sequence", () => {
  const { state, withTestPool } = clientPool((n) =>
    TE.right(() => TE.right(n)),
  );

  return pipe(
    run(withTestPool, false),
    expectRightTaskEither((numbers) => {
      expect(numbers).toStrictEqual([11, 21, 31]);
      expect(state.clients).toBe(0);
    }),
  );
});

// T.ApplicativePar starts the last job first, so job 30 gets client 1
testTaskEither("acquire three clients when running in parallel", () => {
  const { state, withTestPool } = clientPool((n) =>
    TE.right(() => TE.right(n)),
  );

  return pipe(
    run(withTestPool, true),
    expectRightTaskEither((numbers) => {
      expect(numbers).toStrictEqual([13, 22, 31]);
      expect(state.clients).toBe(0);
    }),
  );
});

testTaskEither("shuts down gracefully when a client returns Left", () => {
  const { state, withTestPool } = clientPool((n) =>
    TE.right(() =>
      n === 2 ? TE.left(new Error("Failed client #2")) : TE.right(n),
    ),
  );

  return pipe(
    run(withTestPool, true, (s) => {
      // the other clients' results are there: the Task applicative runs all
      expect(s.right).toStrictEqual([13, 31]);
    }),
    expectLeftTaskEither((error) => {
      expect(error).toStrictEqual(new Error("Failed client #2"));
      expect(state.clients).toBe(0);
    }),
  );
});

testTaskEither(
  "shuts down gracefully when the resource's acquire returns Left",
  () => {
    // the third acquire fails at once, while the first two settle on a timer,
    // so the oldest acquire waiting, job 30's, gets the failure. Job 20 gets
    // client 1, and job 10 gets it next, before client 2 arrives
    const { state, withTestPool } = clientPool((n) =>
      n > 2
        ? TE.left(new Error("Failed to create more clients"))
        : pipe(
            T.delay(1)(T.of(n)),
            TE.fromTask,
            TE.map((id) => () => TE.right(id)),
          ),
    );

    return pipe(
      run(withTestPool, true, (s) => {
        expect(s.left).toHaveLength(1);
        expect(s.right).toStrictEqual([11, 21]);
      }),
      expectLeftTaskEither((error) => {
        expect(error).toStrictEqual(new Error("Failed to create more clients"));
        expect(state.clients).toBe(0);
      }),
    );
  },
);
