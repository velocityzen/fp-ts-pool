import { createRequire } from "node:module";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import type * as TE from "fp-ts/lib/TaskEither.js";
import { vi } from "vitest";
import type { Acquire, WithPoolOptions } from "../../lib/index.js";

/**
 * A fake clock, a recording world of resources and the workloads the
 * properties run.
 *
 * tarn runs on time: acquire, create and destroy timeouts, idle reaping,
 * create retries and a poll while validations are pending at close. The
 * properties run it on Vitest's fake timers, so a workload is deterministic
 * for a given draw and Hegel can shrink it, and long timeouts cost nothing.
 *
 * A workload draws as much of what a program can do with a pool as the
 * types allow:
 *
 * - options, each left to its default or drawn from a few ms to longer than
 *   any call, and now and then an invalid set
 * - what resources are: numbers from 0, strings from "", objects, symbols,
 *   functions, values that throw when looked at, or the same value for every
 *   create, which only the pool's boxes tell apart
 * - jobs that take one to three resources, at once or one after another,
 *   that fn waits for or leaves running, and hold them for a while
 * - what each call of create, validate, destroy and use does: succeed,
 *   return a Left, throw or reject, with an Error, a string, undefined, 0,
 *   null, NaN, a symbol or a value that throws, after a few ms, a long
 *   time, longer than any timeout, or never
 * - fn ending as drawn, or throwing before it starts any job
 * - a log that records, throws, or isn't there
 *
 * Each test case draws a chaos level, from 0 (nothing fails) to 3 (every
 * outcome equally likely).
 */

// ---------------------------------------------------------------------------
// the clock

const nodeTimers = createRequire(import.meta.url)("timers") as {
  clearInterval: typeof clearInterval;
};
const realClearInterval = nodeTimers.clearInterval;

/** One turn of the real event loop: every queued microtask runs first. */
const realTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Fakes the clock until the returned function restores it. tarn sets its
 * intervals with the global `setInterval` but clears them with
 * `require("timers").clearInterval`, which Vitest doesn't fake, so that one
 * is pointed at the fake too: tarn reads it on every call.
 */
export function fakeClock(): () => void {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
    now: 0,
  });
  nodeTimers.clearInterval = globalThis.clearInterval;

  return () => {
    nodeTimers.clearInterval = realClearInterval;
    vi.useRealTimers();
  };
}

/** fake ms: longer than any timeout a workload draws, or tarn's defaults */
export const hang = 100_000;
/** a call that never settles */
export const never = Number.POSITIVE_INFINITY;
/** the longest time a workload draws for anything but a hang */
const longest = 40_000;
/**
 * fake ms a run may take before it counts as hung. The longest a workload
 * can rightly take is about 400,000: a job that starts at 40,000, waits up to
 * 40,000 for each of three resources and holds them 40,000, fn lingering
 * 40,000, then a close that waits for creates, validations and destroys.
 */
export const runLimit = 5 * hang;

/**
 * Timers the clock fires for one test case before it gives up on it as too
 * slow to run: a reap interval of 1 ms over a long run fires once a ms.
 * Counting timers rather than real time keeps a test case deterministic.
 */
const stepBudget = 50_000;

export type Settled<A> =
  | { readonly tag: "resolved"; readonly value: A }
  | { readonly tag: "rejected"; readonly defect: unknown }
  | { readonly tag: "hung"; readonly at: number }
  | { readonly tag: "slow" };

/**
 * Runs the fake clock, timer by timer, until `promise` settles. It's `hung`
 * when nothing is left to wake it, or when `limit` fake ms have passed, and
 * `slow` past the step budget.
 */
export async function runClock<A>(
  promise: Promise<A>,
  limit = runLimit,
): Promise<Settled<A>> {
  let settled: Settled<A> | undefined;
  promise.then(
    (value) => (settled = { tag: "resolved", value }),
    (defect: unknown) => (settled = { tag: "rejected", defect }),
  );

  for (let steps = 0; ; steps++) {
    await realTurn();
    // past the limit, even a run that settled took longer than it may
    if (Date.now() > limit) {
      return { tag: "hung", at: Date.now() };
    }
    if (settled !== undefined) {
      return settled;
    }
    if (vi.getTimerCount() === 0) {
      return { tag: "hung", at: Date.now() };
    }
    if (steps > stepBudget) {
      return { tag: "slow" };
    }
    await vi.advanceTimersToNextTimerAsync();
  }
}

/**
 * Runs the fake clock until `done`, or until nothing is left to wake it,
 * `limit` fake ms have passed or the step budget is spent. Whether it got
 * there is `done()` afterwards; false when it ran out of steps.
 */
export async function drain(
  done: () => boolean,
  limit = 2 * runLimit,
): Promise<boolean> {
  for (let steps = 0; ; steps++) {
    await realTurn();
    if (done() || vi.getTimerCount() === 0 || Date.now() > limit) {
      return true;
    }
    if (steps > stepBudget) {
      return false;
    }
    await vi.advanceTimersToNextTimerAsync();
  }
}

/** Resolves after `ms` fake milliseconds. */
const after = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// values

/** Accessing anything on it throws, as a revoked proxy or a hostile getter. */
const hostile = (label: string): object =>
  new Proxy(
    // a function, so that it can also be called or constructed, and throw
    () => label,
    Object.fromEntries(
      (
        [
          "get",
          "set",
          "has",
          "apply",
          "construct",
          "ownKeys",
          "getPrototypeOf",
          "getOwnPropertyDescriptor",
          "defineProperty",
          "deleteProperty",
        ] as const
      ).map((trap) => [
        trap,
        () => {
          throw new Error(`${label} was looked at (${trap})`);
        },
      ]),
    ),
  );

/** `instanceof Error`, for a value that may throw when looked at. */
export const isError = (value: unknown): value is Error => {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
};

/** What a resource is. The last three give the same value more than once. */
export type ResourceKind =
  | "number"
  | "string"
  | "bigint"
  | "object"
  | "bare"
  | "symbol"
  | "function"
  | "hostile"
  | "falsy first"
  | "one object"
  | "always undefined"
  | "two values";

const resourceKinds: ReadonlyArray<ResourceKind> = [
  "number",
  "string",
  "bigint",
  "object",
  "bare",
  "symbol",
  "function",
  "hostile",
  "falsy first",
  "one object",
  "always undefined",
  "two values",
];

/** Whether each create returns a value of its own. */
export const distinct = (kind: ResourceKind): boolean =>
  kind !== "one object" && kind !== "always undefined" && kind !== "two values";

export type Falsy = "undefined" | "null" | "false" | "NaN";

const falsy = (name: Falsy): unknown =>
  ({ undefined, null: null, false: false, NaN: Number.NaN })[name];

const theObject = { shared: true };

/** The resource the `id`-th successful create returns, counted from 0. */
function resource(kind: ResourceKind, first: Falsy, id: number): unknown {
  switch (kind) {
    case "number":
      return id;
    case "string":
      return "r".repeat(id);
    case "bigint":
      return BigInt(id);
    case "object":
      return { id };
    case "bare":
      return Object.assign(Object.create(null) as object, { id });
    case "symbol":
      return Symbol(`resource ${String(id)}`);
    case "function":
      return () => id;
    case "hostile":
      return hostile(`resource ${String(id)}`);
    case "falsy first":
      return id === 0 ? falsy(first) : id;
    case "one object":
      return theObject;
    case "always undefined":
      return undefined;
    case "two values":
      return id % 2;
  }
}

/** What a failure carries. Some shapes are equal across calls, as 0 is. */
export type Shape =
  | "error"
  | "string"
  | "undefined"
  | "bare"
  | "zero"
  | "null"
  | "NaN"
  | "symbol"
  | "hostile";

const shapes = gs.sampledFrom<Shape>([
  "error",
  "string",
  "undefined",
  "bare",
  "zero",
  "null",
  "NaN",
  "symbol",
  "hostile",
]);

/** A failure value that says where it came from, of the drawn shape. */
function failure(shape: Shape, label: string): unknown {
  switch (shape) {
    case "error":
      return new Error(label);
    case "string":
      return label;
    case "undefined":
      return undefined;
    case "bare":
      return Object.assign(Object.create(null) as object, { label });
    case "zero":
      return 0;
    case "null":
      return null;
    case "NaN":
      return Number.NaN;
    case "symbol":
      return Symbol(label);
    case "hostile":
      return hostile(label);
  }
}

/** A message for any value, the same as the pool's. */
export const describe = (value: unknown): string => {
  try {
    return value instanceof Error ? value.message : String(value);
  } catch {
    return "a value that can't be printed";
  }
};

// ---------------------------------------------------------------------------
// workloads

export type Chaos = 0 | 1 | 2 | 3;

export type Outcome = "right" | "left" | "throw" | "reject";

// gs.record needs type aliases: an interface has no index signature
/* eslint-disable @typescript-eslint/consistent-type-definitions */
export type Call = {
  readonly outcome: Outcome;
  /** fake ms before it settles, `hang`, or `never`; a throw is at once */
  readonly duration: number;
  readonly shape: Shape;
};

export type Check = {
  readonly outcome: "valid" | "invalid" | Exclude<Outcome, "right">;
  readonly duration: number;
  readonly shape: Shape;
};

export type Job = {
  /** fake ms after fn starts that the job asks for its resources */
  readonly start: number;
  /** how many resources it takes */
  readonly takes: number;
  /** whether it takes them at once, or each after the one before */
  readonly together: "at once" | "in turn";
  /** whether fn waits for it */
  readonly awaited: boolean;
  /** fake ms it keeps its resources */
  readonly hold: number;
  readonly outcome: Outcome;
  readonly shape: Shape;
};

/** tarn's options; null leaves an option to its default */
export type Options = {
  readonly min: number;
  readonly max: number;
  readonly acquireTimeoutMillis: number | null;
  readonly createTimeoutMillis: number | null;
  readonly destroyTimeoutMillis: number | null;
  readonly idleTimeoutMillis: number | null;
  readonly reapIntervalMillis: number | null;
  readonly createRetryIntervalMillis: number | null;
  readonly propagateCreateError: boolean | null;
};
/* eslint-enable @typescript-eslint/consistent-type-definitions */

/** A way to make the options invalid, which the pool reports as a Left. */
export type Invalid =
  | "min above max"
  | "max 0"
  | "negative min"
  | "fractional max"
  | "fractional timeout"
  | "zero timeout"
  | "negative timeout"
  | "NaN timeout"
  | "infinite timeout"
  | "timeout past the longest timer"
  | "unknown option";

export type LogMode = "records" | "throws" | "absent";

export interface Workload {
  readonly chaos: Chaos;
  readonly options: Options;
  /** when not null, the options are made invalid this way */
  readonly invalid: Invalid | null;
  readonly resources: ResourceKind;
  /** the first resource, for "falsy first" */
  readonly first: Falsy;
  readonly jobs: ReadonlyArray<Job>;
  /** what fn does once the jobs it waits for have settled, or at once */
  readonly fn: "right" | "left" | "reject" | "throw" | "throw when run";
  /** fake ms fn keeps running after its jobs, while late creates arrive */
  readonly linger: number;
  readonly log: LogMode;
  /** the n-th call of create does creates[n]; past the end, it succeeds at once */
  readonly creates: ReadonlyArray<Call>;
  readonly destroys: ReadonlyArray<Call>;
  /** no validate option when undefined */
  readonly checks: ReadonlyArray<Check> | undefined;
}

/** The options as the pool sees them, with tarn's and its own defaults. */
export const effective = (options: Options) => ({
  max: options.max,
  acquireTimeoutMillis: options.acquireTimeoutMillis ?? 30_000,
  propagateCreateError: options.propagateCreateError ?? true,
});

const happyCall: Call = { outcome: "right", duration: 0, shape: "error" };
const happyCheck: Check = { outcome: "valid", duration: 0, shape: "error" };

/**
 * `happy` first, so values shrink toward it, then `failures`, weighted by
 * chaos: never at 0, rarely at 1, often at 2, as often as `happy` at 3.
 */
function weighted<T>(
  chaos: Chaos,
  happy: T,
  failures: ReadonlyArray<T>,
): gs.PrintableGenerator<T> {
  const copies = [0, 8, 2, 1][chaos] ?? 1;
  return gs.sampledFrom<T>(
    chaos === 0 ? [happy] : [...Array<T>(copies).fill(happy), ...failures],
  );
}

/** fake ms, at four scales: a few, hundreds, seconds, tens of seconds */
const span = (minValue: number) =>
  gs.oneOf(
    gs.integers({ minValue, maxValue: 10 }),
    gs.integers({ minValue, maxValue: 250 }),
    gs.integers({ minValue, maxValue: 5_000 }),
    gs.integers({ minValue, maxValue: longest }),
  );

/** how long a call takes: one in nine hangs, and one in nine never ends */
const durations = gs.oneOf(
  ...Array<gs.PrintableGenerator<number>>(7).fill(span(0)),
  gs.just(hang),
  gs.just(never),
);

const calls = (chaos: Chaos) =>
  gs.record<Call>({
    outcome: weighted<Outcome>(chaos, "right", ["left", "throw", "reject"]),
    duration: durations,
    shape: shapes,
  });

const checks = (chaos: Chaos) =>
  gs.record<Check>({
    outcome: weighted<Check["outcome"]>(chaos, "valid", [
      "invalid",
      "left",
      "throw",
      "reject",
    ]),
    duration: durations,
    shape: shapes,
  });

const jobs = (chaos: Chaos) =>
  gs
    .record<Job>({
      start: span(0),
      takes: gs.integers({ minValue: 1, maxValue: 3 }),
      together: gs.sampledFrom<Job["together"]>(["at once", "in turn"]),
      awaited: gs.sampledFrom([true, true, true, false]),
      // a use that never ends would keep the pool open forever, rightly
      hold: span(0),
      outcome: weighted<Outcome>(chaos, "right", ["left", "throw", "reject"]),
      shape: shapes,
    })
    .map((job) =>
      // MM-1288: fp-ts-bracket runs `instanceof` on what use returns, and a
      // value that throws there skips the release. Until that's fixed, a use
      // fails with such a value only by throwing or rejecting
      job.outcome === "left" && job.shape === "hostile"
        ? { ...job, shape: "bare" as const }
        : job,
    );

/** the longest a timer can wait, and so the longest timeout the pool takes */
const longestTimer = 2 ** 31 - 1;

/**
 * a timeout: tarn's default, anything from 1 ms to longer than a hang, or the
 * longest a timer can wait, which no run lasts long enough to see expire
 */
const timeout = gs.optional(
  gs.oneOf(span(1), span(1), span(1), gs.just(longestTimer)),
);

/** idleTimeoutMillis is only compared with, never a timer, so it may be anything */
const idle = gs.optional(
  gs.oneOf(
    span(1),
    span(1),
    span(1),
    gs.just(longestTimer),
    gs.just(Number.POSITIVE_INFINITY),
  ),
);

/**
 * Whether a run of these options may rightly outlast the run limit: it waits
 * out a timeout longer than that, such as the longest timer, while tarn's
 * reaping ticks every second. Such a run that reaches the limit can't be told
 * from a hung one, and is too long to run to the end.
 */
export const outlasts = (options: Options): boolean =>
  [
    options.acquireTimeoutMillis,
    options.createTimeoutMillis,
    options.destroyTimeoutMillis,
    options.createRetryIntervalMillis,
  ].some((ms) => ms !== null && ms > runLimit);

const options = (tc: TestCase): Options => {
  // mostly fewer resources than jobs want, sometimes more
  const max = tc.draw(
    gs.oneOf(
      gs.integers({ minValue: 1, maxValue: 12 }),
      gs.integers({ minValue: 1, maxValue: 64 }),
    ),
    "max",
  );
  return {
    max,
    min: tc.draw(gs.integers({ minValue: 0, maxValue: max }), "min"),
    acquireTimeoutMillis: tc.draw(timeout, "acquire"),
    createTimeoutMillis: tc.draw(timeout, "create"),
    destroyTimeoutMillis: tc.draw(timeout, "destroy"),
    idleTimeoutMillis: tc.draw(idle, "idle"),
    reapIntervalMillis: tc.draw(timeout, "reap"),
    createRetryIntervalMillis: tc.draw(timeout, "retry"),
    propagateCreateError: tc.draw(gs.optional(gs.booleans()), "propagate"),
  };
};

/** about one workload in ten has invalid options */
const invalids = gs.sampledFrom<Invalid | null>([
  ...Array<null>(80).fill(null),
  "min above max",
  "max 0",
  "negative min",
  "fractional max",
  "fractional timeout",
  "zero timeout",
  "negative timeout",
  "NaN timeout",
  "infinite timeout",
  "timeout past the longest timer",
  "unknown option",
]);

export function drawWorkload(tc: TestCase): Workload {
  const chaos = tc.draw(gs.sampledFrom<Chaos>([0, 1, 2, 3]), "chaos");
  return {
    chaos,
    options: options(tc),
    invalid: tc.draw(invalids, "invalid"),
    resources: tc.draw(gs.sampledFrom(resourceKinds), "resources"),
    first: tc.draw(
      gs.sampledFrom<Falsy>(["undefined", "null", "false", "NaN"]),
      "first",
    ),
    jobs: tc.draw(gs.arrays(jobs(chaos), { maxSize: 24 }), "jobs"),
    fn: tc.draw(
      weighted<Workload["fn"]>(chaos, "right", [
        "left",
        "reject",
        "throw",
        "throw when run",
      ]),
      "fn",
    ),
    linger: tc.draw(span(0), "linger"),
    log: tc.draw(
      gs.sampledFrom<LogMode>(["records", "records", "throws", "absent"]),
      "log",
    ),
    creates: tc.draw(
      gs.arrays(
        calls(chaos).map((call) =>
          // MM-1288: a Left from create reaches fp-ts-bracket, which runs
          // `instanceof` on it when it chains acquisitions
          call.outcome === "left" && call.shape === "hostile"
            ? { ...call, shape: "bare" as const }
            : call,
        ),
        { maxSize: 32 },
      ),
      "creates",
    ),
    destroys: tc.draw(gs.arrays(calls(chaos), { maxSize: 32 }), "destroys"),
    checks: tc.draw(gs.booleans(), "validates")
      ? tc.draw(gs.arrays(checks(chaos), { maxSize: 32 }), "checks")
      : undefined,
  };
}

/** Records what kind of workload this is, for the run's statistics. */
export function tally(tc: TestCase, workload: Workload): void {
  const { options, jobs } = workload;
  tc.event(`chaos ${String(workload.chaos)}`);
  tc.event(`resources: ${workload.resources}`);
  tc.event(`log ${workload.log}`);
  tc.event(`fn ${workload.fn}`);
  if (workload.invalid !== null) {
    tc.event(`invalid: ${workload.invalid}`);
  }
  if (workload.checks !== undefined) {
    tc.event("validates");
  }
  if (Object.values(options).includes(null)) {
    tc.event("some option left to its default");
  }
  if (jobs.some((job) => job.takes > 1)) {
    tc.event("a job takes more than one resource");
  }
  if (jobs.some((job) => !job.awaited)) {
    tc.event("fn leaves a job running");
  }
  const durations = [...workload.creates, ...workload.destroys].map(
    (call) => call.duration,
  );
  if (durations.includes(hang)) {
    tc.event("a call hangs");
  }
  if (durations.includes(never)) {
    tc.event("a call never ends");
  }
  tc.eventValue("jobs", jobs.length);
  tc.eventValue("max", options.max);
}

// ---------------------------------------------------------------------------
// the world

/** What a call returns: a TaskEither that does what `call` says. */
function perform<A>(
  after: (ms: number) => Promise<void>,
  call: Pick<Call, "duration">,
  outcome: Outcome,
  value: () => A,
  failed: () => unknown,
  settled: (how: "right" | "left" | "defect", what: unknown) => void,
): TE.TaskEither<unknown, A> {
  if (outcome === "throw") {
    const defect = failed();
    settled("defect", defect);
    throw defect;
  }

  return () =>
    call.duration === never
      ? new Promise<never>(() => undefined)
      : after(call.duration).then(() => {
          switch (outcome) {
            case "right": {
              const right = value();
              settled("right", right);
              return E.right(right);
            }
            case "left": {
              const left = failed();
              settled("left", left);
              return E.left(left);
            }
            case "reject": {
              const defect = failed();
              settled("defect", defect);
              throw defect;
            }
          }
        });
}

export type JobResult =
  | { readonly tag: "settled"; readonly result: E.Either<unknown, unknown> }
  | { readonly tag: "rejected"; readonly defect: unknown };

const count = (map: Map<unknown, number>, key: unknown): number =>
  map.get(key) ?? 0;

const bump = (map: Map<unknown, number>, key: unknown, by: number) => {
  map.set(key, count(map, key) + by);
};

/**
 * Records everything the pool does with resources. Resources are counted by
 * value, so that a value created twice is two resources: alive while
 * created more often than destroyed, and in use at most as often as alive.
 */
export class World {
  readonly violations: Array<string> = [];
  readonly log: Array<string> = [];

  /** resources from creates that returned a Right, in order */
  readonly created: Array<unknown> = [];
  readonly createLefts: Array<unknown> = [];
  readonly createDefects: Array<unknown> = [];
  /**
   * the last create's failure, or null once a create has succeeded since:
   * what a timeout names as its cause, or tarn's TimeoutError for null
   */
  private lastCreateFailure: { readonly value: unknown } | null = null;
  /** for each acquire that failed, lastCreateFailure as it failed */
  private readonly acquireFailures = new Map<
    unknown,
    { readonly value: unknown } | null
  >();
  readonly destroyed = new Map<unknown, number>();
  readonly destroyFailures: Array<unknown> = [];
  private readonly alive = new Map<unknown, number>();
  /** resources a validate turned down or failed on, for distinct values */
  private readonly rejected = new Map<unknown, number>();
  private readonly inUse = new Map<unknown, number>();
  private using = 0;
  peak = 0;

  /** for each job, the resources its use got, if it got there */
  readonly used: Array<ReadonlyArray<unknown> | undefined> = [];
  readonly results: Array<JobResult | undefined> = [];
  /** what each job's use returns, so that its result can be told apart */
  readonly tokens: ReadonlyArray<object>;

  /** whether fn was called, and whether it started its jobs */
  fnCalled = false;
  fnStarted = false;

  /** timers of calls, uses and job starts still running */
  inFlight = 0;
  /** destroys still running, including those that never end */
  destroying = 0;

  creates = 0;
  private destroys = 0;
  private checks = 0;

  /** Resolves after `ms` fake ms, counted in `inFlight` until then. */
  readonly after = (ms: number): Promise<void> => {
    this.inFlight += 1;
    return after(ms).finally(() => {
      this.inFlight -= 1;
    });
  };

  constructor(readonly workload: Workload) {
    this.tokens = workload.jobs.map((_, i) => ({ job: i }));
  }

  readonly options = (): WithPoolOptions<unknown, unknown> => {
    const { checks, invalid, log } = this.workload;
    const options: Record<string, unknown> = Object.fromEntries(
      Object.entries(this.workload.options).filter(([, v]) => v !== null),
    );

    switch (invalid) {
      case null:
        break;
      case "min above max":
        options.min = this.workload.options.max + 1;
        break;
      case "max 0":
        options.max = 0;
        options.min = 0;
        break;
      case "negative min":
        options.min = -1;
        break;
      case "fractional max":
        options.max = this.workload.options.max + 0.5;
        break;
      case "fractional timeout":
        options.acquireTimeoutMillis = 1.5;
        break;
      case "zero timeout":
        options.createTimeoutMillis = 0;
        break;
      case "negative timeout":
        options.idleTimeoutMillis = -1;
        break;
      case "NaN timeout":
        options.reapIntervalMillis = Number.NaN;
        break;
      case "infinite timeout":
        options.destroyTimeoutMillis = Number.POSITIVE_INFINITY;
        break;
      case "timeout past the longest timer":
        options.createRetryIntervalMillis = 2 ** 31;
        break;
      case "unknown option":
        options.bogus = 1;
        break;
    }

    return {
      ...(options as unknown as WithPoolOptions<unknown, unknown>),
      create: this.create,
      destroy: this.destroy,
      validate: checks === undefined ? undefined : this.validate(checks),
      log:
        log === "absent"
          ? undefined
          : (message) => {
              this.log.push(message);
              if (log === "throws") {
                throw new Error("log");
              }
            },
    };
  };

  private readonly create = (): TE.TaskEither<unknown, unknown> => {
    const n = this.creates++;
    const call = this.workload.creates[n] ?? happyCall;
    return perform(
      this.after,
      call,
      call.outcome,
      () =>
        resource(
          this.workload.resources,
          this.workload.first,
          this.created.length,
        ),
      () => failure(call.shape, `create ${String(n)}`),
      (how, what) => {
        if (how === "right") {
          this.created.push(what);
          bump(this.alive, what, 1);
          this.lastCreateFailure = null;
        } else {
          (how === "left" ? this.createLefts : this.createDefects).push(what);
          this.lastCreateFailure = { value: what };
        }
      },
    );
  };

  private readonly destroy = (
    resource: unknown,
  ): TE.TaskEither<unknown, void> => {
    const n = this.destroys++;
    const call = this.workload.destroys[n] ?? happyCall;
    const name = describe(resource);

    bump(this.destroyed, resource, 1);
    if (count(this.alive, resource) === 0) {
      this.violations.push(
        `destroyed ${name}, which wasn't created or was already destroyed`,
      );
    } else {
      bump(this.alive, resource, -1);
    }
    if (count(this.rejected, resource) > 0) {
      bump(this.rejected, resource, -1);
    }
    if (count(this.inUse, resource) > count(this.alive, resource)) {
      this.violations.push(`destroyed ${name} while in use`);
    }

    this.destroying += 1;
    return perform(
      this.after,
      call,
      call.outcome,
      () => undefined,
      () => failure(call.shape, `destroy ${String(n)}`),
      (how, what) => {
        this.destroying -= 1;
        if (how !== "right") {
          this.destroyFailures.push(what);
        }
      },
    );
  };

  private readonly validate =
    (checks: ReadonlyArray<Check>) =>
    (resource: unknown): TE.TaskEither<unknown, boolean> => {
      const n = this.checks++;
      const check = checks[n] ?? happyCheck;
      const valid = check.outcome === "valid";

      return perform(
        this.after,
        check,
        check.outcome === "valid" || check.outcome === "invalid"
          ? "right"
          : check.outcome,
        () => valid,
        () => failure(check.shape, `validate ${String(n)}`),
        () => {
          // tarn destroys a resource it found invalid, so it is never
          // handed out again; with values that repeat, which one was found
          // invalid can't be told
          if (
            !valid &&
            distinct(this.workload.resources) &&
            count(this.alive, resource) > 0
          ) {
            bump(this.rejected, resource, 1);
          }
        },
      );
    };

  /**
   * fn: start every job at its time, wait for those it waits for, then end
   * as drawn. Or throw before it starts any.
   */
  readonly fn = (
    acquire: Acquire<unknown, unknown>,
  ): TE.TaskEither<unknown, number> => {
    this.fnCalled = true;
    if (this.workload.fn === "throw") {
      throw this.fnFailure;
    }

    return () => {
      if (this.workload.fn === "throw when run") {
        throw this.fnFailure;
      }
      this.fnStarted = true;

      const jobs = this.workload.jobs.map((job, i) =>
        this.job(acquire, job, i),
      );
      return Promise.all(jobs.filter((_, i) => this.workload.jobs[i]?.awaited))
        .then(() => this.after(this.workload.linger))
        .then(() => {
          switch (this.workload.fn) {
            case "right":
              return E.right(this.workload.jobs.length);
            case "left":
              return E.left(this.fnFailure);
            default:
              throw this.fnFailure;
          }
        });
    };
  };

  readonly fnFailure = new Error("fn");

  /**
   * B.mapError calls this as an acquire fails, and never for use's errors,
   * so it sees what the pool knew of create failures at that moment
   */
  private readonly acquireFailed = (error: unknown): unknown => {
    if (!this.acquireFailures.has(error)) {
      this.acquireFailures.set(error, this.lastCreateFailure);
    }
    return error;
  };

  /**
   * The last create failure as an acquire failed with `error`, null when a
   * create had succeeded since, and undefined when no acquire failed so.
   */
  readonly createFailureWhen = (
    error: unknown,
  ): { readonly value: unknown } | null | undefined =>
    this.acquireFailures.get(error);

  private job(
    acquire: Acquire<unknown, unknown>,
    job: Job,
    i: number,
  ): Promise<void> {
    return this.after(job.start)
      .then(() => {
        const brackets = Array.from({ length: job.takes }, () =>
          pipe(acquire(), B.mapError(this.acquireFailed)),
        );
        const all =
          job.together === "at once"
            ? B.sequenceArray(brackets)
            : B.sequenceSeqArray(brackets);
        return pipe(
          all,
          B.use((resources) => this.use(job, i, resources)),
        )();
      })
      .then(
        (result): JobResult => ({ tag: "settled", result }),
        (defect: unknown): JobResult => ({ tag: "rejected", defect }),
      )
      .then((result) => {
        this.results[i] = result;
      });
  }

  private use(
    job: Job,
    i: number,
    resources: ReadonlyArray<unknown>,
  ): TE.TaskEither<unknown, object> {
    this.used[i] = resources;

    for (const resource of resources) {
      const name = `job ${String(i)} got ${describe(resource)}`;
      const alive = count(this.alive, resource);
      const busy = count(this.inUse, resource);
      if (alive === 0) {
        this.violations.push(
          `${name}, which wasn't created or was already destroyed`,
        );
      } else if (busy >= alive) {
        this.violations.push(`${name}, already in use`);
      } else if (busy >= alive - count(this.rejected, resource)) {
        this.violations.push(`${name}, which failed validation`);
      }
      bump(this.inUse, resource, 1);
    }
    this.using += resources.length;
    this.peak = Math.max(this.peak, this.using);

    let held = true;
    const done = () => {
      if (held) {
        held = false;
        this.using -= resources.length;
        for (const resource of resources) {
          bump(this.inUse, resource, -1);
        }
      }
    };

    return perform(
      this.after,
      { duration: job.hold },
      job.outcome,
      () => this.tokens[i] ?? {},
      () => this.jobFailure(job, i),
      done,
    );
  }

  /** the same value every time for one job, so results can be compared */
  private readonly jobFailures = new Map<number, unknown>();

  readonly jobFailure = (job: Job, i: number): unknown => {
    if (!this.jobFailures.has(i)) {
      this.jobFailures.set(i, failure(job.shape, `job ${String(i)}`));
    }
    return this.jobFailures.get(i);
  };
}

// ---------------------------------------------------------------------------
// unhandled rejections

/**
 * Collects the unhandled rejections of one test case: Vitest would report
 * them once the test ends, where Hegel can't shrink them.
 */
export function catchUnhandled(): { readonly stop: () => Array<unknown> } {
  const caught: Array<unknown> = [];
  const listener = (reason: unknown) => {
    caught.push(reason);
  };
  process.on("unhandledRejection", listener);

  return {
    stop: () => {
      process.off("unhandledRejection", listener);
      return caught;
    },
  };
}
