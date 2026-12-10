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

/** Whether `value` is a Left or a Right; reading `_tag` may throw. */
function isEither(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const tag = (value as { readonly _tag?: unknown })._tag;
  return tag === "Left" || tag === "Right";
}

/** What kind of value `value` is, for a message, without trusting it. */
function kindOf(value: unknown): string {
  if (value === null || value === undefined) {
    return String(value);
  }
  const type = typeof value;
  return `${/^[aeiou]/.test(type) ? "an" : "a"} ${type}`;
}

/**
 * Calls `f` and runs the TaskEither it returns. It never throws or rejects:
 * a throw from either step, a rejection, or an end that isn't an Either
 * settles as a Defect. `what` names the TaskEither in that Defect.
 */
export async function attempt<E, A>(
  f: () => TE.TaskEither<E, A>,
  what: string,
): Promise<Outcome<E, A>> {
  try {
    const ended: unknown = await f()();
    if (isEither(ended)) {
      return ended as Either<E, A>;
    }
    return toDefect(
      new TypeError(
        `fp-ts-pool: ${what} ended with ${kindOf(ended)}, not an Either`,
      ),
    );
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
