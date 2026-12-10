import * as hegel from "@hegeldev/hegel";
import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import { TimeoutError } from "tarn";
import { describe as group, test, vi } from "vitest";
import { pool } from "../../lib/index.js";
import {
  catchUnhandled,
  describe,
  distinct,
  drain,
  drawWorkload,
  effective,
  fakeClock,
  isError,
  outlasts,
  type JobResult,
  runClock,
  runLimit,
  type Settled,
  tally,
  World,
} from "./support.js";

// MM-1266: random workloads on a fake clock. Jobs acquire resources, hold
// them and end as drawn, and every create, validate and destroy succeeds,
// fails, throws or rejects after a drawn time, or never ends. Whatever
// happens, the pool must hand each resource to one job at a time, never more
// than max at once, destroy every resource exactly once, report what failed
// and settle.

const timedOut =
  /^fp-ts-pool: no resource after (\d+) ms, with (\d+) of (\d+) in use$/;
const closed = [
  "fp-ts-pool: acquire after the pool closed",
  "fp-ts-pool: the pool closed while an acquire waited",
];
const destroyFailed = "fp-ts-pool: destroy failed: ";
const destroyTimedOut = "fp-ts-pool: destroy timed out";

const isTimeoutError = (value: unknown): boolean => {
  try {
    return value instanceof TimeoutError;
  } catch {
    return false;
  }
};

const among = (values: ReadonlyArray<unknown>, value: unknown): boolean =>
  values.some((v) => Object.is(v, value));

/** What went wrong with job `i`, if anything. */
function checkJob(world: World, i: number): string | undefined {
  const job = world.workload.jobs.at(i);
  const result = world.results[i];
  const resources = world.used[i];
  const options = effective(world.workload.options);
  const name = `job ${String(i)}`;

  if (job === undefined) {
    return `${name} isn't in the workload`;
  }
  if (!world.fnStarted) {
    return result === undefined
      ? undefined
      : `${name} ran, but fn never started it`;
  }
  if (result === undefined) {
    return `${name} never settled`;
  }

  if (resources !== undefined) {
    const failure = world.jobFailure(job, i);
    const as =
      job.outcome === "right"
        ? result.tag === "settled" &&
          E.isRight(result.result) &&
          Object.is(result.result.right, world.tokens[i])
        : job.outcome === "left"
          ? result.tag === "settled" &&
            E.isLeft(result.result) &&
            Object.is(result.result.left, failure)
          : result.tag === "rejected" && Object.is(result.defect, failure);

    return as
      ? undefined
      : `${name} used its resources and ended ${show(result)}, not as its use did (${job.outcome})`;
  }

  // the job never got its resources: an acquire failed
  if (result.tag === "rejected") {
    return options.propagateCreateError &&
      among(world.createDefects, result.defect)
      ? undefined
      : `${name} rejected with ${describe(result.defect)}, which no create threw`;
  }

  if (E.isRight(result.result)) {
    return `${name} got a Right without using its resources`;
  }

  const left = result.result.left;
  // only a job fn doesn't wait for can see the pool close
  if (!job.awaited && isError(left) && closed.includes(left.message)) {
    return undefined;
  }
  if (options.propagateCreateError && among(world.createLefts, left)) {
    return undefined;
  }

  const match = isError(left) ? timedOut.exec(left.message) : null;
  if (isError(left) && match !== null) {
    const waited = Number(match[1]);
    const inUse = Number(match[2]);
    const max = Number(match[3]);
    const cause = left.cause;

    if (max !== options.max || inUse > max) {
      return `${name}: ${left.message}, with max ${String(options.max)}`;
    }
    if (waited > options.acquireTimeoutMillis) {
      return `${name} waited ${String(waited)} ms, past acquireTimeoutMillis ${String(options.acquireTimeoutMillis)}`;
    }
    // only a create that timed out ends a wait early, and only when create
    // failures reach the acquire
    if (
      waited < options.acquireTimeoutMillis &&
      !options.propagateCreateError
    ) {
      return `${name} timed out after ${String(waited)} ms, before acquireTimeoutMillis ${String(options.acquireTimeoutMillis)}`;
    }
    // the cause is the last create's failure as the acquire failed, unless
    // a create has succeeded since, and otherwise tarn's TimeoutError. A
    // create's failure may throw when looked at, so it's only compared
    const last = world.createFailureWhen(left);
    if (last === undefined) {
      return `${name} timed out, but no acquire failed with ${describe(left)}`;
    }
    if (last === null) {
      return isTimeoutError(cause)
        ? undefined
        : `${name} timed out with cause ${describe(cause)}, but no create had failed since the last one that succeeded`;
    }
    return Object.is(cause, last.value)
      ? undefined
      : `${name} timed out with cause ${describe(cause)}, but the last create failed with ${describe(last.value)}`;
  }

  return `${name} failed with ${describe(left)}, which isn't a create failure, a timeout or the pool closing`;
}

const show = (result: JobResult): string =>
  result.tag === "rejected"
    ? `rejected with ${describe(result.defect)}`
    : E.isLeft(result.result)
      ? `Left ${describe(result.result.left)}`
      : `Right ${describe(result.result.right)}`;

/** The value a run failed with, if it failed. */
const failedWith = (
  settled: Settled<E.Either<unknown, number>>,
): { readonly value: unknown } | undefined =>
  settled.tag === "rejected"
    ? { value: settled.defect }
    : settled.tag === "resolved" && E.isLeft(settled.value)
      ? { value: settled.value.left }
      : undefined;

/** What went wrong with the run's result, if anything. */
function checkRun(
  world: World,
  settled: Settled<E.Either<unknown, number>>,
  logged: number,
): string | undefined {
  const { workload } = world;

  if (settled.tag === "hung" || settled.tag === "slow") {
    return `the run didn't settle: ${settledAs(settled)}`;
  }

  if (workload.invalid !== null) {
    if (world.fnCalled || world.creates > 0) {
      return `the options were invalid (${workload.invalid}), but the pool ran`;
    }
    const failure = failedWith(settled);
    return settled.tag === "resolved" &&
      failure !== undefined &&
      isError(failure.value) &&
      /^(Tarn|fp-ts-pool): /.test(failure.value.message)
      ? undefined
      : `the options were invalid (${workload.invalid}), but the run ${settledAs(settled)}`;
  }

  // a defect of fn wins over every release, as in fp-ts-bracket
  if (workload.fn !== "right" && workload.fn !== "left") {
    return settled.tag === "rejected" && settled.defect === world.fnFailure
      ? undefined
      : `fn ${workload.fn === "reject" ? "rejected" : "threw"}, but the run ${settledAs(settled)}`;
  }

  const failure = failedWith(settled);
  const isFn = failure?.value === world.fnFailure;
  const isKnown =
    failure !== undefined &&
    (among(world.destroyFailures, failure.value) ||
      (settled.tag === "resolved" &&
        isError(failure.value) &&
        failure.value.message === destroyTimedOut));

  if (workload.log === "absent") {
    // without a log, which failures the pool knew of when it closed can't be
    // told, only that a run that failed did so with one of them
    return failure === undefined || isFn || isKnown
      ? undefined
      : `the run ${settledAs(settled)}, which neither fn nor a destroy failed with`;
  }

  const destroyFailures = (log: ReadonlyArray<string>) =>
    log
      .filter((line) => line.startsWith(destroyFailed))
      .map((line) => line.slice(destroyFailed.length));

  // log hears of every failure, even of a destroy that ran after the pool
  // closed, which is all it can hear of
  const all = destroyFailures(world.log).filter((f) => f !== destroyTimedOut);
  if (all.length !== world.destroyFailures.length) {
    return `${String(world.destroyFailures.length)} destroys failed, but log heard of ${String(all.length)}`;
  }

  // what the pool knew of when it closed
  const first = destroyFailures(world.log.slice(0, logged)).at(0);
  if (first !== undefined) {
    return failure === undefined
      ? `a destroy failed (${first}), but the run returned Right`
      : isKnown && describe(failure.value) === first
        ? undefined
        : `the first destroy failure was ${first}, but the run ${settledAs(settled)}`;
  }

  return workload.fn === "right"
    ? settled.tag === "resolved" &&
      E.isRight(settled.value) &&
      settled.value.right === workload.jobs.length
      ? undefined
      : `nothing failed to destroy, so the run should be fn's Right, but it ${settledAs(settled)}`
    : settled.tag === "resolved" && isFn
      ? undefined
      : `nothing failed to destroy, so the run should be fn's Left, but it ${settledAs(settled)}`;
}

const settledAs = (settled: Settled<E.Either<unknown, number>>): string => {
  switch (settled.tag) {
    case "hung":
      return `hung at ${String(settled.at)} fake ms`;
    case "slow":
      return "ran out of steps";
    case "rejected":
      return `rejected with ${describe(settled.defect)}`;
    case "resolved":
      return E.isLeft(settled.value)
        ? `returned Left ${describe(settled.value.left)}`
        : `returned Right ${String(settled.value.right)}`;
  }
};

/** Runs the workload of `world` on the fake clock and checks it. */
async function check(world: World): Promise<Array<string> | "slow"> {
  const { workload } = world;
  const problems: Array<string> = [];
  const run = pipe(pool(world.options()), B.use(world.fn));

  // the world as the run settles, before any timer fires: a create still
  // running when the pool closed can settle in the same fake ms, after the
  // run, and tarn destroys its resource then
  let logged = 0;
  let destroying = 0;
  let destroyedBySettle = new Map<unknown, number>();
  const snapshot = () => {
    logged = world.log.length;
    destroying = world.destroying;
    destroyedBySettle = new Map(world.destroyed);
  };
  const running = run();
  running.then(snapshot, snapshot);

  const settled = await runClock(running);
  if (
    settled.tag === "slow" ||
    (settled.tag === "hung" &&
      settled.at > runLimit &&
      outlasts(workload.options))
  ) {
    return "slow";
  }
  // tarn's timers: the world's calls may outlive the run, when tarn gave up
  // on a destroy or a create that took too long, and so may jobs fn didn't
  // wait for
  const timers = vi.getTimerCount() - world.inFlight;

  // let the calls tarn gave up on finish, and tarn destroy what they create
  const drained =
    (await drain(() => world.inFlight === 0)) &&
    (await drain(() => world.created.every((r) => world.destroyed.has(r))));
  if (!drained) {
    return "slow";
  }

  problems.push(...world.violations);

  if (world.peak > workload.options.max) {
    problems.push(
      `${String(world.peak)} resources in use at once, with max ${String(workload.options.max)}`,
    );
  }

  const created = new Map<unknown, number>();
  for (const resource of world.created) {
    created.set(resource, (created.get(resource) ?? 0) + 1);
  }
  for (const [resource, times] of created) {
    const destroyed = world.destroyed.get(resource) ?? 0;
    if (destroyed !== times) {
      problems.push(
        `resource ${describe(resource)} created ${String(times)} times, destroyed ${String(destroyed)} times`,
      );
    }
  }

  // a resource a job used came back to the pool, so the pool destroys it
  // before its release ends; with values that repeat, a resource created
  // late may have the same value
  if (settled.tag !== "hung" && distinct(workload.resources)) {
    for (const resource of new Set(world.used.flatMap((r) => r ?? []))) {
      if (!destroyedBySettle.has(resource)) {
        problems.push(
          `resource ${describe(resource)}, which a job used, wasn't destroyed by the time the run settled`,
        );
      }
    }
  }

  if (settled.tag !== "hung") {
    workload.jobs.forEach((_, i) => {
      const problem = checkJob(world, i);
      if (problem !== undefined) {
        problems.push(problem);
      }
    });
  }

  // the pool's release waits destroyTimeoutMillis for a destroy, so one
  // still running once the run settled was reported as timed out
  if (settled.tag !== "hung" && workload.log !== "absent") {
    const timedOutDestroys = world.log
      .slice(0, logged)
      .filter((line) => line === `${destroyFailed}${destroyTimedOut}`).length;
    if (destroying > timedOutDestroys) {
      problems.push(
        `${String(destroying)} destroys still running once the run settled, but ${String(timedOutDestroys)} reported as timed out`,
      );
    }
  }

  const run_ = checkRun(world, settled, logged);
  if (run_ !== undefined) {
    problems.push(run_);
  }

  if (settled.tag !== "hung" && timers > 0) {
    problems.push(
      `${String(timers)} timers still running after the run settled`,
    );
  }

  return problems;
}

group("random workloads", () => {
  test("every resource is handed to one job at a time, at most max at once, destroyed once, and every failure reported", () =>
    hegel.testAsync(async (tc) => {
      const workload = drawWorkload(tc);
      tally(tc, workload);
      const world = new World(workload);
      const unhandled = catchUnhandled();
      const restore = fakeClock();

      let outcome: Array<string> | "slow";
      let caught: Array<unknown>;
      try {
        outcome = await check(world);
      } finally {
        restore();
        await new Promise((resolve) => setImmediate(resolve));
        caught = unhandled.stop();
      }

      if (outcome === "slow") {
        // more timers than a test case may fire, as with a reap interval of
        // 1 ms over a long run: not a failure, and too slow to search
        tc.event("too slow to run");
        return tc.reject();
      }

      const problems = [
        ...outcome,
        ...caught.map((reason) => `unhandled rejection: ${describe(reason)}`),
      ];
      if (problems.length > 0) {
        throw new Error(problems.join("\n"));
      }
    }));
});
