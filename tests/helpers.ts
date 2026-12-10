import * as S from "fp-ts/lib/Separated.js";
import * as E from "fp-ts/lib/Either.js";
import * as T from "fp-ts/lib/Task.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { test } from "vitest";

const isEither = (a: unknown): a is E.Either<Error, unknown> =>
  Boolean(
    a &&
    typeof a === "object" &&
    "_tag" in a &&
    (a._tag === "Left" || a._tag === "Right"),
  );

export function fromSeparated<E, A>(
  separated: S.Separated<Array<E>, Array<A>>,
): E.Either<Array<E>, Array<A>> {
  if (separated.left.length) {
    return E.left(separated.left);
  }

  return E.right(separated.right);
}

export function flattenErrors(errors: Array<Error>): Error {
  const message = errors.map((error) => error.message).join("\n");
  return Error(message);
}

export function testTaskEither<E, A>(
  description: string,
  createTest: () => T.Task<A> | TE.TaskEither<E, A>,
) {
  test(description, async () => {
    const test = createTest();
    const result = await test();

    if (isEither(result) && E.isLeft(result)) {
      throw result.left;
    }
  });
}
