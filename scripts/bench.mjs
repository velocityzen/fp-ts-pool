// Throughput benchmarks against the built package: `npm run bench` builds it
// first. A group's first case is its baseline, the same work done with tarn
// by hand, so the ratio column is the cost of the adapter. The table shows
// each case's median time and allocation per unit (an acquire, or a run),
// and its time relative to that baseline.
//
//   npm run bench -- [--filter <regex>] [--quick] [--save <file>] [--compare <file>]
//
// --filter   only cases whose "group / name" matches
// --quick    fewer samples, for a fast look
// --save     write the results as JSON
// --compare  show each case's change against results saved earlier
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { parseArgs } from "node:util";
import { getHeapStatistics } from "node:v8";
import * as E from "fp-ts/lib/Either.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { pipe } from "fp-ts/lib/function.js";
import { Bracket as B } from "fp-ts-bracket";
import { Pool } from "tarn";
import { pool, withPool } from "fp-ts-pool";

const { values: args } = parseArgs({
  options: {
    filter: { type: "string" },
    quick: { type: "boolean", default: false },
    save: { type: "string" },
    compare: { type: "string" },
  },
});

// ---------------------------------------------------------------------------
// resources: creating, destroying and using one costs a resolved promise, so
// what is measured is tarn's work and the adapter's

let next = 0;
const create = () => TE.right({ id: (next += 1) });
const destroy = () => TE.right(undefined);
const validate = () => TE.right(true);
const use = (r) => TE.right(r.id);

const nativeOptions = (max) => ({
  create: () => Promise.resolve({ id: (next += 1) }),
  destroy: () => Promise.resolve(),
  min: 0,
  max,
});

const options = (max) => ({ create, destroy, min: 0, max });

/** one run of a pool: open it, do `work` with acquire, close it */
const withTarn = async (max, work, extra = {}) => {
  const tarn = new Pool({ ...nativeOptions(max), ...extra });
  try {
    return await work(tarn);
  } finally {
    await tarn.destroy();
  }
};

/** take a resource from tarn, use it and give it back */
const nativeUse = async (tarn) => {
  const r = await tarn.acquire().promise;
  try {
    return r.id;
  } finally {
    tarn.release(r);
  }
};

/** tarn in a bare B.Bracket: what fp-ts-bracket costs, without the adapter */
const tarnBracket = (tarn) =>
  B.Bracket(
    () => tarn.acquire().promise.then(E.right),
    (r) => () => {
      tarn.release(r);
      return Promise.resolve(E.right(undefined));
    },
  );

const useOnce = (acquire) => pipe(acquire(), B.use(use));

/** n acquires one after another, inside one run */
const sequential = (n) => (acquire) => async () => {
  for (let i = 0; i < n; i++) {
    const result = await useOnce(acquire)();
    if (result._tag !== "Right") {
      return result;
    }
  }
  return E.right(n);
};

/** n acquires at once, inside one run */
const parallel = (n) => (acquire) => async () => {
  const results = await Promise.all(
    Array.from({ length: n }, () => useOnce(acquire)()),
  );
  return results.find((r) => r._tag === "Left") ?? E.right(n);
};

const check = async (run) => {
  const result = await run();
  if (result._tag !== "Right") {
    throw new Error(`failed: ${JSON.stringify(result)}`);
  }
};

const ACQUIRES = 2_000;
const RUNS = 200;

const groups = [
  {
    group: "acquire and release, one at a time, max 1",
    n: ACQUIRES,
    cases: [
      [
        "tarn by hand",
        () =>
          withTarn(1, async (tarn) => {
            for (let i = 0; i < ACQUIRES; i++) {
              await nativeUse(tarn);
            }
          }),
      ],
      [
        "tarn in a B.Bracket",
        () =>
          withTarn(1, (tarn) =>
            check(sequential(ACQUIRES)(() => tarnBracket(tarn))),
          ),
      ],
      ["withPool", () => check(withPool(options(1))(sequential(ACQUIRES)))],
      [
        "pool + B.use",
        () => check(pipe(pool(options(1)), B.use(sequential(ACQUIRES)))),
      ],
      [
        "withPool, with validate",
        () =>
          check(withPool({ ...options(1), validate })(sequential(ACQUIRES))),
      ],
    ],
  },
  ...[1, 10, 100].map((max) => ({
    group: `${ACQUIRES} jobs at once, max ${max}`,
    n: ACQUIRES,
    cases: [
      [
        "tarn by hand",
        () =>
          withTarn(max, (tarn) =>
            Promise.all(
              Array.from({ length: ACQUIRES }, () => nativeUse(tarn)),
            ),
          ),
      ],
      ["withPool", () => check(withPool(options(max))(parallel(ACQUIRES)))],
    ],
  })),
  {
    group: "a pool per run: open, one acquire, close",
    n: RUNS,
    cases: [
      [
        "tarn by hand",
        async () => {
          for (let i = 0; i < RUNS; i++) {
            await withTarn(1, nativeUse);
          }
        },
      ],
      [
        "withPool",
        async () => {
          const run = withPool(options(1))(useOnce);
          for (let i = 0; i < RUNS; i++) {
            await check(run);
          }
        },
      ],
    ],
  },
];

// ---------------------------------------------------------------------------
// harness

const gc = globalThis.gc ?? (() => {});
const allocated = () => getHeapStatistics().total_allocated_bytes;
const minSamples = args.quick ? 3 : 7;
const maxSamples = args.quick ? 5 : 40;
const sampleBudgetMs = args.quick ? 300 : 1_500;

function median(sorted) {
  return sorted[Math.floor(sorted.length / 2)];
}

async function measure(work, n) {
  // warm up until the JIT settles a little
  const warmupEnd = performance.now() + (args.quick ? 100 : 400);
  do {
    await work();
  } while (performance.now() < warmupEnd);

  const times = [];
  const bytes = [];
  const budgetEnd = performance.now() + sampleBudgetMs;
  while (
    times.length < minSamples ||
    (times.length < maxSamples && performance.now() < budgetEnd)
  ) {
    gc();
    const before = allocated();
    const start = performance.now();
    await work();
    times.push(((performance.now() - start) * 1e6) / n);
    bytes.push((allocated() - before) / n);
  }

  times.sort((a, b) => a - b);
  bytes.sort((a, b) => a - b);
  const q1 = times[Math.floor(times.length / 4)];
  const q3 = times[Math.floor((times.length * 3) / 4)];
  return {
    nsPerUnit: median(times),
    spread: (q3 - q1) / median(times),
    bytesPerUnit: median(bytes),
    samples: times.length,
  };
}

const filter = args.filter ? new RegExp(args.filter, "i") : undefined;
const previous = args.compare
  ? JSON.parse(readFileSync(args.compare, "utf8"))
  : {};
const results = {};

const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

const load = loadavg()[0];
const cores = availableParallelism();
if (load > cores / 2) {
  console.log(
    `(load average ${load.toFixed(0)} on ${cores} cores: expect noisy numbers)`,
  );
}

for (const { group, n, cases } of groups) {
  const matches = (name) => !filter || filter.test(`${group} / ${name}`);
  if (!cases.some(([name]) => matches(name))) {
    continue;
  }
  // the baseline always runs, so the ratios have something to compare with
  const selected = cases.filter(([name], i) => i === 0 || matches(name));

  console.log(`\n${group} (n = ${n.toLocaleString("en")})`);
  let baseline;
  for (const [name, work] of selected) {
    const r = await measure(work, n);
    const key = `${group} / ${name}`;
    results[key] = r;
    baseline ??= r.nsPerUnit;

    const before = previous[key];
    const change = before
      ? `  ${lpad(
          `${r.nsPerUnit >= before.nsPerUnit ? "+" : ""}${(
            ((r.nsPerUnit - before.nsPerUnit) / before.nsPerUnit) *
            100
          ).toFixed(0)}%`,
          5,
        )} vs saved`
      : "";
    console.log(
      `  ${pad(name, 42)} ${lpad(r.nsPerUnit.toFixed(0), 8)} ns ` +
        `${lpad(`±${(r.spread * 100).toFixed(0)}%`, 5)}  ` +
        `${lpad((r.nsPerUnit / baseline).toFixed(2), 6)}x  ` +
        `${lpad(Math.round(r.bytesPerUnit), 7)} B${change}`,
    );
  }
}

if (args.save) {
  writeFileSync(args.save, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`\nsaved to ${args.save}`);
}
