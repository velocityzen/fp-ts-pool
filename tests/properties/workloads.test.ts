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
  drain,
  drawWorkload,
  fakeClock,
  type JobResult,
  runClock,
  type Settled,
  World,
} from "./support.js";

// MM-1266: random workloads on a fake clock. Each job acquires a resource,
// holds it and ends as drawn, and every create, validate and destroy
// succeeds, fails, throws or rejects after a drawn time. Whatever happens,
// the pool must hand each resource to one job at a time, never more than
// max at once, destroy every resource exactly once, report what failed and
// settle.

const timedOut =
  /^fp-ts-pool: no resource after (\d+) ms, with (\d+) of (\d+) in use$/;
const destroyFailed = "fp-ts-pool: destroy failed: ";

/** What went wrong with job `i`, if anything. */
function checkJob(world: World, i: number): string | undefined {
  const job = world.workload.jobs.at(i);
  const result = world.results[i];
  const resource = world.used[i];
  const options = world.workload.options;
  const name = `job ${String(i)}`;

  if (job === undefined || result === undefined) {
    return `${name} never settled`;
  }

  if (resource !== undefined) {
    const failure = world.jobFailure(job, i);
    const expected: JobResult =
      job.outcome === "right"
        ? {
            tag: "settled",
            result: E.right(`job ${String(i)} used ${String(resource)}`),
          }
        : job.outcome === "left"
          ? { tag: "settled", result: E.left(failure) }
          : { tag: "rejected", defect: failure };

    const same =
      result.tag === expected.tag &&
      (result.tag === "rejected"
        ? result.defect === (expected as typeof result).defect
        : E.isLeft(result.result)
          ? E.isLeft((expected as typeof result).result) &&
            result.result.left ===
              ((expected as typeof result).result as E.Left<unknown>).left
          : E.isRight((expected as typeof result).result) &&
            result.result.right ===
              ((expected as typeof result).result as E.Right<unknown>).right);

    return same
      ? undefined
      : `${name} used ${String(resource)} and ended ${show(result)}, not as its use did (${job.outcome})`;
  }

  // the job never got a resource: its acquire failed
  if (result.tag === "rejected") {
    return options.propagateCreateError &&
      world.createDefects.includes(result.defect)
      ? undefined
      : `${name} rejected with ${describe(result.defect)}, which no create threw`;
  }

  if (E.isRight(result.result)) {
    return `${name} got a Right without using a resource`;
  }

  const left = result.result.left;
  if (options.propagateCreateError && world.createLefts.includes(left)) {
    return undefined;
  }

  const match = left instanceof Error ? timedOut.exec(left.message) : null;
  if (left instanceof Error && match !== null) {
    const waited = Number(match[1]);
    const inUse = Number(match[2]);
    const max = Number(match[3]);
    const cause = left.cause;

    if (max !== options.max || inUse > max) {
      return `${name}: ${left.message}, with max ${String(options.max)}`;
    }
    if (waited > options.acquireTimeoutMillis) {
      return `${name} waited ${String(waited)} ms, past acquireTimeoutMillis`;
    }
    // only a create that timed out ends a wait early, and only when create
    // failures reach the acquire
    if (
      waited < options.acquireTimeoutMillis &&
      !options.propagateCreateError
    ) {
      return `${name} timed out after ${String(waited)} ms, before acquireTimeoutMillis`;
    }
    if (
      !(cause instanceof TimeoutError) &&
      !world.createLefts.includes(cause) &&
      !world.createDefects.includes(cause)
    ) {
      return `${name} timed out with cause ${describe(cause)}, which no create failed with`;
    }
    return undefined;
  }

  return `${name} failed with ${describe(left)}, which isn't a create failure or a timeout`;
}

const show = (result: JobResult): string =>
  result.tag === "rejected"
    ? `rejected with ${describe(result.defect)}`
    : E.isLeft(result.result)
      ? `Left ${describe(result.result.left)}`
      : `Right ${describe(result.result.right)}`;

/** What went wrong with the run's result, if anything. */
function checkRun(
  world: World,
  settled: Settled<E.Either<unknown, number>>,
  logged: number,
): string | undefined {
  if (settled.tag === "hung") {
    return `the run didn't settle: hung at ${String(settled.at)} fake ms`;
  }

  const destroyFailures = (log: ReadonlyArray<string>) =>
    log
      .filter((line) => line.startsWith(destroyFailed))
      .map((line) => line.slice(destroyFailed.length));

  // log hears of every failure, even of a destroy that ran after the pool
  // closed, which is all it can hear of
  const all = destroyFailures(world.log).filter(
    (f) => f !== "fp-ts-pool: destroy timed out",
  );
  if (all.length !== world.destroyFailures.length) {
    return `${String(world.destroyFailures.length)} destroys failed, but log heard of ${String(all.length)}`;
  }

  // what the pool knew of when it closed
  const failures = destroyFailures(world.log.slice(0, logged));

  // a defect of fn wins over every release, as in fp-ts-bracket
  if (world.workload.fn === "reject") {
    return settled.tag === "rejected" && settled.defect === world.fnFailure
      ? undefined
      : `fn rejected, but the run ${settledAs(settled)}`;
  }

  const first = failures.at(0);
  if (first !== undefined) {
    const value =
      settled.tag === "rejected"
        ? settled.defect
        : E.isLeft(settled.value)
          ? settled.value.left
          : undefined;
    const known =
      world.destroyFailures.includes(value) ||
      (settled.tag === "resolved" &&
        value instanceof Error &&
        value.message === "fp-ts-pool: destroy timed out");

    return settled.tag === "resolved" && E.isRight(settled.value)
      ? `a destroy failed (${first}), but the run returned Right`
      : known && describe(value) === first
        ? undefined
        : `the first destroy failure was ${first}, but the run ${settledAs(settled)}`;
  }

  const expected =
    world.workload.fn === "right"
      ? E.right(world.workload.jobs.length)
      : E.left(world.fnFailure);
  return settled.tag === "resolved" &&
    E.isLeft(settled.value) === E.isLeft(expected) &&
    (E.isLeft(settled.value)
      ? settled.value.left === (expected as E.Left<unknown>).left
      : settled.value.right === (expected as E.Right<number>).right)
    ? undefined
    : `nothing failed to destroy, so the run should be fn's ${world.workload.fn}, but it ${settledAs(settled)}`;
}

const settledAs = (settled: Settled<E.Either<unknown, number>>): string =>
  settled.tag === "hung"
    ? "hung"
    : settled.tag === "rejected"
      ? `rejected with ${describe(settled.defect)}`
      : E.isLeft(settled.value)
        ? `returned Left ${describe(settled.value.left)}`
        : `returned Right ${String(settled.value.right)}`;

group("random workloads", () => {
  test("every resource is handed to one job at a time, at most max at once, destroyed once, and every failure reported", () =>
    hegel.testAsync(async (tc) => {
      const workload = drawWorkload(tc);
      const world = new World(workload);
      const problems: Array<string> = [];
      const unhandled = catchUnhandled();
      const restore = fakeClock();

      try {
        const run = pipe(pool(world.options()), B.use(world.fn));

        // the world as the run settles, before any timer fires: a create
        // still running when the pool closed can settle in the same fake ms,
        // after the run, and tarn destroys its resource then
        let logged = 0;
        let destroying = 0;
        let destroyedBySettle = new Map<number, number>();
        const snapshot = () => {
          logged = world.log.length;
          destroying = world.destroying;
          destroyedBySettle = new Map(world.destroyed);
        };
        const running = run();
        running.then(snapshot, snapshot);

        const settled = await runClock(running);
        // tarn's timers: the world's calls may outlive the run, when tarn
        // gave up on a destroy or a create that took too long
        const timers = vi.getTimerCount() - world.inFlight;

        // let the calls tarn gave up on finish, and tarn destroy what they
        // create
        await drain(() => world.inFlight === 0);
        await drain(() => world.created.every((r) => world.destroyed.has(r)));

        problems.push(...world.violations);

        if (world.peak > workload.options.max) {
          problems.push(
            `${String(world.peak)} resources in use at once, with max ${String(workload.options.max)}`,
          );
        }

        for (const resource of world.created) {
          const times = world.destroyed.get(resource) ?? 0;
          if (times !== 1) {
            problems.push(
              `resource ${String(resource)} destroyed ${String(times)} times`,
            );
          }
        }

        // a resource a job used came back to the pool, so the pool destroys
        // it before its release ends
        for (const resource of new Set(world.used)) {
          if (
            resource !== undefined &&
            settled.tag !== "hung" &&
            !destroyedBySettle.has(resource)
          ) {
            problems.push(
              `resource ${String(resource)}, which a job used, wasn't destroyed by the time the run settled`,
            );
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

        // the pool's release waits destroyTimeoutMillis for a destroy, so
        // one still running once the run settled was reported as timed out
        const timedOutDestroys = world.log
          .slice(0, logged)
          .filter(
            (line) => line === `${destroyFailed}fp-ts-pool: destroy timed out`,
          ).length;
        if (settled.tag !== "hung" && destroying > timedOutDestroys) {
          problems.push(
            `${String(destroying)} destroys still running once the run settled, but ${String(timedOutDestroys)} reported as timed out`,
          );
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
      } finally {
        restore();
      }

      await new Promise((resolve) => setImmediate(resolve));
      for (const reason of unhandled.stop()) {
        problems.push(`unhandled rejection: ${describe(reason)}`);
      }

      if (problems.length > 0) {
        throw new Error(problems.join("\n"));
      }
    }));
});
