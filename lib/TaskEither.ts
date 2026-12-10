import * as E from "fp-ts/lib/Either.js";
import * as TE from "fp-ts/lib/TaskEither.js";

export async function toPromise<A>(task: TE.TaskEither<Error, A>): Promise<A> {
  const e = await task();

  if (E.isLeft(e)) {
    throw e.left;
  }

  return e.right;
}
