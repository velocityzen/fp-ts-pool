/**
 * A pool of resources for fp-ts, built on [tarn](https://github.com/vincit/tarn.js).
 * Each resource is handed out as a Bracket, so it goes back to the pool
 * however its `use` ends, and the pool is itself a Bracket, which destroys
 * every resource when it's released.
 *
 * A pool lives for one run of its TaskEither: each run creates it and
 * destroys it when `fn` settles. Run it once, around the program, rather
 * than once per request.
 *
 * @since 0.1.0
 */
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
} from "./internal.js";

// tarn's index doesn't export PoolOptions, so take it from the constructor
// rather than from tarn/dist/Pool, which the declarations would then import
type PoolOptions<R> = ConstructorParameters<typeof Pool<R>>[0];

/**
 * What a pool needs: how to create, destroy and check a resource, as
 * TaskEithers, and tarn's other options, which pass through unchanged.
 *
 * - `min` and `max` bound how many resources the pool keeps. Resources are
 *   created on demand, so `min` only stops idle ones from being destroyed.
 * - `acquireTimeoutMillis` (30 s) bounds how long an acquire waits,
 *   `createTimeoutMillis` (30 s) how long a create may take, and
 *   `destroyTimeoutMillis` (5 s) how long a destroy may take.
 * - `idleTimeoutMillis` (30 s) and `reapIntervalMillis` (1 s) control how
 *   free resources above `min` are destroyed.
 * - `log` hears tarn's warnings and every destroy that fails.
 *
 * @category model
 * @since 0.1.0
 */
export interface WithPoolOptions<R, E = Error> extends Omit<
  PoolOptions<R>,
  "create" | "destroy" | "validate" | "propagateCreateError"
> {
  /**
   * Creates a resource. A Left fails the acquire that waits for it, and a
   * throw or a rejection makes it reject.
   */
  readonly create: () => TE.TaskEither<E, R>;
  /**
   * Destroys a resource. The pool destroys every resource when it closes, and
   * idle and invalid ones before that. Every failure is recorded, and the
   * first fails the pool's release once all the others are destroyed.
   *
   * The release waits up to `destroyTimeoutMillis` for destroys still
   * running. A create that outlives `createTimeoutMillis` and is still
   * running when the pool closes has its resource destroyed when it
   * arrives, after the release; only `log` hears if that fails.
   */
  readonly destroy: (resource: R) => TE.TaskEither<E, void>;
  /**
   * Checks a free resource before it's handed out. On `false`, a Left, a
   * throw or a rejection, the pool destroys it and tries another.
   */
  readonly validate?: (resource: R) => TE.TaskEither<E, boolean>;
  /**
   * Whether a failed create fails the acquire waiting for it at once (`true`,
   * the default here) or is retried every `createRetryIntervalMillis` until
   * the acquire times out (`false`, tarn's default).
   */
  readonly propagateCreateError?: boolean;
}

/**
 * Takes a resource from a pool: a Bracket that acquires one when it runs and
 * gives it back when its `use` ends, however it ends.
 *
 * @category model
 * @since 1.0.0
 */
export type Acquire<E, R> = () => B.Bracket<E, R>;

/** One run of the pool: the tarn pool and what went wrong in it. */
interface State<R, E> {
  readonly tarn: Pool<Box<R>>;
  readonly max: number;
  readonly destroyTimeoutMillis: number;
  closed: boolean;
  /** destroys still running, by resource, but for those tarn gave up on */
  readonly destroying: Map<Box<R>, Promise<void>>;
  /** the last create that failed, unless one has succeeded since */
  lastCreateFailure: Failure<E> | undefined;
  /** the first destroy that failed */
  destroyFailure: Failure<E | Error> | undefined;
  /** records a destroy that failed, and tells log */
  readonly recordDestroyFailure: (failure: Failure<E | Error>) => void;
}

/**
 * The longest a timer can wait. Node, and browsers, run a longer one after
 * 1 ms, so a timeout of `Infinity` would expire at once.
 */
const longestTimer = 2 ** 31 - 1;

/** the options tarn sets timers with; idleTimeoutMillis it only compares */
const timerOptions = [
  "acquireTimeoutMillis",
  "createTimeoutMillis",
  "destroyTimeoutMillis",
  "reapIntervalMillis",
  "createRetryIntervalMillis",
] as const;

const open = <R, E>(
  options: WithPoolOptions<R, E>,
): TE.TaskEither<Error, State<R, E>> =>
  TE.fromIOEither(IOE.tryCatch(() => createState(options), E.toError));

function createState<R, E>({
  create,
  destroy,
  validate,
  propagateCreateError = true,
  log,
  ...options
}: WithPoolOptions<R, E>): State<R, E> {
  for (const name of timerOptions) {
    const ms = options[name];
    if (ms !== undefined && ms > longestTimer) {
      throw new Error(
        `fp-ts-pool: ${name} can be at most ${String(longestTimer)} ms, the longest a timer can wait, not ${String(ms)}`,
      );
    }
  }

  // A log that throws mustn't break the pool: tarn calls it inside its
  // promise chains, where a throw leaves a resource in use and the pool
  // unable to close
  const tell =
    log === undefined
      ? undefined
      : (message: string) => {
          try {
            log(message);
          } catch {
            // nothing to tell it with
          }
        };

  const recordDestroyFailure = (failure: Failure<E | Error>) => {
    state.destroyFailure ??= failure;
    tell?.(`fp-ts-pool: destroy failed: ${describe(reason(failure))}`);
  };

  const tarn = new Pool<Box<R>>({
    ...options,
    log: tell,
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
    // be unhandled. Failures are recorded and reported when the pool closes,
    // which waits for the destroys still running.
    destroy: (resource) => {
      const destroying = attempt(() => destroy(resource.value)).then(
        (outcome) => {
          state.destroying.delete(resource);
          if (outcome._tag !== "Right") {
            recordDestroyFailure(outcome);
          }
        },
      );
      state.destroying.set(resource, destroying);
      return destroying;
    },
    validate: validate === undefined ? undefined : validator(validate),
  });

  // tarn starts reaping when a validation succeeds, even while it closes,
  // after it stopped reaping. The interval then destroys free resources a
  // second time while tarn destroys them, and keeps Node alive until its
  // next tick. Once the pool closes, nothing needs reaping
  const startReaping = tarn._startReaping.bind(tarn);
  tarn._startReaping = () => {
    if (!state.closed) {
      startReaping();
    }
  };

  // a destroy that outlives destroyTimeoutMillis is abandoned by tarn, which
  // reports it here and nowhere else
  tarn.on("destroyFail", (_, resource, error) => {
    state.destroying.delete(resource);
    recordDestroyFailure(
      left(new Error("fp-ts-pool: destroy timed out", { cause: error })),
    );
  });

  const state: State<R, E> = {
    tarn,
    max: options.max,
    // tarn's default, which it keeps to itself
    destroyTimeoutMillis: options.destroyTimeoutMillis ?? 5000,
    closed: false,
    destroying: new Map(),
    lastCreateFailure: undefined,
    destroyFailure: undefined,
    recordDestroyFailure,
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

// lib builds without DOM or Node types; every host tarn runs on has these
declare function setTimeout(callback: () => void, ms: number): unknown;
declare function clearTimeout(timer: unknown): void;

/**
 * Waits for the destroys still running once tarn has closed, at most
 * `destroyTimeoutMillis`, as tarn does for its own. tarn destroys a resource
 * whose create outlived `createTimeoutMillis` when it arrives, and doesn't
 * wait for that.
 */
function settleDestroys<R, E>(state: State<R, E>): Promise<void> {
  if (state.destroying.size === 0) {
    return Promise.resolve();
  }

  let timer: unknown;
  const deadline = new Promise<"late">((resolve) => {
    timer = setTimeout(() => {
      resolve("late");
    }, state.destroyTimeoutMillis);
  });

  const wait = (): Promise<void> =>
    Promise.race([Promise.all(state.destroying.values()), deadline]).then(
      (settled) => {
        if (settled === "late") {
          state.destroying.forEach(() => {
            state.recordDestroyFailure(
              left(new Error("fp-ts-pool: destroy timed out")),
            );
          });
          state.destroying.clear();
        }
        // a resource can arrive, and start being destroyed, meanwhile
        return state.destroying.size === 0 ? undefined : wait();
      },
    );

  return wait().finally(() => {
    clearTimeout(timer);
  });
}

const close =
  <R, E>(state: State<R, E>): TE.TaskEither<E | Error, void> =>
  () => {
    state.closed = true;

    return state.tarn
      .destroy()
      .then(() => settleDestroys(state))
      .then(() => {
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
  () => {
    // a box is in use until it comes back, so tarn always finds it. Not
    // TE.fromIO, which waits a microtask first, on every release
    state.tarn.release(resource);
    return released;
  };

const released: Promise<E.Either<never, void>> = Promise.resolve(
  E.right(undefined),
);

const acquirer = <R, E>(state: State<R, E>): Acquire<E | Error, R> => {
  const boxed = B.Bracket(acquireBox(state), releaseBox(state));
  // unboxes as it calls use, rather than with B.map, which adds a step to
  // every acquire; the release still gets the box
  const bracket: B.Bracket<E | Error, R> = (use) =>
    boxed((resource) => use(resource.value));

  return () => bracket;
};

/**
 * A pool as a Bracket. Running it creates a tarn pool, its resource is the
 * function that acquires from that pool, and releasing it destroys the pool
 * and every resource in it. It combines with other brackets, so a program
 * can open two pools, or a pool and a cache, in one `sequenceT`.
 *
 * Errors join: `E` from `create`, `destroy` and `validate`, and `Error` from
 * the pool itself, for invalid options and timeouts.
 *
 * @example
 * import { Bracket as B } from 'fp-ts-bracket'
 * import * as E from 'fp-ts/Either'
 * import { pipe } from 'fp-ts/function'
 * import * as TE from 'fp-ts/TaskEither'
 * import { pool } from 'fp-ts-pool'
 *
 * const log: Array<string> = []
 * let connections = 0
 *
 * const database = pool({
 *   create: () =>
 *     TE.fromIO(() => {
 *       connections += 1
 *       log.push(`connect ${connections}`)
 *       return { id: connections, query: (sql: string) => TE.right(`${sql} on ${connections}`) }
 *     }),
 *   destroy: (connection) =>
 *     TE.fromIO(() => {
 *       log.push(`disconnect ${connection.id}`)
 *     }),
 *   min: 0,
 *   max: 2,
 * })
 *
 * const program = pipe(
 *   database,
 *   B.use((acquire) =>
 *     pipe(
 *       acquire(),
 *       B.use((connection) => connection.query('select 1')),
 *     ),
 *   ),
 * )
 *
 * void program().then((result) => {
 *   assert.deepStrictEqual(result, E.right('select 1 on 1'))
 *   assert.deepStrictEqual(log, ['connect 1', 'disconnect 1'])
 * })
 *
 * @category constructors
 * @since 1.0.0
 */
export const pool = <R, E = Error>(
  options: WithPoolOptions<R, E>,
): B.Bracket<E | Error, Acquire<E | Error, R>> =>
  pipe(
    B.Bracket<E | Error, State<R, E>>(open(options), close),
    B.map(acquirer),
  );

/**
 * Runs `fn` with a pool: creates the pool, hands `fn` the function that
 * acquires from it, and destroys the pool and every resource in it once the
 * TaskEither `fn` returns settles. The same as `pipe(pool(options), B.use(fn))`.
 *
 * `fn` may fail with its own error type, which joins the pool's.
 *
 * @example
 * import { Bracket as B } from 'fp-ts-bracket'
 * import * as A from 'fp-ts/Array'
 * import * as E from 'fp-ts/Either'
 * import { pipe } from 'fp-ts/function'
 * import * as TE from 'fp-ts/TaskEither'
 * import { withPool } from 'fp-ts-pool'
 *
 * let created = 0
 *
 * const withNumbers = withPool({
 *   create: () => TE.fromIO(() => (created += 1)),
 *   destroy: () => TE.right(undefined),
 *   min: 0,
 *   max: 2,
 * })
 *
 * // five jobs share at most two resources
 * const program = withNumbers((acquire) =>
 *   pipe(
 *     [1, 2, 3, 4, 5],
 *     A.traverse(TE.ApplicativePar)((job) =>
 *       pipe(
 *         acquire(),
 *         B.use((n) => TE.right(job * 10 + n)),
 *       ),
 *     ),
 *   ),
 * )
 *
 * void program().then((result) => {
 *   assert.strictEqual(E.isRight(result), true)
 *   assert.strictEqual(created <= 2, true)
 * })
 *
 * @category utils
 * @since 0.1.0
 */
export function withPool<R, E = Error>(
  options: WithPoolOptions<R, E>,
): <T, E2 = Error>(
  fn: (acquire: Acquire<E | Error, R>) => TE.TaskEither<E2, T>,
) => TE.TaskEither<E | Error | E2, T> {
  const bracket = pool(options);

  return <T, E2 = Error>(
    fn: (acquire: Acquire<E | Error, R>) => TE.TaskEither<E2, T>,
  ): TE.TaskEither<E | Error | E2, T> => pipe(bracket, B.use(fn));
}

/**
 * The function `withPool` returns.
 *
 * @category model
 * @since 0.1.1
 */
export type WithPool<R, E = Error> = ReturnType<typeof withPool<R, E>>;
