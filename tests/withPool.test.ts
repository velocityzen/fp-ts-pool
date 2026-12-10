import { Bracket as B } from "fp-ts-bracket";
import * as A from "fp-ts/lib/Array.js";
import { constVoid, pipe } from "fp-ts/lib/function.js";
import * as T from "fp-ts/lib/Task.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import {
  expectLeftTaskEither,
  expectRightTaskEither,
} from "jest-fp-ts-matchers";
import { expect } from "vitest";
import { withPool } from "../lib/index.js";
import { flattenErrors, fromSeparated, testTaskEither } from "./helpers.js";

// eslint-disable-next-line @typescript-eslint/no-confusing-void-expression
const TEVoid = TE.of(constVoid());

testTaskEither("acquire only one client when running in sequence", () => {
  let clients = 0;

  function create() {
    clients++;
    return TE.of(() => TE.of<Error, number>(clients));
  }

  function destroy() {
    clients--;
    return TEVoid;
  }

  const withTestPool = withPool({
    create,
    destroy,
    min: 1,
    max: 10,
  });

  const traverseInParallel = A.wilt(T.ApplicativeSeq);

  return pipe(
    withTestPool((acquire) =>
      pipe(
        [10, 20, 30],
        traverseInParallel((n) =>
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
        T.map(fromSeparated),
        TE.mapLeft(flattenErrors),
      ),
    ),
    expectRightTaskEither((numbers) => {
      expect(numbers).toStrictEqual([11, 21, 31]);
      expect(clients).toBe(0);
    }),
  );
});

testTaskEither("acquire three clients when running in parallel", () => {
  let clients = 0;

  function create() {
    clients++;
    return TE.of(() => TE.of<Error, number>(clients));
  }

  function destroy() {
    clients--;
    return TEVoid;
  }

  const withTestPool = withPool({
    create,
    destroy,
    min: 1,
    max: 10,
  });

  const traverseInParallel = A.wilt(T.ApplicativePar);

  return pipe(
    withTestPool((acquire) =>
      pipe(
        [10, 20, 30],
        traverseInParallel((n) =>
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
        T.map(fromSeparated),
        TE.mapLeft(flattenErrors),
      ),
    ),
    expectRightTaskEither((numbers) => {
      expect(numbers).toStrictEqual([13, 23, 33]);
      expect(clients).toBe(0);
    }),
  );
});

testTaskEither("shuts down gracefully when a client returns Left", () => {
  let clients = 0;

  function create(): TE.TaskEither<Error, () => TE.TaskEither<Error, number>> {
    clients++;
    const wantToFail = clients === 2;

    return TE.of(() =>
      wantToFail ? TE.left(new Error("Failed client #2")) : TE.of(clients),
    );
  }

  function destroy() {
    clients--;
    return TEVoid;
  }

  const withTestPool = withPool({
    create,
    destroy,
    min: 1,
    max: 10,
  });

  const traverseInParallel = A.wilt(T.ApplicativePar);

  return pipe(
    withTestPool((acquire) =>
      pipe(
        [10, 20, 30],
        traverseInParallel((n) =>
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
          // we still have results from other clients because we use Task applicative
          expect(s.right).toStrictEqual([13, 33]);
        }),
        T.map(fromSeparated),
        TE.mapLeft(flattenErrors),
      ),
    ),
    expectLeftTaskEither((error) => {
      expect(error.message).toBe("Failed client #2");
      expect(clients).toBe(0);
    }),
  );
});

testTaskEither("shuts down gracefully when create returns Left", () => {
  let clients = 0;

  // The third create fails at once, while the first two settle on a timer,
  // so all three acquires are still waiting when the failure arrives and one
  // of them gets it. Which one, and which client each of the others gets,
  // depends on the order fp-ts and tarn queue them in.
  function create(): TE.TaskEither<Error, () => TE.TaskEither<Error, number>> {
    if (clients >= 2) {
      return TE.left(new Error("Failed to create more clients"));
    }

    clients++;
    const client = clients;
    return pipe(
      T.delay(1)(T.of(client)),
      TE.fromTask,
      TE.map((id) => () => TE.of(id)),
    );
  }

  function destroy() {
    clients--;
    return TEVoid;
  }

  const withTestPool = withPool({
    create,
    destroy,
    min: 1,
    max: 10,
    propagateCreateError: true,
  });

  const traverseInParallel = A.wilt(T.ApplicativePar);

  return pipe(
    withTestPool((acquire) =>
      pipe(
        [10, 20, 30],
        traverseInParallel((n) =>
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
          // we still have results from other clients because we use Task applicative
          expect(s.left).toHaveLength(1);
          expect(s.right).toHaveLength(2);
        }),
        T.map(fromSeparated),
        TE.mapLeft(flattenErrors),
      ),
    ),
    expectLeftTaskEither((error) => {
      expect(error.message).toBe("Failed to create more clients");
      expect(clients).toBe(0);
    }),
  );
});
