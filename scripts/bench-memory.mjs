// Looks for memory leaks in the built package: `npm run bench:memory` builds
// it first. Each case repeats the same work in rounds, collects garbage after
// each round, and shows how much the heap grew per operation: about 0 when
// the pool lets go of everything it is done with. scripts/bench.mjs shows
// what an acquire allocates; this shows what stays.
//
//   npm run bench:memory -- [--filter <regex>]
//
// --filter   only cases whose name matches
//
// The first case leaks one small object per operation on purpose, to show
// that a leak would be seen. It always runs. Each case has a process of its
// own, so what one leaves behind, such as a timer that frees memory once it
// fires, can't hide what another does.
//
// Exits with 1 if the heap grew in any other case, and 2 if nothing can be
// said: the leak on purpose went unseen, a case failed to run, or no case
// matches the filter.
import { fork } from "node:child_process";
import { once } from "node:events";
import { availableParallelism } from "node:os";
import { setImmediate, setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import * as E from "fp-ts/lib/Either.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { pipe } from "fp-ts/lib/function.js";
import { Bracket as B } from "fp-ts-bracket";
import { withPool } from "fp-ts-pool";

const { values: args } = parseArgs({
  options: {
    filter: { type: "string" },
    // the case a process of its own runs; the script sets it itself
    case: { type: "string" },
  },
});

/** operations in a round */
const OPS = 2_000;
const warmupRounds = 60;
const rounds = 40;
/**
 * The most the heap may grow, in bytes per operation. The smallest object
 * takes 16 bytes or more, so one left behind by every operation is over it.
 */
const limit = 4;
/**
 * Timeouts that no case runs into. A timer that a closed pool left behind
 * frees what it held once it fires, which would hide the leak.
 */
const long = { acquire: 60_000, use: 60_000, release: 60_000 };

// ---------------------------------------------------------------------------
// resources and uses

const never = () => new Promise(() => {});

let next = 0;
const create = () => TE.right({ id: (next += 1) });
const destroy = () => TE.right(undefined);
const resource = B.Bracket(() => create()(), destroy);

const failing = B.Bracket(TE.left("no resource"), destroy);
const neverArrives = B.Bracket(never, destroy);
const neverReleased = B.Bracket(
  () => create()(),
  () => never,
);

/** resources that arrive only once `arrival` resolves */
let arrival = Promise.withResolvers();
const late = B.Bracket(() => arrival.promise.then(create()), destroy);

const use = (r) => TE.right(r.id);

/** n jobs at once, each of which must end with `tag` */
async function jobs(acquire, tag, use, n = OPS) {
  const results = await Promise.all(
    Array.from({ length: n }, () => pipe(acquire(), B.use(use))()),
  );
  for (const result of results) {
    expect(result, tag);
  }
}

/** Checks how a TaskEither ended, so that a case measures what it says. */
function expect(result, tag) {
  const ended =
    result._tag === "Right" ? "Right" : (result.left._tag ?? result.left);
  if (ended !== tag) {
    throw new Error(`expected ${tag}, not ${JSON.stringify(result)}`);
  }
}

// ---------------------------------------------------------------------------
// cases: each calls `measure` with one round of its work

/** Runs every round in one pool, which stays open throughout. */
const onePool = (resource, options, round) => async (measure) => {
  const run = withPool(
    resource,
    options,
  )((acquire) => async () => {
    await measure(() => round(acquire));
    return E.right(undefined);
  });
  expect(await run(), "Right");
};

/** Opens and closes a pool for each operation, all at once. */
const poolPerOperation = (resource, options, tag, fn) => (measure) =>
  measure(async () => {
    const run = withPool(resource, options)(fn);
    const results = await Promise.all(Array.from({ length: OPS }, () => run()));
    for (const result of results) {
      expect(result, tag);
    }
  });

const oneAtATime = async (acquire) => {
  for (let i = 0; i < OPS; i++) {
    expect(await pipe(acquire(), B.use(use))(), "Right");
  }
};

/** what the leak on purpose keeps: a list of every operation so far */
let kept;

const control = [
  "a leak on purpose",
  onePool(resource, { max: 1 }, async (acquire) => {
    await oneAtATime(acquire);
    for (let i = 0; i < OPS; i++) {
      kept = { kept };
    }
  }),
];

const cases = [
  ["one acquire at a time", onePool(resource, { max: 1 }, oneAtATime)],
  [
    "acquires at once, every timeout set",
    onePool(resource, { max: 10, timeout: long }, (acquire) =>
      jobs(acquire, "Right", use),
    ),
  ],
  [
    "uses that fail",
    onePool(resource, { max: 10 }, (acquire) =>
      jobs(acquire, "failed", () => TE.left("failed")),
    ),
  ],
  [
    "uses that throw",
    onePool(resource, { max: 10 }, async (acquire) => {
      const results = await Promise.allSettled(
        Array.from({ length: OPS }, () =>
          pipe(
            acquire(),
            B.use(() => () => Promise.reject("thrown")),
          )(),
        ),
      );
      if (results.some((r) => r.reason !== "thrown")) {
        throw new Error("expected every use to throw");
      }
    }),
  ],
  [
    "acquires that time out waiting",
    onePool(resource, { max: 1, timeout: { acquire: 1 } }, async (acquire) => {
      // one job holds the only resource until every other has timed out
      const held = pipe(
        acquire(),
        B.use(() => async () => {
          await jobs(acquire, "AcquireTimeout", use);
          return E.right(undefined);
        }),
      );
      expect(await held(), "Right");
    }),
  ],
  [
    "uses that time out, then end",
    onePool(resource, { max: 200, timeout: { use: 1 } }, async (acquire) => {
      const { promise, resolve } = Promise.withResolvers();
      await jobs(acquire, "UseTimeout", () => () => promise);
      resolve(E.right(undefined));
    }),
  ],
  [
    "uses that time out and never end",
    onePool(resource, { max: 200, timeout: { use: 1 } }, (acquire) =>
      jobs(acquire, "UseTimeout", () => never),
    ),
  ],
  [
    "resources that fail to open",
    onePool(failing, { max: 10 }, (acquire) =>
      jobs(acquire, "no resource", use),
    ),
  ],
  [
    "resources that arrive too late",
    onePool(late, { max: OPS, timeout: { acquire: 1 } }, async (acquire) => {
      arrival = Promise.withResolvers();
      await jobs(acquire, "AcquireTimeout", use);
      // the resources' own acquires started just after the jobs, so by now
      // the pool has stopped waiting for them too, or is about to
      await setTimeout(5);
      arrival.resolve();
    }),
  ],
  [
    "resources that never arrive",
    onePool(neverArrives, { max: OPS, timeout: { acquire: 1 } }, (acquire) =>
      jobs(acquire, "AcquireTimeout", use),
    ),
  ],
  [
    "a pool per run",
    poolPerOperation(resource, { max: 1, timeout: long }, "Right", (acquire) =>
      pipe(acquire(), B.use(use)),
    ),
  ],
  [
    "a pool per run, closed with an acquire waiting",
    poolPerOperation(resource, { max: 1, timeout: long }, "Right", (acquire) =>
      pipe(
        acquire(),
        B.use(() => {
          void pipe(acquire(), B.use(use))();
          return TE.right(undefined);
        }),
      ),
    ),
  ],
  [
    "a pool per run, whose release never ends",
    poolPerOperation(
      neverReleased,
      { max: 1, timeout: { ...long, release: 1 } },
      "ReleaseTimeout",
      (acquire) => pipe(acquire(), B.use(use)),
    ),
  ],
];

// ---------------------------------------------------------------------------
// harness

/** The bytes in use once everything unreachable is gone. */
async function heapUsed() {
  for (let i = 0; i < 2; i++) {
    // lets what the round left running, such as a release, end first
    await setImmediate();
    globalThis.gc();
  }
  return getHeapStatistics().used_heap_size;
}

/**
 * The growth per round: the median slope between any two rounds, which one
 * jump, such as code being compiled, hardly moves.
 */
function growth(heap) {
  const slopes = [];
  for (let i = 0; i < heap.length; i++) {
    for (let j = i + 1; j < heap.length; j++) {
      slopes.push((heap[j] - heap[i]) / (j - i));
    }
  }
  slopes.sort((a, b) => a - b);
  return slopes[Math.floor(slopes.length / 2)];
}

/** Runs a case, and returns how many bytes an operation left behind. */
async function bytesKept(work) {
  const heap = new Float64Array(rounds);
  await work(async (round) => {
    // the heap grows until the JIT settles
    for (let i = 0; i < warmupRounds; i++) {
      await round();
    }
    for (let i = 0; i < rounds; i++) {
      await round();
      heap[i] = await heapUsed();
    }
  });
  return growth(heap) / OPS;
}

/** Runs a case in a process of its own, which sends back what it measured. */
async function isolated(name) {
  const child = fork(import.meta.filename, ["--case", name], {
    execArgv: ["--expose-gc"],
  });
  let bytes;
  child.once("message", (message) => {
    bytes = message;
  });
  const [code] = await once(child, "close");
  if (code !== 0 || typeof bytes !== "number") {
    console.error(`\n"${name}" failed to run`);
    process.exit(2);
  }
  return bytes;
}

const show = (name, bytes, verdict) => {
  // adding 0 turns -0 into 0
  const shown = (Math.round(bytes * 10) / 10 + 0).toFixed(1);
  console.log(`  ${name.padEnd(48)} ${shown.padStart(8)} B  ${verdict}`);
};

async function main() {
  const filter = args.filter ? new RegExp(args.filter, "i") : undefined;
  const names = cases
    .map(([name]) => name)
    .filter((name) => !filter || filter.test(name));
  if (names.length === 0) {
    console.error(`no case matches ${args.filter}`);
    process.exit(2);
  }

  console.log(
    `\nheap growth per operation, over ${rounds} rounds of ${OPS.toLocaleString("en")} (limit ${limit} B)`,
  );
  const [controlName] = control;
  const seen = await isolated(controlName);
  show(controlName, seen, seen > limit ? "seen, as it must be" : "NOT SEEN");
  if (seen <= limit) {
    console.error("\na leak on purpose went unseen, so the rest says nothing");
    process.exit(2);
  }

  // a few at a time, with cores to spare: some cases wait on timers
  const atOnce = Math.max(1, Math.min(4, availableParallelism() >> 1));
  let leaks = 0;
  for (let i = 0; i < names.length; i += atOnce) {
    const batch = names.slice(i, i + atOnce);
    const results = await Promise.all(batch.map(isolated));
    batch.forEach((name, j) => {
      const leaked = results[j] > limit;
      leaks += leaked ? 1 : 0;
      show(name, results[j], leaked ? "LEAKS" : "ok");
    });
  }

  console.log(
    leaks === 0
      ? `\nno leaks in ${names.length} cases`
      : `\n${leaks} of ${names.length} cases leak`,
  );
  process.exit(leaks > 0 ? 1 : 0);
}

if (args.case === undefined) {
  await main();
} else {
  const [, work] = [control, ...cases].find(([name]) => name === args.case);
  const bytes = await bytesKept(work);
  process.send(bytes, () => process.exit(0));
}
