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
 * A workload is a set of jobs, each acquiring a resource, holding it for a
 * while and ending in some way, and what each call of `create`, `validate`
 * and `destroy` does: succeed, return a Left, throw or reject, after a
 * drawn number of fake milliseconds. Each test case draws a chaos level,
 * from 0 (nothing fails) to 3 (every outcome equally likely).
 */

// ---------------------------------------------------------------------------
// the clock

const nodeTimers = createRequire(import.meta.url)("timers") as {
  clearInterval: typeof clearInterval;
};
const realClearInterval = nodeTimers.clearInterval;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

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

export type Settled<A> =
  | { readonly tag: "resolved"; readonly value: A }
  | { readonly tag: "rejected"; readonly defect: unknown }
  | { readonly tag: "hung"; readonly at: number };

/**
 * Runs the fake clock, timer by timer, until `promise` settles. It's `hung`
 * when nothing is left to wake it, or when `limit` fake ms have passed.
 */
export async function runClock<A>(
  promise: Promise<A>,
  limit = 120_000,
): Promise<Settled<A>> {
  let settled: Settled<A> | undefined;
  promise.then(
    (value) => (settled = { tag: "resolved", value }),
    (defect: unknown) => (settled = { tag: "rejected", defect }),
  );

  // a guard in real time, in case the fake clock never moves on
  const real = { late: false };
  const guard = realSetTimeout(() => (real.late = true), 10_000);

  try {
    for (;;) {
      await realTurn();
      if (settled !== undefined) {
        return settled;
      }
      if (vi.getTimerCount() === 0 || Date.now() > limit || real.late) {
        return { tag: "hung", at: Date.now() };
      }
      await vi.advanceTimersToNextTimerAsync();
    }
  } finally {
    realClearTimeout(guard);
  }
}

/**
 * Runs the fake clock until `done`, or until nothing is left to wake it or
 * `limit` fake ms have passed. Whether it got there is `done()` afterwards.
 */
export async function drain(done: () => boolean, limit = 2 * hang) {
  for (;;) {
    await realTurn();
    if (done() || vi.getTimerCount() === 0 || Date.now() > limit) {
      return;
    }
    await vi.advanceTimersToNextTimerAsync();
  }
}

/** Resolves after `ms` fake milliseconds. */
const after = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// what calls do

export type Chaos = 0 | 1 | 2 | 3;

export type Outcome = "right" | "left" | "throw" | "reject";

/**
 * What a failure carries: an Error, a string, `undefined` or an object
 * without a prototype, which can't be printed with `String`.
 */
export type Shape = "error" | "string" | "undefined" | "bare";

// gs.record needs type aliases: an interface has no index signature
/* eslint-disable @typescript-eslint/consistent-type-definitions */
export type Call = {
  readonly outcome: Outcome;
  /** fake ms before it settles; a throw happens when it's called */
  readonly duration: number;
  readonly shape: Shape;
};

export type Check = {
  readonly outcome: "valid" | "invalid" | Exclude<Outcome, "right">;
  readonly duration: number;
  readonly shape: Shape;
};

export type Job = {
  /** fake ms after the pool opens that the job asks for a resource */
  readonly start: number;
  /** fake ms it keeps the resource */
  readonly hold: number;
  readonly outcome: Outcome;
  readonly shape: Shape;
};

export type Options = {
  readonly min: number;
  readonly max: number;
  readonly acquireTimeoutMillis: number;
  readonly createTimeoutMillis: number;
  readonly destroyTimeoutMillis: number;
  readonly idleTimeoutMillis: number;
  readonly reapIntervalMillis: number;
  readonly createRetryIntervalMillis: number;
  readonly propagateCreateError: boolean;
};
/* eslint-enable @typescript-eslint/consistent-type-definitions */

export interface Workload {
  readonly chaos: Chaos;
  readonly options: Options;
  readonly jobs: ReadonlyArray<Job>;
  /** what fn does once every job has settled */
  readonly fn: "right" | "left" | "reject";
  /** fake ms fn keeps running after its jobs, while late creates arrive */
  readonly linger: number;
  /** the n-th call of create does creates[n]; past the end, it succeeds at once */
  readonly creates: ReadonlyArray<Call>;
  readonly destroys: ReadonlyArray<Call>;
  /** no validate option when undefined */
  readonly checks: ReadonlyArray<Check> | undefined;
}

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

const shapes = gs.sampledFrom<Shape>(["error", "string", "undefined", "bare"]);
/** fake ms; about one call in seven hangs, for longer than any run may take */
export const hang = 1_000_000;
const durations = gs
  .integers({ minValue: 0, maxValue: 70 })
  .map((ms) => (ms > 60 ? hang : ms));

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
  gs.record<Job>({
    start: gs.integers({ minValue: 0, maxValue: 100 }),
    hold: gs.integers({ minValue: 0, maxValue: 100 }),
    outcome: weighted<Outcome>(chaos, "right", ["left", "throw", "reject"]),
    shape: shapes,
  });

/** a short and a long setting for each timeout, the long one first */
const options = (tc: TestCase): Options => {
  const max = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }), "max");
  return {
    max,
    min: tc.draw(gs.integers({ minValue: 0, maxValue: max }), "min"),
    acquireTimeoutMillis: tc.draw(gs.sampledFrom([1000, 50, 200]), "acquire"),
    createTimeoutMillis: tc.draw(gs.sampledFrom([1000, 30]), "create"),
    destroyTimeoutMillis: tc.draw(gs.sampledFrom([1000, 30]), "destroy"),
    idleTimeoutMillis: tc.draw(gs.sampledFrom([1000, 20]), "idle"),
    reapIntervalMillis: tc.draw(gs.sampledFrom([1000, 50]), "reap"),
    createRetryIntervalMillis: tc.draw(gs.sampledFrom([200, 10]), "retry"),
    propagateCreateError: tc.draw(gs.booleans(), "propagate"),
  };
};

export function drawWorkload(tc: TestCase): Workload {
  const chaos = tc.draw(gs.sampledFrom<Chaos>([0, 1, 2, 3]), "chaos");
  return {
    chaos,
    options: options(tc),
    jobs: tc.draw(gs.arrays(jobs(chaos), { maxSize: 6 }), "jobs"),
    fn: tc.draw(
      weighted<Workload["fn"]>(chaos, "right", ["left", "reject"]),
      "fn",
    ),
    linger: tc.draw(gs.integers({ minValue: 0, maxValue: 100 }), "linger"),
    creates: tc.draw(gs.arrays(calls(chaos), { maxSize: 8 }), "creates"),
    destroys: tc.draw(gs.arrays(calls(chaos), { maxSize: 8 }), "destroys"),
    checks: tc.draw(gs.booleans(), "validates")
      ? tc.draw(gs.arrays(checks(chaos), { maxSize: 8 }), "checks")
      : undefined,
  };
}

// ---------------------------------------------------------------------------
// the world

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
  }
}

/** What a call returns: a TaskEither that does what `call` says. */
function perform<A>(
  after: (ms: number) => Promise<void>,
  call: Pick<Call, "duration">,
  outcome: "right" | "left" | "throw" | "reject",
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
    after(call.duration).then(() => {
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

/**
 * Resources are numbers counted from 0, so the first one is falsy, and the
 * world records everything the pool does with them.
 */
export class World {
  readonly violations: Array<string> = [];
  readonly log: Array<string> = [];

  /** resources from creates that returned a Right, in order */
  readonly created: Array<number> = [];
  readonly createLefts: Array<unknown> = [];
  readonly createDefects: Array<unknown> = [];
  readonly destroyed = new Map<number, number>();
  readonly destroyFailures: Array<unknown> = [];
  /** resources a validate turned down, or failed on */
  readonly rejected = new Set<number>();
  readonly inUse = new Set<number>();
  peak = 0;

  /** for each job, the resource its use got, if it got one */
  readonly used: Array<number | undefined> = [];
  readonly results: Array<JobResult | undefined> = [];
  /** when each job asked for its resource, in fake ms */
  readonly asked: Array<number | undefined> = [];

  /** calls of create, validate and destroy, and uses, still running */
  inFlight = 0;
  /** destroys still running */
  destroying = 0;

  private creates = 0;
  private destroys = 0;
  private checks = 0;

  /** Resolves after `ms` fake ms, counted in `inFlight` until then. */
  readonly after = (ms: number): Promise<void> => {
    this.inFlight += 1;
    return after(ms).finally(() => {
      this.inFlight -= 1;
    });
  };

  constructor(readonly workload: Workload) {}

  readonly options = (): WithPoolOptions<number, unknown> => {
    const { checks } = this.workload;
    return {
      ...this.workload.options,
      create: this.create,
      destroy: this.destroy,
      validate: checks === undefined ? undefined : this.validate(checks),
      log: (message) => {
        this.log.push(message);
      },
    };
  };

  private readonly create = (): TE.TaskEither<unknown, number> => {
    const n = this.creates++;
    const call = this.workload.creates[n] ?? happyCall;
    return perform(
      this.after,
      call,
      call.outcome,
      () => this.created.length,
      () => failure(call.shape, `create ${String(n)}`),
      (how, what) => {
        if (how === "right") {
          this.created.push(what as number);
        } else if (how === "left") {
          this.createLefts.push(what);
        } else {
          this.createDefects.push(what);
        }
      },
    );
  };

  private readonly destroy = (
    resource: number,
  ): TE.TaskEither<unknown, void> => {
    const n = this.destroys++;
    const call = this.workload.destroys[n] ?? happyCall;
    this.destroyed.set(resource, (this.destroyed.get(resource) ?? 0) + 1);
    this.destroying += 1;

    if (!this.created.includes(resource)) {
      this.violations.push(
        `destroyed ${String(resource)}, which wasn't created`,
      );
    }
    if (this.inUse.has(resource)) {
      this.violations.push(`destroyed ${String(resource)} while in use`);
    }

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
    (resource: number): TE.TaskEither<unknown, boolean> => {
      const n = this.checks++;
      const check = checks[n] ?? happyCheck;
      const outcome = check.outcome === "invalid" ? "right" : check.outcome;
      const valid = check.outcome === "valid";

      return perform(
        this.after,
        check,
        outcome === "valid" ? "right" : outcome,
        () => valid,
        () => failure(check.shape, `validate ${String(n)}`),
        () => {
          if (!valid) {
            this.rejected.add(resource);
          }
        },
      );
    };

  /** fn: start every job at its time, wait for all, then end as drawn */
  readonly fn =
    (acquire: Acquire<unknown, number>): TE.TaskEither<unknown, number> =>
    () =>
      Promise.all(
        this.workload.jobs.map((job, i) =>
          after(job.start)
            .then(() => {
              this.asked[i] = Date.now();
              return pipe(
                acquire(),
                B.use((resource) => this.use(job, i, resource)),
              )();
            })
            .then(
              (result): JobResult => ({ tag: "settled", result }),
              (defect: unknown): JobResult => ({ tag: "rejected", defect }),
            )
            .then((result) => {
              this.results[i] = result;
            }),
        ),
      )
        .then(() => after(this.workload.linger))
        .then(() => {
          switch (this.workload.fn) {
            case "right":
              return E.right(this.workload.jobs.length);
            case "left":
              return E.left(this.fnFailure);
            case "reject":
              throw this.fnFailure;
          }
        });

  readonly fnFailure = new Error("fn");

  private use(
    job: Job,
    i: number,
    resource: number,
  ): TE.TaskEither<unknown, string> {
    this.used[i] = resource;
    if (this.inUse.has(resource)) {
      this.violations.push(
        `job ${String(i)} got ${String(resource)}, already in use`,
      );
    }
    if (this.rejected.has(resource)) {
      this.violations.push(
        `job ${String(i)} got ${String(resource)}, which failed validation`,
      );
    }
    if ((this.destroyed.get(resource) ?? 0) > 0) {
      this.violations.push(
        `job ${String(i)} got ${String(resource)}, already destroyed`,
      );
    }
    this.inUse.add(resource);
    this.peak = Math.max(this.peak, this.inUse.size);
    const done = () => {
      this.inUse.delete(resource);
    };

    if (job.outcome === "throw") {
      done();
    }
    return perform(
      this.after,
      { duration: job.hold },
      job.outcome,
      () => `job ${String(i)} used ${String(resource)}`,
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

/** A message for any value, even one whose `toString` throws. */
export const describe = (value: unknown): string => {
  try {
    return value instanceof Error ? value.message : String(value);
  } catch {
    return "a value that can't be printed";
  }
};
