/**
 * A pool of resources for fp-ts, built on
 * [fp-ts-bracket](https://github.com/velocityzen/fp-ts-bracket). You
 * describe a resource as a Bracket, as you would without a pool. The pool
 * acquires one when a caller needs it and none is free, lends each to one
 * caller at a time, and releases them all when it closes. A loan is a
 * Bracket, so the resource comes back however its `use` ends, and so is the
 * pool, so it combines with other brackets.
 *
 * A pool lives for one run of its TaskEither: each run starts with no
 * resources and releases every one once `fn` settles. Run it once, around
 * the program, rather than once per request.
 *
 * @since 0.1.0
 */
import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import type * as TE from "fp-ts/lib/TaskEither.js";
import { attempt, type Failure, type Outcome, rethrow } from "./internal.js";

// lib builds without DOM or Node types; every host has these
declare function setTimeout(callback: () => void, ms: number): unknown;
declare function clearTimeout(timer: unknown): void;
declare const performance: { readonly now: () => number };

// -------------------------------------------------------------------------
// options

/**
 * How long each step may take, in milliseconds; `Infinity` is no limit.
 *
 * A TaskEither can't be stopped, so a step that runs out of time is
 * abandoned rather than cancelled: it stops counting towards `max`, the pool
 * no longer waits for it when it closes, and whatever it holds is released
 * when it ends. Nothing hears how that release goes.
 *
 * A pool sets one timer for each timeout, for whatever is due first, and
 * reads the time with `performance.now()`: fake timers in tests must fake
 * `performance` too, as Vitest's and Jest's do by default.
 *
 * @category model
 * @since 2.0.0
 */
export interface Timeouts {
  /**
   * How long an acquire waits for a resource, 30 s by default. The
   * resource's own acquire gets as long: one that takes longer is abandoned,
   * and its resource released as soon as it arrives.
   */
  readonly acquire?: number;
  /**
   * How long a caller may use a resource, with no limit by default. Past it,
   * the caller's TaskEither fails with `UseTimeout` at once, and the use is
   * abandoned: its resource is released when the use ends, never reused.
   */
  readonly use?: number;
  /**
   * How long a resource's release may take when the pool closes, 5 s by
   * default. Past it, the pool stops waiting and fails with
   * `ReleaseTimeout`.
   */
  readonly release?: number;
}

/**
 * How many resources the pool may hold, and how long each step may take.
 *
 * @category model
 * @since 2.0.0
 */
export interface PoolOptions {
  /**
   * The most resources that may exist at once, counting those being
   * acquired, lent, free or released: a whole number, at least 1.
   */
  readonly max: number;
  readonly timeout?: Timeouts;
}

const defaults = { acquire: 30_000, use: Infinity, release: 5_000 } as const;

type Step = keyof typeof defaults;

const steps: ReadonlyArray<Step> = ["acquire", "use", "release"];

function isStep(key: string): key is Step {
  return Object.hasOwn(defaults, key);
}

/**
 * The longest a timer can wait. Node, and browsers, run a longer one after
 * 1 ms, so only `Infinity`, which sets no timer, may be longer.
 */
const longestTimer = 2 ** 31 - 1;

/** An option's value in a message: a primitive as it is, else its type. */
function shown(value: unknown): string {
  if (typeof value === "function") {
    return "a function";
  }
  return typeof value === "object" && value !== null
    ? "an object"
    : String(value);
}

/** The options, checked, with the default for each timeout not given. */
interface Parsed {
  readonly max: number;
  readonly timeout: Readonly<Record<Step, number>>;
}

/**
 * Reads each option once and checks it, so that the pool uses what was
 * checked: the options, or what's wrong with the arguments.
 */
function parse(resource: unknown, options: unknown): Parsed | string {
  if (typeof resource !== "function") {
    return "the resource must be a Bracket";
  }
  if (typeof options !== "object" || options === null) {
    return "the options must be an object";
  }

  const { max, timeout = {}, ...rest } = options as Record<string, unknown>;
  const unknown = Object.keys(rest).at(0);
  if (unknown !== undefined) {
    return `unknown option ${unknown}`;
  }
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1) {
    return `max must be a whole number, at least 1, not ${shown(max)}`;
  }
  if (typeof timeout !== "object" || timeout === null) {
    return "timeout must be an object";
  }

  const unknownStep = Object.keys(timeout).find((key) => !isStep(key));
  if (unknownStep !== undefined) {
    return `unknown timeout ${unknownStep}`;
  }
  const parsed: Record<Step, number> = { ...defaults };
  for (const step of steps) {
    const ms = (timeout as Partial<Record<Step, unknown>>)[step];
    if (ms === undefined) {
      continue;
    }
    if (
      typeof ms !== "number" ||
      !(ms >= 0 && (ms <= longestTimer || ms === Infinity))
    ) {
      return `timeout.${step} must be from 0 to ${String(longestTimer)} ms, or Infinity, not ${shown(ms)}`;
    }
    parsed[step] = ms;
  }

  return { max, timeout: parsed };
}

// -------------------------------------------------------------------------
// errors

/**
 * An acquire waited `timeout` ms without getting a resource, while `inUse`
 * of the pool's `max` were lent out.
 *
 * @category errors
 * @since 2.0.0
 */
export interface AcquireTimeout {
  readonly _tag: "AcquireTimeout";
  readonly timeout: number;
  readonly inUse: number;
  readonly max: number;
}

/**
 * A use ran past `timeout` ms. Its resource is released when it ends.
 *
 * @category errors
 * @since 2.0.0
 */
export interface UseTimeout {
  readonly _tag: "UseTimeout";
  readonly timeout: number;
}

/**
 * A release ran past `timeout` ms while the pool closed.
 *
 * @category errors
 * @since 2.0.0
 */
export interface ReleaseTimeout {
  readonly _tag: "ReleaseTimeout";
  readonly timeout: number;
}

/**
 * An acquire came after the pool closed, or was still waiting when it did.
 *
 * @category errors
 * @since 2.0.0
 */
export interface PoolClosed {
  readonly _tag: "PoolClosed";
}

/**
 * `pool` was given something it can't use, as `message` says. It's a Left
 * when the TaskEither runs, not a throw.
 *
 * @category errors
 * @since 2.0.0
 */
export interface InvalidPoolOptions {
  readonly _tag: "InvalidPoolOptions";
  readonly message: string;
}

/**
 * What the pool itself fails with. It joins the error type of the resource,
 * and of the functions you give `B.use`.
 *
 * @category errors
 * @since 2.0.0
 */
export type PoolError =
  | AcquireTimeout
  | UseTimeout
  | ReleaseTimeout
  | PoolClosed
  | InvalidPoolOptions;

const poolErrors: ReadonlySet<unknown> = new Set<PoolError["_tag"]>([
  "AcquireTimeout",
  "UseTimeout",
  "ReleaseTimeout",
  "PoolClosed",
  "InvalidPoolOptions",
]);

/**
 * Whether `error` is one of the pool's own, by its `_tag`, to tell them from
 * the errors of your resources and functions.
 *
 * @example
 * import * as E from 'fp-ts/Either'
 * import * as TE from 'fp-ts/TaskEither'
 * import { Bracket as B } from 'fp-ts-bracket'
 * import { isPoolError, withPool } from 'fp-ts-pool'
 *
 * const program = withPool(B.of(1), { max: 1 })(() => TE.left(new Error('boom')))
 *
 * void program().then((result) => {
 *   assert.ok(E.isLeft(result))
 *   assert.strictEqual(isPoolError(result.left), false)
 * })
 *
 * @category refinements
 * @since 2.0.0
 */
export const isPoolError = (error: unknown): error is PoolError =>
  typeof error === "object" &&
  error !== null &&
  poolErrors.has((error as { readonly _tag?: unknown })._tag);

const closed: E.Either<PoolClosed, never> = E.left({ _tag: "PoolClosed" });

// -------------------------------------------------------------------------
// state

/** A resource the pool holds, by running its bracket until it retires it. */
interface Resource<E, R> {
  readonly value: R;
  /** ends the bracket's use, so that it releases the resource */
  readonly retire: () => void;
  /** hears how the bracket ended, once retired */
  released: (outcome: Outcome<E, void>) => void;
}

/**
 * Something that times out. Everything in one list waits as long, and joins
 * it as it starts, so the oldest times out first: one timer, set for the
 * oldest, serves the whole list.
 */
interface Timed {
  /** when it times out, by `performance.now()` */
  readonly deadline: number;
  readonly expire: () => void;
  older: Timed | undefined;
  newer: Timed | undefined;
}

/** What waits for one timeout, oldest first, and the timer for it. */
interface Deadlines {
  readonly timeout: number;
  oldest: Timed | undefined;
  newest: Timed | undefined;
  /**
   * set for the oldest, or for one that has since left: it then finds the
   * oldest, and is set again
   */
  timer: unknown;
}

/** An acquire waiting for a resource. */
interface Waiter<E, R> extends Timed {
  readonly resolve: (taken: E.Either<E | PoolError, Resource<E, R>>) => void;
  readonly reject: (defect: unknown) => void;
  next: Waiter<E, R> | undefined;
}

/** One run of a pool. */
interface State<E, R> {
  readonly resource: B.Bracket<E, R>;
  readonly max: number;
  closing: boolean;
  /** free resources; the last one back goes out first */
  readonly free: Array<Resource<E, R>>;
  /** waiting acquires, oldest first */
  first: Waiter<E, R> | undefined;
  last: Waiter<E, R> | undefined;
  waiting: number;
  /** waiting acquires and the resources' acquires, which time out alike */
  readonly acquires: Deadlines;
  readonly uses: Deadlines;
  /** releases as the pool closes */
  readonly releases: Deadlines;
  /** resources being acquired, but for those abandoned */
  creating: number;
  /** resources free or lent, but for those whose use was abandoned */
  live: number;
  /** resources being released as the pool closes */
  releasing: number;
  /** the first release that failed */
  failure: Failure<E | PoolError> | undefined;
  /** resolves close once nothing counts towards max */
  drained: (() => void) | undefined;
}

function ignore(): void {
  // nothing to do
}

// -------------------------------------------------------------------------
// timeouts

function deadlines(timeout: number): Deadlines {
  return {
    timeout,
    oldest: undefined,
    newest: undefined,
    timer: undefined,
  };
}

/** `list.timeout` from now; with no timeout, there's no need to look. */
function due(list: Deadlines): number {
  return list.timeout === Infinity
    ? Infinity
    : performance.now() + list.timeout;
}

/** A deadline `list.timeout` from now, which calls `expire` if it passes. */
function deadline(list: Deadlines, expire: () => void): Timed {
  return {
    deadline: due(list),
    expire,
    older: undefined,
    newer: undefined,
  };
}

/** Starts waiting for `timed`'s deadline, unless the list never times out. */
function track(list: Deadlines, timed: Timed): void {
  if (list.timeout === Infinity) {
    return;
  }

  if (list.newest === undefined) {
    list.oldest = timed;
  } else {
    list.newest.newer = timed;
    timed.older = list.newest;
  }

  list.newest = timed;
  // with no timer set, the list was empty, and `timed` is the oldest
  if (list.timer === undefined) {
    list.timer = setTimeout(() => {
      fire(list);
    }, list.timeout);
  }
}

/** Stops waiting for `timed`'s deadline, if the list still waits for it. */
function untrack(list: Deadlines, timed: Timed): void {
  const { older, newer } = timed;
  if (list.oldest === timed) {
    list.oldest = newer;
  } else if (older === undefined) {
    // not in the list: it never times out, or it has left
    return;
  } else {
    older.newer = newer;
  }

  if (newer === undefined) {
    list.newest = older;
  } else {
    newer.older = older;
  }

  timed.older = undefined;
  timed.newer = undefined;
}

/**
 * Expires everything past its deadline, oldest first, and sets the timer
 * for the next. Only what was there when the timer fired expires: what
 * starts meanwhile waits for the next timer, even with a timeout of 0.
 */
function fire(list: Deadlines): void {
  const now = performance.now();
  const last = list.newest;
  let timed = list.oldest;
  // list.timer still names the timer that fired, so that what an expiry
  // starts sets no timer of its own: the one set below serves it
  while (timed !== undefined && timed.deadline <= now) {
    untrack(list, timed);
    timed.expire();
    timed = timed === last ? undefined : list.oldest;
  }

  const next = list.oldest;
  list.timer =
    next === undefined
      ? undefined
      : setTimeout(() => {
          fire(list);
        }, next.deadline - now);
}

function stop(list: Deadlines): void {
  clearTimeout(list.timer);
  list.timer = undefined;
}

// -------------------------------------------------------------------------
// waiting acquires

function enqueue<E, R>(state: State<E, R>, waiter: Waiter<E, R>): void {
  if (state.last === undefined) {
    state.first = waiter;
  } else {
    state.last.next = waiter;
  }
  state.last = waiter;
  state.waiting += 1;
}

/** Takes the oldest waiting acquire off the queue. */
function shift<E, R>(state: State<E, R>): Waiter<E, R> | undefined {
  const waiter = state.first;
  if (waiter !== undefined) {
    state.first = waiter.next;
    if (state.first === undefined) {
      state.last = undefined;
    }
    state.waiting -= 1;
    untrack(state.acquires, waiter);
  }
  return waiter;
}

// -------------------------------------------------------------------------
// resources

/** Lets close end once nothing counts towards `max`. */
function settle<E, R>(state: State<E, R>): void {
  const { drained } = state;
  if (
    drained !== undefined &&
    state.creating + state.live + state.releasing === 0
  ) {
    state.drained = undefined;
    // nothing is left to time out
    stop(state.acquires);
    stop(state.uses);
    stop(state.releases);
    drained();
  }
}

/** Starts acquiring resources for the acquires waiting, up to `max`. */
function grow<E, R>(state: State<E, R>): void {
  while (
    state.waiting > state.creating &&
    state.creating + state.live + state.releasing < state.max
  ) {
    create(state);
  }
}

/**
 * Runs the resource's bracket with a `use` that hands the resource to the
 * pool and only ends when the pool retires it.
 */
function create<E, R>(state: State<E, R>): void {
  let resource: Resource<E, R> | undefined;
  /** the pool no longer waits for it: what arrives is released at once */
  let abandoned = false;
  let held: Promise<E.Either<E, void>> | undefined;

  state.creating += 1;
  const timed = deadline(state.acquires, () => {
    abandoned = true;
    state.creating -= 1;
    grow(state);
    settle(state);
  });
  track(state.acquires, timed);

  // a bracket that calls use again gets nothing more from the pool: it waits
  // with the first call, so it releases only once the pool retires it
  const hold =
    (value: R): TE.TaskEither<E, void> =>
    () =>
      (held ??= new Promise((resolve) => {
        resource = {
          value,
          retire: () => {
            resolve(E.right(undefined));
          },
          released: ignore,
        };
        if (abandoned) {
          resource.retire();
          return;
        }

        untrack(state.acquires, timed);
        state.creating -= 1;
        state.live += 1;
        deliver(state, resource);
      }));

  void attempt(() => state.resource(hold), "the resource's bracket").then(
    (outcome) => {
      if (resource !== undefined) {
        resource.released(outcome);
        return;
      }
      if (abandoned) {
        return;
      }

      // the acquire failed: the oldest acquire waiting hears of it, and a use
      // the bracket calls later is released at once
      abandoned = true;
      untrack(state.acquires, timed);
      state.creating -= 1;
      const waiter = shift(state);
      if (waiter !== undefined) {
        if (outcome._tag === "Left") {
          waiter.resolve(outcome);
        } else {
          waiter.reject(
            outcome._tag === "Defect"
              ? outcome.defect
              : new Error(
                  "fp-ts-pool: the resource's bracket never called use",
                ),
          );
        }
      }
      grow(state);
      settle(state);
    },
  );
}

/** Hands a resource to the oldest acquire waiting, or frees it. */
function deliver<E, R>(state: State<E, R>, resource: Resource<E, R>): void {
  if (state.closing) {
    release(state, resource);
    return;
  }

  const waiter = shift(state);
  if (waiter === undefined) {
    state.free.push(resource);
  } else {
    waiter.resolve(E.right(resource));
  }
}

/** Releases a resource as the pool closes, and waits up to the timeout. */
function release<E, R>(state: State<E, R>, resource: Resource<E, R>): void {
  const { releases } = state;
  const done = (failure: Failure<E | PoolError> | undefined) => {
    resource.released = ignore;
    state.releasing -= 1;
    state.failure ??= failure;
    settle(state);
  };
  const timed = deadline(releases, () => {
    done({
      _tag: "Left",
      left: { _tag: "ReleaseTimeout", timeout: releases.timeout },
    });
  });

  state.live -= 1;
  state.releasing += 1;
  track(releases, timed);
  resource.released = (outcome) => {
    untrack(releases, timed);
    done(outcome._tag === "Right" ? undefined : outcome);
  };
  resource.retire();
}

// -------------------------------------------------------------------------
// loans

/** Waits for a resource; there's none free. */
function wait<E, R>(
  state: State<E, R>,
): Promise<E.Either<E | PoolError, Resource<E, R>>> {
  if (state.closing) {
    return Promise.resolve(closed);
  }

  return new Promise((resolve, reject) => {
    const { acquires } = state;
    const waiter: Waiter<E, R> = {
      deadline: due(acquires),
      expire: () => {
        // the oldest acquire times out first, so this one is at the front
        shift(state);
        resolve(
          E.left({
            _tag: "AcquireTimeout",
            timeout: acquires.timeout,
            inUse: state.live,
            max: state.max,
          }),
        );
      },
      older: undefined,
      newer: undefined,
      resolve,
      reject,
      next: undefined,
    };
    enqueue(state, waiter);
    track(acquires, waiter);
    grow(state);
  });
}

/** Runs `use` with a resource, and gives the resource back once it ends. */
function lend<E, R, T>(
  state: State<E, R>,
  resource: Resource<E, R>,
  use: (resource: R) => TE.TaskEither<E | PoolError, T>,
): Promise<E.Either<E | PoolError, T>> {
  let used: Promise<E.Either<E | PoolError, T>>;
  try {
    // a promise settles once, whatever the task returned
    used = Promise.resolve(use(resource.value)());
  } catch (defect) {
    used = Promise.resolve().then(() => {
      throw defect;
    });
  }

  const { uses } = state;
  if (uses.timeout === Infinity) {
    return used.then(
      (result) => {
        deliver(state, resource);
        return result;
      },
      (defect: unknown) => {
        deliver(state, resource);
        throw defect;
      },
    );
  }

  return new Promise((resolve, reject) => {
    let late = false;
    const timed = deadline(uses, () => {
      late = true;
      state.live -= 1;
      grow(state);
      settle(state);
      resolve(E.left({ _tag: "UseTimeout", timeout: uses.timeout }));
    });
    track(uses, timed);

    // once a use timed out, its resource is released, not lent again
    const back = (): boolean => {
      if (late) {
        resource.retire();
        return false;
      }
      untrack(uses, timed);
      deliver(state, resource);
      return true;
    };
    used.then(
      (result) => {
        if (back()) {
          resolve(result);
        }
      },
      (defect: unknown) => {
        if (back()) {
          // a defect passes through as it is, whatever it is
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          reject(defect);
        }
      },
    );
  });
}

/**
 * Takes a resource from a pool: a Bracket that acquires one when it runs and
 * gives it back when its `use` ends, however it ends.
 *
 * @category model
 * @since 1.0.0
 */
export type Acquire<E, R> = () => B.Bracket<E, R>;

function lender<E, R>(state: State<E, R>): Acquire<E | PoolError, R> {
  function loan<T>(
    use: (resource: R) => TE.TaskEither<E | PoolError, T>,
  ): TE.TaskEither<E | PoolError, T> {
    return () => {
      // nothing is free while the pool closes
      const resource = state.free.pop();
      return resource === undefined
        ? wait(state).then((taken) =>
            E.isLeft(taken) ? taken : lend(state, taken.right, use),
          )
        : lend(state, resource, use);
    };
  }

  return () => loan;
}

// -------------------------------------------------------------------------
// the pool

function open<E, R>(
  resource: B.Bracket<E, R>,
  options: PoolOptions,
): TE.TaskEither<PoolError, State<E, R>> {
  return () => {
    const parsed = parse(resource, options);
    if (typeof parsed === "string") {
      return Promise.resolve(
        E.left({ _tag: "InvalidPoolOptions", message: parsed }),
      );
    }

    const { max, timeout } = parsed;
    return Promise.resolve(
      E.right({
        resource,
        max,
        closing: false,
        free: [],
        first: undefined,
        last: undefined,
        waiting: 0,
        acquires: deadlines(timeout.acquire),
        uses: deadlines(timeout.use),
        releases: deadlines(timeout.release),
        creating: 0,
        live: 0,
        releasing: 0,
        failure: undefined,
        drained: undefined,
      }),
    );
  };
}

/**
 * Turns away new acquires, fails those waiting, releases every resource as
 * it comes back, and fails with the first release that failed.
 */
function close<E, R>(state: State<E, R>): TE.TaskEither<E | PoolError, void> {
  return async () => {
    state.closing = true;

    for (
      let waiter = shift(state);
      waiter !== undefined;
      waiter = shift(state)
    ) {
      waiter.resolve(closed);
    }

    for (const resource of state.free.splice(0)) {
      release(state, resource);
    }

    await new Promise<void>((resolve) => {
      state.drained = resolve;
      settle(state);
    });

    return rethrow<E | PoolError, undefined>(
      state.failure ?? E.right(undefined),
    );
  };
}

/**
 * A pool of `resource`s, as a Bracket. Running it opens the pool, its
 * resource is the function that acquires from the pool, and releasing it
 * closes the pool and releases every resource in it. It combines with other
 * brackets, so a program can open two pools, or a pool and a cache, in one
 * `sequenceT`.
 *
 * Errors join: `E` from the resource's bracket, and `PoolError` from the
 * pool itself.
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
 * const connection = B.Bracket(
 *   TE.fromIO(() => {
 *     const id = (connections += 1)
 *     log.push(`connect ${id}`)
 *     return { id, query: (sql: string) => TE.right(`${sql} on ${id}`) }
 *   }),
 *   (c) =>
 *     TE.fromIO(() => {
 *       log.push(`disconnect ${c.id}`)
 *     }),
 * )
 *
 * const program = pipe(
 *   pool(connection, { max: 2, timeout: { acquire: 5_000 } }),
 *   B.use((acquire) =>
 *     pipe(
 *       acquire(),
 *       B.use((c) => c.query('select 1')),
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
export const pool = <E, R>(
  resource: B.Bracket<E, R>,
  options: PoolOptions,
): B.Bracket<E | PoolError, Acquire<E | PoolError, R>> =>
  pipe(
    B.Bracket<E | PoolError, State<E, R>>(open(resource, options), close),
    B.map(lender),
  );

/**
 * Runs `fn` with a pool: opens the pool, hands `fn` the function that
 * acquires from it, and closes the pool, releasing every resource in it,
 * once the TaskEither `fn` returns settles. The same as
 * `pipe(pool(resource, options), B.use(fn))`.
 *
 * `fn` may fail with its own error type, which joins the pool's. With only
 * the result type given, as in `withDb<number>(fn)`, `fn` may fail with the
 * pool's errors.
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
 * const withNumbers = withPool(
 *   B.Bracket(TE.fromIO(() => (created += 1)), () => TE.right(undefined)),
 *   { max: 2 },
 * )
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
export function withPool<E, R>(
  resource: B.Bracket<E, R>,
  options: PoolOptions,
): <T, E2 = E | PoolError>(
  fn: (acquire: Acquire<E | PoolError, R>) => TE.TaskEither<E2, T>,
) => TE.TaskEither<E | PoolError | E2, T> {
  const bracket = pool(resource, options);

  return <T, E2 = E | PoolError>(
    fn: (acquire: Acquire<E | PoolError, R>) => TE.TaskEither<E2, T>,
  ): TE.TaskEither<E | PoolError | E2, T> => pipe(bracket, B.use(fn));
}

/**
 * The function `withPool` returns.
 *
 * @category model
 * @since 0.1.1
 */
export type WithPool<E, R> = ReturnType<typeof withPool<E, R>>;
