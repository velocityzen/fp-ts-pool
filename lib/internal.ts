// Internals shared by the modules; not part of the public API.
import type { Either, Left } from "fp-ts/lib/Either.js";
import type * as TE from "fp-ts/lib/TaskEither.js";

/** A function threw, or its promise rejected, with `defect`. */
export interface Defect {
  readonly _tag: "Defect";
  readonly defect: unknown;
}

/** How a call that didn't succeed ended: with a Left, or a Defect. */
export type Failure<E> = Left<E> | Defect;

/** How a call ended: with the Either it returned, or a Defect. */
export type Outcome<E, A> = Either<E, A> | Defect;

const toDefect = (defect: unknown): Defect => ({ _tag: "Defect", defect });

/**
 * Calls `f` and runs the TaskEither it returns. It never throws or rejects:
 * a throw from either step, or a rejection, settles as a Defect.
 */
export async function attempt<E, A>(
  f: () => TE.TaskEither<E, A>,
): Promise<Outcome<E, A>> {
  try {
    return await f()();
  } catch (defect) {
    return toDefect(defect);
  }
}

/** The Either an outcome holds; a Defect becomes a throw, as in fp-ts-bracket. */
export const rethrow = <E, A>(outcome: Outcome<E, A>): Either<E, A> => {
  if (outcome._tag === "Defect") {
    throw outcome.defect;
  }
  return outcome;
};
