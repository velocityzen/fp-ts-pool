import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import * as TE from "fp-ts/lib/TaskEither.js";

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Numbered resources that record what happens to them, with state per call
 * so tests can't leak into each other. The log has `acquire <n>` and
 * `release <n>`; `live` is how many are acquired and not yet released.
 */
export function createResources() {
  const log: Array<string> = [];
  let created = 0;
  let live = 0;

  const resource: B.Bracket<never, number> = B.Bracket(
    TE.fromIO(() => {
      created += 1;
      live += 1;
      log.push(`acquire ${String(created)}`);
      return created;
    }),
    (n) =>
      TE.fromIO(() => {
        live -= 1;
        log.push(`release ${String(n)}`);
      }),
  );

  return {
    log,
    resource,
    get created() {
      return created;
    },
    get live() {
      return live;
    },
  };
}

/** A promise and the functions that settle it. */
export interface Deferred<A> {
  readonly promise: Promise<A>;
  readonly resolve: (a: A) => void;
  readonly reject: (error: unknown) => void;
}

export const deferred = <A>(): Deferred<A> => Promise.withResolvers<A>();

/**
 * Resources whose acquires wait until the test settles them, one deferred
 * per call, in order. So do releases, unless `autoRelease` is set.
 */
export function controlledResources<E = never>({ autoRelease = false } = {}) {
  const acquires: Array<Deferred<E.Either<E, number>>> = [];
  const releases: Array<Deferred<E.Either<E, void>>> = [];
  const released: Array<number> = [];

  const resource: B.Bracket<E, number> = B.Bracket(
    () => {
      const call = deferred<E.Either<E, number>>();
      acquires.push(call);
      return call.promise;
    },
    (n) => () => {
      const call = deferred<E.Either<E, void>>();
      releases.push(call);
      if (autoRelease) {
        call.resolve(E.right(undefined));
      }
      return call.promise.then((result) => {
        released.push(n);
        return result;
      });
    },
  );

  return {
    resource,
    acquires,
    releases,
    released,
    /** settles acquire `i` with resource `n` */
    give: (i: number, n: number) => {
      acquires[i]?.resolve(E.right(n));
    },
    /** settles release `i` */
    done: (i: number) => {
      releases[i]?.resolve(E.right(undefined));
    },
  };
}

/** How many timers are running, so a test can check none are left behind. */
export const activeTimers = () =>
  process.getActiveResourcesInfo().filter((resource) => resource === "Timeout")
    .length;

/** Runs one job: takes a resource and uses it. */
export const job = <E, R, T>(
  acquire: () => B.Bracket<E, R>,
  use: (resource: R) => TE.TaskEither<E, T>,
): Promise<E.Either<E, T>> => B.use(use)(acquire())();

/** A use that holds its resource until `end` is called. */
export function holding<T>(value: T) {
  const held = deferred<undefined>();
  return {
    use: (): TE.TaskEither<never, T> => () =>
      held.promise.then(() => E.right(value)),
    end: () => {
      held.resolve(undefined);
    },
  };
}
