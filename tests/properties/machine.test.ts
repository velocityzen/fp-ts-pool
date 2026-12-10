import * as hegel from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Bracket as B } from "fp-ts-bracket";
import { pipe } from "fp-ts/lib/function.js";
import type * as TE from "fp-ts/lib/TaskEither.js";
import { describe as group, test, vi } from "vitest";
import { pool } from "../../lib/index.js";
import {
  catchUnhandled,
  describe,
  realTurn,
  shapes,
  weighted,
} from "./support.js";
import {
  drawChaos,
  drawPool,
  fakeClock,
  flush,
  nextTimer,
  outcomes,
  type Pending,
  type PoolSetup,
  poolOptions,
  type Task,
  World,
} from "./world.js";

// MM-1267 and MM-1268: the pool as a state machine over a controlled world.
// Each resource's acquire and release, and each job's use, wait until a rule
// settles them, and time moves only when a rule advances the clock. As each
// event happens the world checks it against the pool's rules, and after
// every step it checks the whole of it: see world.ts.
//
// Runs can run side by side: runs of one pool's TaskEither, or pools of
// their own, each with its own options and kind of resource. Each keeps its
// own resources, max and timeouts: the world tells them apart with
// AsyncLocalStorage.

interface State {
  readonly world: World;
  /** starts another run: of the one pool, or of a pool of its own */
  readonly another: (tc: TestCase) => void;
  readonly maxRuns: number;
}

/** One of `items`, drawn when there's a choice. */
function pick<A>(tc: TestCase, items: ReadonlyArray<A>, label: string): A {
  const i =
    items.length === 1
      ? 0
      : tc.draw(
          gs.integers({ minValue: 0, maxValue: items.length - 1 }),
          label,
        );
  return items[i];
}

/** Starts a job in one of the runs `which` picks. */
async function startJob(
  tc: TestCase,
  world: World,
  which: (run: World["runs"][number]) => boolean,
): Promise<void> {
  const runs = world.runs.filter(which);
  tc.assume(runs.length > 0);
  const run = pick(tc, runs, "run");
  const takes = tc.draw(gs.integers({ minValue: 1, maxValue: 2 }), "takes");
  const together = tc.draw(
    takes === 1
      ? gs.sampledFrom(["alone", "at once"] as const)
      : gs.sampledFrom(["at once", "in turn"] as const),
    "how",
  );
  const throws = tc.draw(weighted(world.chaos, false, [true]), "use throws")
    ? tc.draw(shapes, "with")
    : null;
  // a use the pool calls as it is, whose task isn't a proper TaskEither:
  // through fp-ts-bracket, it would be fp-ts-bracket's to cope with
  const task =
    together === "alone" && throws === null
      ? tc.draw(
          weighted<Task>(world.chaos, "promise", [
            "calls back twice",
            "no promise",
          ]),
          "task",
        )
      : "promise";
  world.startJob(run, takes, together, throws, task);
  await flush(world);
}

/** Settles `call` as drawn, or as a success. */
async function settle(
  tc: TestCase,
  world: World,
  call: Pending,
  how: "as drawn" | "succeeds" = "as drawn",
): Promise<void> {
  world.pending.splice(world.pending.indexOf(call), 1);
  const outcome =
    how === "succeeds"
      ? "right"
      : tc.draw(outcomes(world.chaos, call.kind), call.label);
  const shape = outcome === "right" ? "error" : tc.draw(shapes, "with");
  call.settle(outcome, shape);
  await flush(world);
}

const machine: hegel.stateful.StateMachine<State> = {
  rules: {
    startRun: async (tc, { world, another, maxRuns }) => {
      tc.assume(world.runs.length < maxRuns);
      another(tc);
      await flush(world);
    },

    startJob: {
      weight: 4,
      apply: async (tc: TestCase, { world }: State) => {
        await startJob(tc, world, (r) => r.acquire !== undefined && !r.closing);
      },
    },

    // a job that asks once its run's pool has closed; a couple are enough
    lateJob: async (tc, { world }) => {
      await startJob(
        tc,
        world,
        (r) =>
          r.acquire !== undefined &&
          r.closing &&
          world.jobs.filter((j) => j.run === r && j.late).length < 2,
      );
    },

    // Three ways to settle a call, so that a test case seldom has none: swarm
    // testing turns off a random subset of the rules in each

    settle: {
      weight: 6,
      apply: async (tc: TestCase, { world }: State) => {
        tc.assume(world.pending.length > 0);
        await settle(tc, world, pick(tc, world.pending, "which"));
      },
    },

    settleOldest: {
      weight: 3,
      apply: async (tc: TestCase, { world }: State) => {
        tc.assume(world.pending.length > 0);
        await settle(tc, world, world.pending[0]);
      },
    },

    succeed: {
      weight: 3,
      apply: async (tc: TestCase, { world }: State) => {
        tc.assume(world.pending.length > 0);
        await settle(tc, world, pick(tc, world.pending, "which"), "succeeds");
      },
    },

    advance: {
      weight: 3,
      apply: async (tc: TestCase, { world }: State) => {
        // 0: to the next timer, however far. Always possible, so that a
        // machine whose runs are all done has something to do
        const ms = tc.draw(
          gs.oneOf(
            gs.just(0),
            gs.integers({ minValue: 1, maxValue: 250 }),
            gs.integers({ minValue: 1, maxValue: 5_000 }),
          ),
          "ms",
        );
        if (ms === 0) {
          await nextTimer();
        } else {
          await vi.advanceTimersByTimeAsync(ms);
        }
        await flush(world);
      },
    },

    close: async (tc, { world }) => {
      // a run closes once it has had a job
      const open = world.runs.filter(
        (r) =>
          r.acquire !== undefined &&
          !r.closing &&
          world.jobs.some((j) => j.run === r),
      );
      tc.assume(open.length > 0);
      const run = pick(tc, open, "run");
      const outcome = tc.draw(outcomes(world.chaos), "fn");
      const shape = outcome === "right" ? "error" : tc.draw(shapes, "with");
      world.close(run, outcome, shape);
      await flush(world);
    },
  },

  invariants: {
    safe: {
      alwaysCheck: true,
      check: (_tc, { world }) => {
        world.check();
      },
    },
  },
};

/** Records what kind of pools ran, for the statistics. */
function tally(tc: TestCase, world: World): void {
  tc.event(`chaos ${String(world.chaos)}`);
  const setups = new Set(world.runs.map((run) => run.setup));
  for (const setup of setups) {
    tc.event(`resources: ${setup.kind}`);
    tc.eventValue("max", setup.max);
    const { timeout } = setup;
    if (timeout?.acquire !== undefined) {
      tc.event("an acquire timeout");
    }
    if (timeout?.use !== undefined && timeout.use !== Infinity) {
      tc.event("a use timeout");
    }
    if (timeout?.release !== undefined) {
      tc.event("a release timeout");
    }
    if (setup.useTwice) {
      tc.event("a bracket that calls use twice");
    }
  }
  const differ = (key: (setup: PoolSetup) => unknown): boolean =>
    new Set([...setups].map(key)).size > 1;
  if (differ((setup) => setup.max)) {
    tc.event("pools with different max");
  }
  if (differ((setup) => JSON.stringify(setup.timeout ?? null))) {
    tc.event("pools with different timeouts");
  }
  if (differ((setup) => setup.kind)) {
    tc.event("pools with different resources");
  }
}

async function runMachine(
  tc: TestCase,
  runs: {
    readonly first: number;
    readonly most: number;
    /** one pool for every run, or a pool of its own for each */
    readonly pools: "one" | "each its own";
  },
): Promise<void> {
  const world = new World(drawChaos(tc));
  const poolOf = (setup: PoolSetup): TE.TaskEither<unknown, unknown> =>
    pipe(pool(world.resource, poolOptions(setup)), B.use(world.fn));
  let another: State["another"];
  if (runs.pools === "one") {
    const setup = drawPool(tc);
    const task = poolOf(setup);
    another = () => {
      world.startRun(setup, task);
    };
  } else {
    another = (tc) => {
      const setup = drawPool(tc);
      world.startRun(setup, poolOf(setup));
    };
  }
  const unhandled = catchUnhandled();
  const restore = fakeClock();

  let outcome: Array<string> | "slow";
  let caught: Array<unknown>;
  try {
    for (let i = 0; i < runs.first; i++) {
      another(tc);
    }
    await flush(world);
    await hegel.stateful.runAsync(tc, machine, {
      world,
      another,
      maxRuns: runs.most,
    });
    outcome = await world.finish();
  } finally {
    restore();
    await realTurn();
    caught = unhandled.stop();
  }

  tally(tc, world);
  tc.eventValue("runs", world.runs.length);
  tc.eventValue("jobs", world.jobs.length);
  for (const what of world.seen.keys()) {
    tc.event(what);
  }
  if (outcome === "slow") {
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
}

group("the pool as a state machine", () => {
  test("one run lends each resource to one job at a time, in the order they asked, and accounts for every one", () =>
    hegel.testAsync((tc) =>
      runMachine(tc, { first: 1, most: 1, pools: "one" }),
    ));

  test("concurrent runs of one pool keep to their own resources and their own max", () =>
    hegel.testAsync((tc) =>
      runMachine(tc, { first: 2, most: 4, pools: "one" }),
    ));

  test("pools side by side, each with its own options and resources, keep to their own", () =>
    hegel.testAsync((tc) =>
      runMachine(tc, { first: 2, most: 4, pools: "each its own" }),
    ));
});
