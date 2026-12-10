import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import type * as TE from "fp-ts/lib/TaskEither.js";
import { vi } from "vitest";
import type { Acquire, PoolOptions } from "../../lib/index.js";
import {
  type Chaos,
  describe,
  type Falsy,
  failure,
  isError,
  type Outcome,
  realTurn,
  resource,
  type ResourceKind,
  resourceKinds,
  type Shape,
  span,
  weighted,
} from "./support.js";

/**
 * A controlled world for the pool: every acquire and release of a resource,
 * and every job's use, waits until the state machine settles it, and time
 * moves only when the machine advances the fake clock. As each event
 * happens, the world checks it against the pool's rules, and after each step
 * `check` looks at the whole of it.
 *
 * The rules, as the README states them:
 *
 * - a resource is lent to one acquire at a time, of the run that acquired
 *   it: one that comes back, or arrives, goes to the acquire that has
 *   waited longest, or else on top of the free ones, and an acquire with
 *   none waiting before it takes the free one on top;
 * - at most `max` resources count at once: being acquired, free, lent or
 *   released as the pool closes, but for those abandoned;
 * - an acquire waits until a resource is lent to it, or fails with
 *   AcquireTimeout `timeout.acquire` ms after it asked, or PoolClosed;
 * - a resource's acquire that fails fails the acquire that has waited
 *   longest, at once; one that outlives `timeout.acquire` is abandoned, and
 *   its resource released as soon as it arrives;
 * - a use past `timeout.use` fails with UseTimeout at once, and its resource
 *   is released, never reused, once the use ends;
 * - the pool keeps no resource free while an acquire waits, and acquires
 *   another whenever more acquires wait than are being acquired, up to max;
 * - closing fails the acquires waiting, releases every resource as it comes
 *   back, waits for every release up to `timeout.release`, and ends with
 *   fn's defect, or the first release that failed, or fn's result;
 * - no timer is left once the pool has closed;
 * - runs side by side, of one pool or of pools of their own, each keep to
 *   their own resources, max and timeouts;
 * - a resource's bracket that calls use twice, or a use whose task returns
 *   no promise or calls back twice, changes none of this, and a bracket
 *   that ends with something other than an Either fails with a TypeError,
 *   as if it threw one.
 */

// ---------------------------------------------------------------------------
// the clock, with each run's context kept across timers

/** The run whose pool made a call, for runs of one pool at once. */
export const currentRun = new AsyncLocalStorage<number>();

interface Clock {
  readonly nextAsync: () => Promise<number>;
}

let clock: Clock | undefined;

/**
 * Fakes the clock until the returned function restores it. A timer's
 * callback runs in the context that set it, as a real timer's does, so that
 * the world can tell which run a call came from.
 */
export function fakeClock(): () => void {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    now: 0,
  });
  const fakeSetTimeout = globalThis.setTimeout;
  clock = (fakeSetTimeout as unknown as { readonly clock: Clock }).clock;
  globalThis.setTimeout = ((
    callback: (...args: Array<unknown>) => void,
    ms?: number,
    ...args: Array<unknown>
  ) =>
    fakeSetTimeout(
      AsyncResource.bind(callback),
      ms,
      ...args,
    )) as typeof setTimeout;

  return () => {
    globalThis.setTimeout = fakeSetTimeout;
    clock = undefined;
    vi.useRealTimers();
  };
}

/**
 * Moves the clock to the next timer and runs every timer due then, one at a
 * time with promises settling in between, as Node does.
 */
export async function nextTimer(): Promise<void> {
  await clock?.nextAsync();
  await vi.advanceTimersByTimeAsync(0);
}

/** Lets promises settle until the world hears of nothing new. */
export async function flush(world: World): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const before = world.events;
    await realTurn();
    await realTurn();
    if (world.events === before) {
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// setups

/** One pool: its options, and the resources its bracket makes. */
export interface PoolSetup {
  readonly max: number;
  /** the timeouts given to the pool; undefined for none at all */
  readonly timeout:
    | {
        readonly acquire: number | undefined;
        readonly use: number | undefined;
        readonly release: number | undefined;
      }
    | undefined;
  readonly kind: ResourceKind;
  readonly first: Falsy;
  /** the resource's bracket calls use a second time, as it waits */
  readonly useTwice: boolean;
}

const timeouts = gs.optional(gs.oneOf(span(1), gs.just(Infinity)));

/** How often the machine fails the calls it settles, for every run. */
export function drawChaos(tc: TestCase): Chaos {
  return tc.draw(gs.integers({ minValue: 0, maxValue: 3 }), "chaos") as Chaos;
}

export function drawPool(tc: TestCase): PoolSetup {
  const max = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }), "max");
  const timeout = tc.draw(gs.booleans(), "timeouts")
    ? {
        acquire: tc.draw(timeouts, "timeout.acquire") ?? undefined,
        use: tc.draw(timeouts, "timeout.use") ?? undefined,
        release: tc.draw(timeouts, "timeout.release") ?? undefined,
      }
    : undefined;
  const kind = tc.draw(gs.sampledFrom(resourceKinds), "resource");
  const first = tc.draw(
    gs.sampledFrom<Falsy>(["undefined", "null", "false", "NaN"]),
    "falsy",
  );
  const useTwice = tc.draw(
    gs.sampledFrom([false, false, false, true]),
    "bracket calls use twice",
  );
  return { max, timeout, kind, first, useTwice };
}

export function poolOptions(setup: PoolSetup): PoolOptions {
  const { max, timeout } = setup;
  return timeout === undefined ? { max } : { max, timeout };
}

/** A pool's max and timeouts, with the defaults filled in. */
interface Limits {
  readonly max: number;
  readonly acquire: number;
  readonly use: number;
  readonly release: number;
}

function limitsOf({ max, timeout }: PoolSetup): Limits {
  return {
    max,
    acquire: timeout?.acquire ?? 30_000,
    use: timeout?.use ?? Infinity,
    release: timeout?.release ?? 5_000,
  };
}

/**
 * How a call the machine settles ends, weighted by chaos. Only the
 * resource's bracket can end with something other than an Either: the pool
 * hands back whatever a use ends with.
 */
export const outcomes = (chaos: Chaos, kind?: Pending["kind"]) =>
  weighted<Outcome>(
    chaos,
    "right",
    kind === "acquire" || kind === "release"
      ? ["left", "throw", "reject", "not an Either"]
      : ["left", "throw", "reject"],
  );

/**
 * What the resource's acquire or release ends with, as a Left, for its
 * bracket to end with `value` instead. Told apart by identity, as a hostile
 * failure throws as instanceof looks at it.
 */
interface EndsWith {
  readonly value: unknown;
}

const endings = new WeakSet<object>();

/**
 * An end of `shape`. A hostile value would fail as the promise resolves with
 * it, looking for `then`, before the pool sees it: undefined stands in.
 */
function endsWith(shape: Shape, label: string): EndsWith {
  const ending = {
    value: shape === "hostile" ? undefined : failure(shape, label),
  };
  endings.add(ending);
  return ending;
}

const isEnding = (value: unknown): value is EndsWith =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  endings.has(value);

/** What the world expects of the defect the pool makes of such an end. */
const notEither = Symbol("a bracket that ended with something else");

// isError first: a hostile value throws as instanceof looks at it
const isNotEither = (value: unknown): boolean =>
  isError(value) &&
  value instanceof TypeError &&
  /^fp-ts-pool: the resource's bracket ended with (undefined|null|an? \w+), not an Either$/.test(
    value.message,
  );

/** How a job's use's task ends: as a task should, or not. */
export type Task = "promise" | "calls back twice" | "no promise";

/** A thenable that calls back twice as `promise` settles. */
function callsBackTwice<A>(promise: Promise<A>): Promise<A> {
  const thenable = {
    then: (ok: (a: A) => unknown, ko: (error: unknown) => unknown) =>
      promise.then(
        (a) => {
          ok(a);
          return ok(a);
        },
        (error: unknown) => {
          ko(error);
          return ko(error);
        },
      ),
  };
  return thenable as unknown as Promise<A>;
}

const isThenable = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { readonly then?: unknown }).then === "function";

// ---------------------------------------------------------------------------
// the model

/** How a call ended. */
type Ended =
  | { readonly tag: "right"; readonly value: unknown }
  | { readonly tag: "left"; readonly value: unknown }
  | { readonly tag: "defect"; readonly value: unknown };

const same = (a: Ended, b: Ended): boolean =>
  a.tag === b.tag &&
  (Object.is(a.value, b.value) ||
    (a.value === notEither && isNotEither(b.value)) ||
    (b.value === notEither && isNotEither(a.value)));

const show = (ended: Ended): string =>
  `${ended.tag === "defect" ? "a defect" : ended.tag === "left" ? "Left" : "Right"} ${describe(ended.value)}`;

/** A call the machine settles. */
export interface Pending {
  readonly kind: "acquire" | "release" | "use";
  readonly label: string;
  readonly settle: (outcome: Outcome, shape: Shape) => void;
}

/** One acquire of the resource's bracket. */
interface Create {
  readonly id: number;
  readonly startedAt: number;
  /** when the pool abandons it, unless it settles first */
  readonly deadline: number;
  settledAt: number | undefined;
}

interface Resource {
  readonly id: number;
  readonly value: unknown;
  /** its acquire was abandoned: the pool releases it at once */
  readonly orphan: boolean;
  holder: Loan | undefined;
  /** on the pool's stack of free resources */
  free: boolean;
  /** the step in which it last came back to the pool, or arrived */
  back: number;
  /** its use timed out: the pool releases it when the use ends */
  abandoned: boolean;
  release: Release | undefined;
}

interface Release {
  readonly seq: number;
  readonly resource: Resource;
  readonly startedAt: number;
  /** the pool waits for it: it's of a resource the pool still counted */
  readonly counted: boolean;
  ended:
    | { readonly at: number; readonly seq: number; readonly as: Ended }
    | undefined;
}

/** One acquire from the pool, inside a job. */
interface Loan {
  readonly id: number;
  readonly run: Run;
  readonly job: Job;
  readonly askedAt: number;
  readonly afterClose: boolean;
  state: "waiting" | "held" | "settled";
  /** the resource the pool handed it, which it gets once promises settle */
  promised: Resource | undefined;
  resource: Resource | undefined;
  gotAt: number;
  use: "none" | "running" | Ended;
  abandoned: boolean;
}

interface Job {
  readonly id: number;
  readonly run: Run;
  readonly late: boolean;
  readonly throws: Shape | null;
  readonly task: Task;
  readonly token: symbol;
  result: Ended | undefined;
}

interface Run {
  readonly id: number;
  readonly token: symbol;
  /** its pool's options and resources: its own, or shared with other runs */
  readonly setup: PoolSetup;
  readonly limits: Limits;
  acquire: Acquire<unknown, unknown> | undefined;
  readonly finish: PromiseWithResolvers<Ended>;
  /** fn has returned, so the pool closes */
  closing: boolean;
  /** what fn returned */
  fn: Ended | undefined;
  settled: Ended | undefined;
  readonly creates: Array<Create>;
  readonly resources: Map<unknown, Resource>;
  /** the pool's free resources, as the world expects them: the last back on top */
  readonly free: Array<Resource>;
  readonly loans: Array<Loan>;
  readonly releases: Array<Release>;
  /** acquire failures and the acquire each must reach */
  readonly owed: Array<{ readonly loan: Loan; readonly failure: Ended }>;
  /** every acquire failure that may reach an acquire */
  readonly routable: Array<Ended>;
}

/** The `_tag` of a pool error, without trusting a value that may throw. */
function poolTag(value: unknown): string | undefined {
  try {
    if (typeof value !== "object" || value === null) {
      return undefined;
    }
    const tag = (value as { readonly _tag?: unknown })._tag;
    return typeof tag === "string" ? tag : undefined;
  } catch {
    return undefined;
  }
}

const field = (value: unknown, name: string): unknown =>
  (value as Record<string, unknown>)[name];

export class World {
  readonly runs: Array<Run> = [];
  readonly jobs: Array<Job> = [];
  readonly pending: Array<Pending> = [];
  /** everything the world hears of, to tell when a step has settled */
  events = 0;
  /** how often each kind of thing happened, for the statistics */
  readonly seen = new Map<string, number>();
  private readonly violations: Array<string> = [];
  private values = 0;
  private seq = 0;
  /** counts the machine's steps: `check` ends each */
  private step = 0;

  constructor(readonly chaos: Chaos) {}

  private fail(problem: string): void {
    this.violations.push(problem);
  }

  private note(what: string): void {
    this.seen.set(what, (this.seen.get(what) ?? 0) + 1);
  }

  private get now(): number {
    return Date.now();
  }

  /** The run whose pool is calling, by the context it runs in. */
  private current(what: string): Run {
    const id = currentRun.getStore();
    const run = id === undefined ? undefined : this.runs.at(id);
    if (run === undefined) {
      this.fail(`${what} ran outside any run`);
      return this.runs[0];
    }
    return run;
  }

  /** A promise that settles as the machine says, once it settles the call. */
  private later<A>(
    kind: Pending["kind"],
    label: string,
    decide: (outcome: Outcome, shape: Shape) => A,
  ): Promise<A> {
    return new Promise<A>((resolve, reject) => {
      this.pending.push({
        kind,
        label,
        settle: (outcome, shape) => {
          this.events += 1;
          try {
            resolve(decide(outcome, shape));
          } catch (error) {
            // the machine fails calls with values of every kind
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            reject(error);
          }
        },
      });
    });
  }

  private label(loan: Loan): string {
    return `run ${String(loan.run.id)}'s job ${String(loan.job.id)}'s acquire ${String(loan.id)}`;
  }

  // -------------------------------------------------------------------------
  // the resource

  private readonly proper: B.Bracket<unknown, unknown> = B.Bracket(
    () => this.create(),
    (value) => () => this.release(value),
  );

  /**
   * The resource's bracket, for every pool: it makes the resources of the
   * calling run's kind, and waits as long as that run's pool. It calls use a
   * second time if the run's setup says so, and ends with undefined if the
   * machine settles its acquire or release so.
   */
  readonly resource: B.Bracket<unknown, unknown> = (use) => () => {
    const id = currentRun.getStore();
    const twice = id !== undefined && this.runs.at(id)?.setup.useTwice;
    const held = twice
      ? (value: unknown) => () => {
          this.note("a resource's bracket called use twice");
          void use(value)();
          return use(value)();
        }
      : use;
    return this.proper(held)().then((ended) => {
      if (E.isLeft(ended) && isEnding(ended.left)) {
        this.note(
          "a resource's bracket ended with something other than an Either",
        );
        return ended.left.value as never;
      }
      return ended;
    });
  };

  private create(): Promise<E.Either<unknown, unknown>> {
    this.events += 1;
    const run = this.current("an acquire");
    const id = this.values++;
    const create: Create = {
      id,
      startedAt: this.now,
      deadline: this.now + run.limits.acquire,
      settledAt: undefined,
    };
    run.creates.push(create);
    if (run.settled !== undefined) {
      this.fail(`run ${String(run.id)} acquired a resource after it ended`);
    }

    return this.later(
      "acquire",
      `run ${String(run.id)}: acquire ${String(id)}`,
      (outcome, shape) => {
        create.settledAt = this.now;
        const orphan = this.now >= create.deadline;

        if (outcome === "right") {
          const value = resource(run.setup.kind, run.setup.first, id);
          const arrived: Resource = {
            id,
            value,
            orphan,
            holder: undefined,
            free: false,
            back: this.step,
            abandoned: false,
            release: undefined,
          };
          run.resources.set(value, arrived);
          if (orphan) {
            this.note("an abandoned acquire's resource arrived");
          } else {
            this.available(run, arrived);
          }
          return E.right(value);
        }

        const failed =
          outcome === "not an Either"
            ? notEither
            : failure(shape, `acquire ${String(id)}`);
        const ended: Ended = {
          tag: outcome === "left" ? "left" : "defect",
          value: failed,
        };
        if (!orphan) {
          // the acquire that has waited longest hears of it
          const oldest = this.queued(run).at(0);
          if (oldest !== undefined) {
            run.owed.push({ loan: oldest, failure: ended });
          }
          run.routable.push(ended);
        }
        if (outcome === "not an Either") {
          return E.left(endsWith(shape, `acquire ${String(id)}`));
        }
        if (outcome === "left") {
          return E.left(failed);
        }
        throw failed;
      },
    );
  }

  private release(value: unknown): Promise<E.Either<unknown, void>> {
    this.events += 1;
    const run = this.current("a release");
    const found = run.resources.get(value);
    const seq = this.seq++;
    let release: Release | undefined;

    if (found === undefined) {
      this.fail(
        `run ${String(run.id)} released ${describe(value)}, which none of its acquires returned`,
      );
    } else {
      const name = `run ${String(run.id)}'s resource ${String(found.id)}`;
      const holder = found.holder;
      if (found.release !== undefined) {
        this.fail(`released ${name} twice`);
      }
      if (
        holder !== undefined &&
        !(holder.abandoned && holder.use !== "running")
      ) {
        this.fail(`released ${name} while ${this.label(holder)} held it`);
      }
      const counted = !found.orphan && !found.abandoned;
      if (counted && !run.closing) {
        this.fail(`released ${name} while the pool was open`);
      }
      release = {
        seq,
        resource: found,
        startedAt: this.now,
        counted,
        ended: undefined,
      };
      found.release = release;
      this.unfree(run, found);
      run.releases.push(release);
    }

    return this.later(
      "release",
      `run ${String(run.id)}: release ${found === undefined ? "?" : String(found.id)}`,
      (outcome, shape) => {
        if (outcome === "right") {
          if (release !== undefined) {
            release.ended = {
              at: this.now,
              seq: this.seq++,
              as: { tag: "right", value: undefined },
            };
          }
          return E.right(undefined);
        }
        const failed =
          outcome === "not an Either"
            ? notEither
            : failure(shape, `release ${String(seq)}`);
        if (release !== undefined) {
          release.ended = {
            at: this.now,
            seq: this.seq++,
            as: { tag: outcome === "left" ? "left" : "defect", value: failed },
          };
          this.note("a release failed");
        }
        if (outcome === "not an Either") {
          return E.left(endsWith(shape, `release ${String(seq)}`));
        }
        if (outcome === "left") {
          return E.left(failed);
        }
        throw failed;
      },
    );
  }

  // -------------------------------------------------------------------------
  // runs

  /** fn: hands the machine the run's acquire, and ends when it closes the run. */
  readonly fn = (
    acquire: Acquire<unknown, unknown>,
  ): TE.TaskEither<unknown, unknown> => {
    return () => {
      this.events += 1;
      const run = this.current("fn");
      run.acquire = acquire;
      return run.finish.promise.then((ended) => {
        if (ended.tag === "right") {
          return E.right(ended.value);
        }
        if (ended.tag === "left") {
          return E.left(ended.value);
        }
        throw ended.value;
      });
    };
  };

  /** Runs `task`, a pool set up as `setup` says, used by `fn`. */
  startRun(setup: PoolSetup, task: TE.TaskEither<unknown, unknown>): void {
    const run: Run = {
      id: this.runs.length,
      token: Symbol(`run ${String(this.runs.length)}`),
      setup,
      limits: limitsOf(setup),
      acquire: undefined,
      finish: Promise.withResolvers<Ended>(),
      closing: false,
      fn: undefined,
      settled: undefined,
      creates: [],
      resources: new Map(),
      free: [],
      loans: [],
      releases: [],
      owed: [],
      routable: [],
    };
    this.runs.push(run);
    void currentRun
      .run(run.id, () => task())
      .then(
        (result) => {
          this.runSettled(
            run,
            E.isRight(result)
              ? { tag: "right", value: result.right }
              : { tag: "left", value: result.left },
          );
        },
        (defect: unknown) => {
          this.runSettled(run, { tag: "defect", value: defect });
        },
      );
  }

  /** Ends fn, so the run's pool closes. */
  close(run: Run, outcome: Outcome, shape: Shape): void {
    this.events += 1;
    const value =
      outcome === "right" ? run.token : failure(shape, `fn ${String(run.id)}`);
    const fn: Ended = {
      tag:
        outcome === "right" ? "right" : outcome === "left" ? "left" : "defect",
      value,
    };
    run.fn = fn;
    run.closing = true;
    run.finish.resolve(fn);
  }

  private runSettled(run: Run, settled: Ended): void {
    this.events += 1;
    const name = `run ${String(run.id)}`;
    if (run.settled !== undefined) {
      this.fail(`${name} settled twice`);
    }
    run.settled = settled;
    const { fn } = run;
    if (fn === undefined) {
      this.fail(`${name} ended with ${show(settled)} before fn did`);
      return;
    }
    const counted = this.counted(run);
    if (counted > 0) {
      this.fail(
        `${name} ended while ${String(counted)} resources still counted`,
      );
    }

    const expected = this.expectedEnd(run, fn);
    if (expected === "release timeout") {
      if (
        settled.tag !== "left" ||
        poolTag(settled.value) !== "ReleaseTimeout" ||
        field(settled.value, "timeout") !== run.limits.release
      ) {
        this.fail(
          `${name} ended with ${show(settled)}, but a release timed out first`,
        );
      }
      this.note("a run failed as a release timed out");
    } else if (!same(settled, expected)) {
      this.fail(
        `${name} ended with ${show(settled)}, but should have with ${show(expected)}`,
      );
    }
  }

  /** fn's defect, or the first release that failed, or fn's result. */
  private expectedEnd(run: Run, fn: Ended): Ended | "release timeout" {
    if (fn.tag === "defect") {
      return fn;
    }

    // a timeout fires before a release ends at the same moment; timeouts
    // fire in the order the releases started, and the others count in the
    // order they ended
    interface Failed {
      readonly at: number;
      readonly phase: number;
      readonly seq: number;
      readonly as: Ended | "timeout";
    }
    const failures: Array<Failed> = [];
    for (const r of run.releases) {
      if (!r.counted) {
        continue;
      }
      const timesOutAt = r.startedAt + run.limits.release;
      if (r.ended === undefined || r.ended.at >= timesOutAt) {
        if (timesOutAt !== Infinity) {
          failures.push({
            at: timesOutAt,
            phase: 0,
            seq: r.seq,
            as: "timeout",
          });
        }
      } else if (r.ended.as.tag !== "right") {
        failures.push({
          at: r.ended.at,
          phase: 1,
          seq: r.ended.seq,
          as: r.ended.as,
        });
      }
    }
    failures.sort((a, b) => a.at - b.at || a.phase - b.phase || a.seq - b.seq);
    const first = failures.at(0);
    if (first === undefined) {
      return fn;
    }
    this.note("a run failed as a release did");
    return first.as === "timeout" ? "release timeout" : first.as;
  }

  // -------------------------------------------------------------------------
  // jobs

  /** Starts a job in `run` that takes `takes` resources and uses them. */
  startJob(
    run: Run,
    takes: number,
    together: "alone" | "at once" | "in turn",
    throws: Shape | null,
    task: Task,
  ): void {
    this.events += 1;
    const acquire = run.acquire;
    if (acquire === undefined) {
      this.fail(`run ${String(run.id)} has no acquire yet`);
      return;
    }
    const job: Job = {
      id: this.jobs.length,
      run,
      late: run.closing,
      throws,
      task,
      token: Symbol(`job ${String(this.jobs.length)}`),
      result: undefined,
    };
    this.jobs.push(job);

    const loans = Array.from({ length: takes }, () =>
      this.tracked(job, acquire),
    );
    // alone, the job's use goes to the pool as it is; combined, through
    // fp-ts-bracket, which turns a throw into a rejection
    const all =
      together === "alone"
        ? loans[0]
        : together === "at once"
          ? B.sequenceArray(loans)
          : B.sequenceSeqArray(loans);
    const program = B.use(this.use(job))(all);

    void currentRun
      .run(run.id, () => program())
      .then(
        (result) => {
          job.result = E.isRight(result)
            ? { tag: "right", value: result.right }
            : { tag: "left", value: result.left };
        },
        (defect: unknown) => {
          job.result = { tag: "defect", value: defect };
        },
      );
  }

  /**
   * The job's use: throws at once if drawn so, or has a task that ends at
   * once with no promise, else waits for the machine.
   */
  private use(job: Job) {
    return (): TE.TaskEither<unknown, unknown> => {
      this.events += 1;
      if (job.throws !== null) {
        throw failure(job.throws, `job ${String(job.id)}`);
      }
      if (job.task === "no promise") {
        this.note("a use's task returned no promise");
        return (() => E.right(job.token)) as unknown as TE.TaskEither<
          unknown,
          unknown
        >;
      }
      return () =>
        this.later(
          "use",
          `run ${String(job.run.id)}: job ${String(job.id)}'s use`,
          (outcome, shape) => {
            if (outcome === "right") {
              return E.right(job.token);
            }
            const failed = failure(shape, `job ${String(job.id)}`);
            if (outcome === "left") {
              return E.left(failed);
            }
            throw failed;
          },
        );
    };
  }

  /** A loan from the pool that tells the world what happens to it. */
  private tracked(
    job: Job,
    acquire: Acquire<unknown, unknown>,
  ): B.Bracket<unknown, unknown> {
    return <T>(
        use: (resource: unknown) => TE.TaskEither<unknown, T>,
      ): TE.TaskEither<unknown, T> =>
      () => {
        const loan = this.ask(job);
        return acquire()((value: unknown) =>
          this.using(loan, value, use),
        )().then(
          (result) => {
            this.loanSettled(
              loan,
              E.isRight(result)
                ? { tag: "right", value: result.right }
                : { tag: "left", value: result.left },
            );
            return result;
          },
          (defect: unknown) => {
            this.loanSettled(loan, { tag: "defect", value: defect });
            throw defect;
          },
        );
      };
  }

  private ask(job: Job): Loan {
    this.events += 1;
    const { run } = job;
    const loan: Loan = {
      id: run.loans.length,
      run,
      job,
      askedAt: this.now,
      afterClose: run.closing,
      state: "waiting",
      promised: undefined,
      resource: undefined,
      gotAt: 0,
      use: "none",
      abandoned: false,
    };
    run.loans.push(loan);
    return loan;
  }

  /** The pool lent `value` to `loan`, and calls its use. */
  private using<T>(
    loan: Loan,
    value: unknown,
    use: (resource: unknown) => TE.TaskEither<unknown, T>,
  ): TE.TaskEither<unknown, T> {
    this.got(loan, value);
    return () => {
      let task: TE.TaskEither<unknown, T>;
      try {
        task = use(value);
      } catch (defect) {
        // as the job's use did, so the pool sees the throw
        this.useEnded(loan, { tag: "defect", value: defect });
        throw defect;
      }
      const ran: unknown = task();
      const endedOf = (result: E.Either<unknown, T>): Ended =>
        E.isRight(result)
          ? { tag: "right", value: result.right }
          : { tag: "left", value: result.left };
      if (!isThenable(ran)) {
        // a task that ended at once, with no promise
        this.useEnded(loan, endedOf(ran as E.Either<unknown, T>));
        return ran as Promise<E.Either<unknown, T>>;
      }

      const settled = (ran as Promise<E.Either<unknown, T>>).then(
        (result) => {
          this.useEnded(loan, endedOf(result));
          return result;
        },
        (defect: unknown) => {
          this.useEnded(loan, { tag: "defect", value: defect });
          throw defect;
        },
      );
      if (loan.job.task === "calls back twice") {
        this.note("a use's task called back twice");
        return callsBackTwice(settled);
      }
      return settled;
    };
  }

  private got(loan: Loan, value: unknown): void {
    this.events += 1;
    const { run } = loan;
    const name = this.label(loan);
    const found = run.resources.get(value);

    if (loan.state !== "waiting") {
      this.fail(`${name} got a resource, but it was ${loan.state}`);
    }
    if (found === undefined) {
      const other = this.runs.find((r) => r !== run && r.resources.has(value));
      this.fail(
        other === undefined
          ? `${name} got ${describe(value)}, which no acquire returned`
          : `${name} got a resource of run ${String(other.id)}`,
      );
      loan.state = "held";
      loan.use = "running";
      return;
    }

    const resourceName = `resource ${String(found.id)}`;
    if (found.orphan) {
      this.fail(`${name} got ${resourceName}, whose acquire was abandoned`);
    }
    if (found.abandoned) {
      this.fail(`${name} got ${resourceName}, whose use was abandoned`);
    }
    if (found.release !== undefined) {
      this.fail(`${name} got ${resourceName}, which was released`);
    }
    if (found.holder !== undefined) {
      this.fail(
        `${name} got ${resourceName}, which ${this.label(found.holder)} held`,
      );
    }
    const older = this.queued(run).find((l) => l.id < loan.id);
    if (older !== undefined) {
      this.fail(
        `${name} got ${resourceName} while ${this.label(older)} had waited longer`,
      );
    }
    let expected = loan.promised ?? run.free.at(-1);
    if (
      found !== expected &&
      expected !== undefined &&
      this.swap(run, loan, found, expected)
    ) {
      expected = found;
    }
    if (found !== expected) {
      this.fail(
        `${name} got ${resourceName}, but ${
          expected === undefined
            ? "none was free"
            : loan.promised === undefined
              ? `resource ${String(expected.id)} was the last back`
              : `the pool handed it resource ${String(expected.id)}`
        }`,
      );
    }

    loan.state = "held";
    loan.resource = found;
    loan.gotAt = this.now;
    loan.use = "running";
    found.holder = loan;
    this.unfree(run, found);
    this.note(
      loan.promised === undefined
        ? "an acquire took a free resource"
        : "an acquire waited for a resource",
    );
  }

  private useEnded(loan: Loan, ended: Ended): void {
    this.events += 1;
    loan.use = ended;
    const found = loan.resource;
    if (found === undefined || loan.abandoned) {
      return;
    }
    found.holder = undefined;
    this.available(loan.run, found);
  }

  /**
   * A resource the pool has back, or has just acquired: it goes to the
   * acquire that has waited longest, or on top of the free ones. As the pool
   * closes, it's released instead.
   */
  private available(run: Run, found: Resource): void {
    found.back = this.step;
    if (run.closing) {
      return;
    }
    const next = this.queued(run).at(0);
    if (next === undefined) {
      found.free = true;
      run.free.push(found);
    } else {
      next.promised = found;
    }
  }

  /**
   * The world hears that a use ended a promise tick or more before the pool
   * has its resource back, and how many depends on the path, so resources
   * that came back in the same step may reach the pool in another order.
   * If `found` and `expected` did, swaps where each was meant to go.
   */
  private swap(
    run: Run,
    loan: Loan,
    found: Resource,
    expected: Resource,
  ): boolean {
    const step = expected.back;
    if (found.back !== step) {
      return false;
    }
    const other = run.loans.find(
      (l) => l !== loan && l.state === "waiting" && l.promised === found,
    );
    if (other !== undefined) {
      other.promised = expected;
      // taken from the stack: `expected`, its top, went to `other` instead
      if (loan.promised === undefined) {
        this.unfree(run, expected);
      }
    } else {
      const at = run.free.indexOf(found);
      if (at === -1) {
        return false;
      }
      if (loan.promised === undefined) {
        // taken from the stack: all above it came back in the same step
        if (!run.free.slice(at + 1).every((r) => r.back === step)) {
          return false;
        }
      } else {
        run.free[at] = expected;
        expected.free = true;
      }
    }
    loan.promised = found;
    this.note(
      "resources that came back together reached the pool in another order",
    );
    return true;
  }

  private unfree(run: Run, found: Resource): void {
    found.free = false;
    const at = run.free.indexOf(found);
    if (at !== -1) {
      run.free.splice(at, 1);
    }
  }

  private loanSettled(loan: Loan, result: Ended): void {
    this.events += 1;
    const name = this.label(loan);
    const before = loan.state;
    if (before === "settled") {
      this.fail(`${name} settled twice`);
      return;
    }
    loan.state = "settled";

    const problem =
      before === "held"
        ? this.whyHeldEnded(loan, result)
        : this.whyFailed(loan, result);
    if (problem !== undefined) {
      this.fail(`${name} ${problem}`);
    }
  }

  /** What's wrong with how a loan that got a resource ended, if anything. */
  private whyHeldEnded(loan: Loan, result: Ended): string | undefined {
    if (loan.use !== "running" && loan.use !== "none") {
      return same(result, loan.use)
        ? undefined
        : `ended with ${show(result)}, but its use ended with ${show(loan.use)}`;
    }

    // the use still runs: only a use timeout ends the loan before it
    if (result.tag !== "left" || poolTag(result.value) !== "UseTimeout") {
      return `ended with ${show(result)} while its use ran`;
    }
    const took = this.now - loan.gotAt;
    const timeout = loan.run.limits.use;
    if (took !== timeout) {
      return `failed with UseTimeout after ${String(took)} ms, not timeout.use ${String(timeout)}`;
    }
    if (field(result.value, "timeout") !== timeout) {
      return `failed with UseTimeout of ${String(field(result.value, "timeout"))} ms`;
    }
    loan.abandoned = true;
    if (loan.resource !== undefined) {
      loan.resource.abandoned = true;
    }
    this.note("a use timed out");
    return undefined;
  }

  /** What's wrong with how a loan that never got a resource ended. */
  private whyFailed(loan: Loan, result: Ended): string | undefined {
    const { run } = loan;
    const said = `failed with ${show(result)}`;
    if (loan.promised !== undefined) {
      return `${said}, though the pool had handed it resource ${String(loan.promised.id)}`;
    }

    // an acquire failure is the user's value, which may throw if looked at
    if (run.routable.some((f) => same(f, result))) {
      const owed = run.owed.findIndex(
        (o) => o.loan === loan && same(o.failure, result),
      );
      if (owed === -1) {
        return `${said}, an acquire failure meant for another acquire`;
      }
      run.owed.splice(owed, 1);
      this.note("an acquire failed as the resource's acquire did");
      return undefined;
    }

    if (result.tag !== "left") {
      return `${said}, but it never got a resource`;
    }
    const tag = poolTag(result.value);
    if (tag === "PoolClosed") {
      if (!loan.afterClose && !run.closing) {
        return `${said} while the pool was open`;
      }
      this.note(
        loan.afterClose
          ? "an acquire after the pool closed"
          : "an acquire waiting as the pool closed",
      );
      return undefined;
    }
    if (tag === "AcquireTimeout") {
      const waited = this.now - loan.askedAt;
      const inUse = this.lent(run);
      const { acquire, max } = run.limits;
      if (waited !== acquire) {
        return `${said} after ${String(waited)} ms, not timeout.acquire ${String(acquire)}`;
      }
      if (
        field(result.value, "timeout") !== acquire ||
        field(result.value, "max") !== max ||
        field(result.value, "inUse") !== inUse
      ) {
        return `${said} (${JSON.stringify(result.value)}), with ${String(inUse)} of ${String(max)} in use`;
      }
      this.note("an acquire timed out");
      return undefined;
    }
    return `${said}, which is no timeout, close or acquire failure`;
  }

  // -------------------------------------------------------------------------
  // counting

  /** Loans waiting for a resource, oldest first. */
  private waiting(run: Run): Array<Loan> {
    return run.loans.filter((l) => l.state === "waiting");
  }

  /**
   * The acquires in the pool's queue, oldest first: waiting, handed nothing
   * yet, and not timed out. As the pool closes, it fails them all.
   */
  private queued(run: Run): Array<Loan> {
    if (run.closing) {
      return [];
    }
    return run.loans.filter(
      (l) =>
        l.state === "waiting" &&
        l.promised === undefined &&
        this.now - l.askedAt < run.limits.acquire,
    );
  }

  /** Resources lent, or handed to an acquire, but for abandoned uses. */
  private lent(run: Run): number {
    const handed = run.loans.filter(
      (l) => l.state === "waiting" && l.promised !== undefined,
    ).length;
    return (
      handed +
      [...run.resources.values()].filter(
        (r) => r.holder !== undefined && !r.abandoned,
      ).length
    );
  }

  /** Acquires the pool still counts: unsettled, and not yet abandoned. */
  private acquiring(run: Run): number {
    return run.creates.filter(
      (c) => c.settledAt === undefined && this.now < c.deadline,
    ).length;
  }

  /** What counts towards max. */
  private counted(run: Run): number {
    const resources = [...run.resources.values()].filter(
      (r) => !r.orphan && !r.abandoned && r.release === undefined,
    ).length;
    const releasing = run.releases.filter(
      (r) =>
        r.counted &&
        r.ended === undefined &&
        this.now < r.startedAt + run.limits.release,
    ).length;
    return this.acquiring(run) + resources + releasing;
  }

  // -------------------------------------------------------------------------
  // the invariants

  /** Checks the whole world between steps, and throws what's wrong. */
  check(): void {
    this.step += 1;
    for (const run of this.runs) {
      this.checkRun(run);
    }
    // a pool stops its timers as it closes; the world sets none of its own
    if (
      this.runs.length > 0 &&
      this.runs.every((r) => r.settled !== undefined) &&
      vi.getTimerCount() > 0
    ) {
      this.fail(
        `${String(vi.getTimerCount())} timers still set once every run ended`,
      );
    }
    if (this.violations.length > 0) {
      throw new Error(this.violations.join("\n"));
    }
  }

  private checkRun(run: Run): void {
    const name = `run ${String(run.id)}`;
    const { max } = run.limits;
    const counted = this.counted(run);
    if (counted > max) {
      this.fail(
        `${name} counts ${String(counted)} resources, more than max ${String(max)}`,
      );
    }
    if (counted === max) {
      this.note("a run reached max");
    }

    for (const loan of this.waiting(run)) {
      if (loan.promised !== undefined) {
        this.fail(
          `${this.label(loan)} was handed resource ${String(loan.promised.id)}, but never got it`,
        );
      } else if (this.now - loan.askedAt >= run.limits.acquire) {
        this.fail(
          `${this.label(loan)} still waits ${String(this.now - loan.askedAt)} ms after it asked`,
        );
      }
    }
    for (const loan of run.loans) {
      if (
        loan.state === "held" &&
        loan.use === "running" &&
        this.now - loan.gotAt >= run.limits.use
      ) {
        this.fail(
          `${this.label(loan)}'s use ran ${String(this.now - loan.gotAt)} ms, and it didn't time out`,
        );
      }
    }

    for (const found of run.resources.values()) {
      const resourceName = `${name}'s resource ${String(found.id)}`;
      const back = found.holder?.use !== "running";
      if (
        found.release === undefined &&
        (found.orphan || (found.abandoned && back))
      ) {
        this.fail(`${resourceName} was abandoned, but never released`);
      }
      if (
        run.closing &&
        found.release === undefined &&
        found.holder === undefined &&
        !found.orphan
      ) {
        this.fail(
          `${resourceName} came back as the pool closed, but wasn't released`,
        );
      }
    }

    if (!run.closing) {
      const waiting = this.queued(run).length;
      const free = run.free.at(0);
      if (waiting > 0 && free !== undefined) {
        this.fail(
          `${name} kept resource ${String(free.id)} free while ${String(waiting)} acquires waited`,
        );
      }
      if (waiting > this.acquiring(run) && counted < max) {
        this.fail(
          `${name} had ${String(waiting)} acquires waiting, ${String(this.acquiring(run))} resources being acquired and ${String(counted)} of ${String(max)} counted`,
        );
      }
    }

    for (const { loan, failure: owed } of run.owed) {
      this.fail(
        `${this.label(loan)} had waited longest when an acquire failed with ${show(owed)}, but didn't fail with it`,
      );
    }
    run.owed.length = 0;

    if (run.closing && run.settled === undefined && counted === 0) {
      this.fail(`${name} closed, and nothing counts, but it hasn't ended`);
    }
  }

  // -------------------------------------------------------------------------
  // the end

  /**
   * Closes every run, settles every call as it comes, and runs the clock
   * until everything has ended. Returns what's wrong, or "slow" when that
   * takes too many steps.
   */
  async finish(): Promise<Array<string> | "slow"> {
    for (const run of this.runs) {
      if (!run.closing && run.acquire !== undefined) {
        this.close(run, "right", "error");
      }
    }
    await flush(this);

    for (let steps = 0; ; steps++) {
      const done =
        this.pending.length === 0 &&
        this.runs.every((r) => r.settled !== undefined);
      if (done && vi.getTimerCount() === 0) {
        break;
      }
      if (steps > 10_000) {
        return "slow";
      }

      const call = this.pending.shift();
      if (call === undefined) {
        if (vi.getTimerCount() === 0) {
          break;
        }
        await nextTimer();
      } else {
        call.settle("right", "error");
      }
      await flush(this);
      this.check();
    }

    // a run or a job that never ends is a violation, not a hang
    await flush(this);
    for (const run of this.runs) {
      const name = `run ${String(run.id)}`;
      if (run.settled === undefined) {
        this.fail(`${name} never ended`);
      }
      for (const found of run.resources.values()) {
        if (found.release === undefined) {
          this.fail(
            `${name}'s resource ${String(found.id)} was never released`,
          );
        }
      }
    }
    for (const job of this.jobs) {
      if (job.result === undefined) {
        this.fail(`job ${String(job.id)} never ended`);
      }
    }
    if (vi.getTimerCount() > 0) {
      this.fail(
        `${String(vi.getTimerCount())} timers still running once every run ended`,
      );
    }
    return this.violations;
  }
}
