// Internals shared by the modules; not part of the public API.
import * as E from "fp-ts/lib/Either.js";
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

/**
 * Turns a TaskEither into the promise tarn expects: it resolves with the
 * Right, and rejects with the Left.
 */
export const toPromise = <E, A>(task: TE.TaskEither<E, A>): Promise<A> =>
  task().then((result) => {
    if (E.isLeft(result)) {
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- tarn passes the value through
      throw result.left;
    }

    return result.right;
  });
