import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import * as IOE from "fp-ts/lib/IOEither.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { Pool, TimeoutError } from "tarn";
import {
  attempt,
  box,
  type Box,
  Carrier,
  describe,
  type Failure,
  left,
  reason,
  unbox,
} from "./internal.js";

// tarn's index doesn't export PoolOptions, so take it from the constructor
// rather than from tarn/dist/Pool, which the declarations would then import
type PoolOptions<R> = ConstructorParameters<typeof Pool<R>>[0];

export interface WithPoolOptions<R> extends Omit<
  PoolOptions<R>,
  "create" | "destroy" | "validate"
> {
  create: () => TE.TaskEither<Error, R>;
  destroy: (client: R) => TE.TaskEither<Error, void>;
  validate?: (client: R) => TE.TaskEither<Error, boolean>;
}

/** One run of the pool: the tarn pool and what went wrong in it. */
interface State<R, E> {
  readonly tarn: Pool<Box<R>>;
  readonly max: number;
  closed: boolean;
  /** the last create that failed, unless one has succeeded since */
  lastCreateFailure: Failure<E> | undefined;
  /** the first destroy that failed */
  destroyFailure: Failure<E | Error> | undefined;
}

const open = <R, E>(
  options: Options<R, E>,
): TE.TaskEither<Error, State<R, E>> =>
  TE.fromIOEither(IOE.tryCatch(() => createState(options), E.toError));

interface Options<R, E> extends Omit<
  PoolOptions<R>,
  "create" | "destroy" | "validate"
> {
  readonly create: () => TE.TaskEither<E, R>;
  readonly destroy: (resource: R) => TE.TaskEither<E, void>;
  readonly validate?: (resource: R) => TE.TaskEither<E, boolean>;
}

function createState<R, E>({
  create,
  destroy,
  validate,
  propagateCreateError = true,
  log,
  ...options
}: Options<R, E>): State<R, E> {
  const recordDestroyFailure = (failure: Failure<E | Error>) => {
    state.destroyFailure ??= failure;

    try {
      log?.(`fp-ts-pool: destroy failed: ${describe(reason(failure))}`);
    } catch {
      // a log that throws mustn't turn into a rejection tarn doesn't handle
    }
  };

  const tarn = new Pool<Box<R>>({
    ...options,
    log,
    propagateCreateError,
    create: () =>
      attempt(create).then((outcome) => {
        if (outcome._tag === "Right") {
          state.lastCreateFailure = undefined;
          return box(outcome.right);
        }

        state.lastCreateFailure = outcome;
        throw new Carrier(outcome);
      }),
    // Never rejects: tarn ignores the promise when it destroys a resource
    // whose create outlived createTimeoutMillis, so a rejection there would
    // be unhandled. Failures are recorded and reported when the pool closes.
    destroy: (resource) =>
      attempt(() => destroy(resource.value)).then((outcome) => {
        if (outcome._tag !== "Right") {
          recordDestroyFailure(outcome);
        }
      }),
    validate: validate === undefined ? undefined : validator(validate),
  });

  // a destroy that outlives destroyTimeoutMillis is abandoned by tarn, which
  // reports it here and nowhere else
  tarn.on("destroyFail", (_, __, error) => {
    recordDestroyFailure(
      left(new Error("fp-ts-pool: destroy timed out", { cause: error })),
    );
  });

  const state: State<R, E> = {
    tarn,
    max: options.max,
    closed: false,
    lastCreateFailure: undefined,
    destroyFailure: undefined,
  };

  return state;
}

function validator<R, E>(
  validate: (resource: R) => TE.TaskEither<E, boolean>,
): (resource: Box<R>) => boolean {
  const check = (resource: Box<R>): Promise<boolean> =>
    attempt(() => validate(resource.value)).then((outcome) => {
      if (outcome._tag === "Right") {
        return outcome.right;
      }

      // tarn logs it, counts the resource as invalid and destroys it
      throw new Carrier(outcome);
    });

  // tarn types validate as synchronous, but it awaits what validate returns
  // (Promise.resolve(this.validate(resource))), so a promise works
  return check as unknown as (resource: Box<R>) => boolean;
}

const close =
  <R, E>(state: State<R, E>): TE.TaskEither<E | Error, void> =>
  () => {
    state.closed = true;

    return state.tarn.destroy().then(() => {
      const failure = state.destroyFailure;

      if (failure === undefined) {
        return E.right(undefined);
      }

      if (failure._tag === "Left") {
        return failure;
      }

      // a defect stays a rejection, as in fp-ts-bracket
      throw failure.defect;
    });
  };

const acquireBox =
  <R, E>(state: State<R, E>): TE.TaskEither<E | Error, Box<R>> =>
  () => {
    if (state.closed) {
      return Promise.resolve(
        E.left(new Error("fp-ts-pool: acquire after the pool closed")),
      );
    }

    const started = Date.now();

    return state.tarn.acquire().promise.then(
      (resource) => E.right(resource),
      (error: unknown) => acquireFailed(state, error, started),
    );
  };

function acquireFailed<R, E>(
  state: State<R, E>,
  error: unknown,
  started: number,
): E.Either<E | Error, never> {
  if (error instanceof Carrier) {
    const failure = (error as Carrier<E>).failure;

    if (failure._tag === "Left") {
      return failure;
    }

    // a defect stays a rejection, as in fp-ts-bracket
    throw failure.defect;
  }

  if (error instanceof TimeoutError) {
    const failure = state.lastCreateFailure;
    const inUse = state.tarn.numUsed();

    return E.left(
      new Error(
        `fp-ts-pool: no resource after ${Date.now() - started} ms, with ${inUse} of ${state.max} in use`,
        { cause: failure === undefined ? error : reason(failure) },
      ),
    );
  }

  if (error instanceof Error && error.message === "aborted") {
    return E.left(
      new Error("fp-ts-pool: the pool closed while an acquire waited", {
        cause: error,
      }),
    );
  }

  return E.left(E.toError(error));
}

const releaseBox =
  <R, E>(state: State<R, E>) =>
  (resource: Box<R>): TE.TaskEither<E | Error, void> =>
    TE.fromIO(() => {
      // a box is in use until it comes back, so tarn always finds it
      state.tarn.release(resource);
    });

const acquirer = <R, E>(
  state: State<R, E>,
): (() => B.Bracket<E | Error, R>) => {
  const bracket = pipe(
    B.Bracket(acquireBox(state), releaseBox(state)),
    B.map(unbox),
  );

  return () => bracket;
};

export function withPool<R>(options: WithPoolOptions<R>) {
  const pool = pipe(B.Bracket(open(options), close), B.map(acquirer));

  return <T>(
    fn: (acquire: () => B.Bracket<Error, R>) => TE.TaskEither<Error, T>,
  ): TE.TaskEither<Error, T> => pipe(pool, B.use(fn));
}

export type WithPool<R> = ReturnType<typeof withPool<R>>;
