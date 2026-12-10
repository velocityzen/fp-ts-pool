// Internals shared by the modules; not part of the public API.
import type { Either, Left } from "fp-ts/lib/Either.js";
import type * as TE from "fp-ts/lib/TaskEither.js";

/**
 * A resource as tarn holds it. tarn takes a falsy result from `create` to
 * mean that a callback will deliver the resource instead, and finds a resource
 * it gets back with `===`. So tarn never sees the user's values, only a fresh
 * box around each one, which is truthy and equal only to itself.
 */
export interface Box<R> {
  readonly value: R;
}

export const box = <R>(value: R): Box<R> => ({ value });

export const unbox = <R>(box: Box<R>): R => box.value;

/** A function threw, or its promise rejected, with `defect`. */
export interface Defect {
  readonly _tag: "Defect";
  readonly defect: unknown;
}

/** How a call that didn't succeed ended: with a Left, or a Defect. */
export type Failure<E> = Left<E> | Defect;

export const left = <E>(left: E): Left<E> => ({ _tag: "Left", left });

const toDefect = (defect: unknown): Defect => ({ _tag: "Defect", defect });

/**
 * Calls `f` and runs the TaskEither it returns. It never throws or rejects:
 * a throw from either step, or a rejection, settles as a Defect.
 */
export const attempt = <E, A>(
  f: () => TE.TaskEither<E, A>,
): Promise<Either<E, A> | Defect> => {
  try {
    return f()().catch(toDefect);
  } catch (defect) {
    return Promise.resolve(toDefect(defect));
  }
};

/** The value a failure carries: the Left, or what was thrown. */
export const reason = <E>(failure: Failure<E>): unknown =>
  failure._tag === "Left" ? failure.left : failure.defect;

/** A message for any value, even one whose `toString` throws. */
export const describe = (value: unknown): string => {
  try {
    return value instanceof Error ? value.message : String(value);
  } catch {
    return "a value that can't be printed";
  }
};

/**
 * Carries a failure of `create` or `validate` through tarn. tarn reads
 * `message` and `stack` from whatever it catches, so a bare Left such as
 * `undefined` would throw inside tarn's handlers.
 */
export class Carrier<E> extends Error {
  constructor(readonly failure: Failure<E>) {
    super(describe(reason(failure)));
    this.name = "Carrier";
  }
}
