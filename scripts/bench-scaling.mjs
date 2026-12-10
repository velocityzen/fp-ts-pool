// How the pool scales, against the built package: `npm run bench:scaling`
// builds it first. Each table runs fp-ts-pool 1.0.0, built on tarn and
// installed as fp-ts-pool-v1, and this build at sizes 10 times apart, and
// shows the time per job: flat for an operation that scales linearly,
// growing for one that doesn't.
import * as E from "fp-ts/lib/Either.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { pipe } from "fp-ts/lib/function.js";
import { Bracket as B } from "fp-ts-bracket";
import { withPool } from "fp-ts-pool";
import * as v1 from "fp-ts-pool-v1";

const create = () => TE.right({});
const destroy = () => TE.right(undefined);

/** jobs acquires at once from a pool, each used for one tick */
const jobsAtOnce = (jobs) => (acquire) => async () => {
  const results = await Promise.all(
    Array.from({ length: jobs }, () =>
      pipe(
        acquire(),
        B.use(() => TE.right(undefined)),
      )(),
    ),
  );
  return results.find(E.isLeft) ?? E.right(undefined);
};

const builds = {
  "1.0.0": (jobs, max) =>
    v1.withPool({
      create,
      destroy,
      min: 0,
      max,
      acquireTimeoutMillis: 600_000,
    })(jobsAtOnce(jobs)),
  "2.0": (jobs, max) =>
    withPool(
      B.Bracket(() => create()(), destroy),
      {
        max,
        timeout: { acquire: 600_000 },
      },
    )(jobsAtOnce(jobs)),
};

async function median(run, times = 5) {
  const ms = [];
  for (let i = 0; i < times; i++) {
    const start = performance.now();
    const result = await run();
    ms.push(performance.now() - start);
    if (result._tag !== "Right") {
      throw new Error(`failed: ${JSON.stringify(result)}`);
    }
  }
  ms.sort((a, b) => a - b);
  return ms[Math.floor(times / 2)];
}

async function table(title, sizes) {
  console.log(`\n${title}`);
  console.log(
    `  ${"".padEnd(24)} ${Object.keys(builds)
      .map((name) => name.padStart(14))
      .join(" ")}`,
  );
  for (const [label, jobs, max] of sizes) {
    const cells = [];
    for (const build of Object.values(builds)) {
      try {
        const ms = await median(build(jobs, max));
        cells.push(`${((ms * 1e6) / jobs).toFixed(0).padStart(8)} ns/job`);
      } catch (error) {
        cells.push(
          `fails: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    console.log(`  ${label.padEnd(24)} ${cells.join(" ")}`);
  }
}

const powers = [1_000, 10_000, 100_000];

await table(
  "jobs waiting: n jobs at once on max 10",
  powers.map((n) => [`n = ${n}`, n, 10]),
);
await table(
  "resources in use: max jobs at once on max",
  [10, 100, 1_000, 10_000].map((max) => [`max = ${max}`, max, max]),
);
await table(
  "both: n jobs at once on max n / 10",
  powers.map((n) => [`n = ${n}, max = ${n / 10}`, n, n / 10]),
);
