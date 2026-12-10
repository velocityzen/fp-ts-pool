// How the pool scales, against the built package: `npm run bench:scaling`
// builds it first. Each table runs a pool, with the adapter and with tarn by
// hand, at sizes 10 times apart, and shows the time per job: flat for an
// operation that scales linearly, growing for one that doesn't.
import * as E from "fp-ts/lib/Either.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { pipe } from "fp-ts/lib/function.js";
import { Bracket as B } from "fp-ts-bracket";
import { Pool } from "tarn";
import { withPool } from "fp-ts-pool";

const create = () => TE.right({});
const destroy = () => TE.right(undefined);

/** jobs acquires at once from a pool of max, each used for one tick */
const adapter = (jobs, max) =>
  withPool({ create, destroy, min: 0, max, acquireTimeoutMillis: 600_000 })(
    (acquire) => async () => {
      const results = await Promise.all(
        Array.from({ length: jobs }, () =>
          pipe(
            acquire(),
            B.use(() => TE.right(undefined)),
          )(),
        ),
      );
      return results.find(E.isLeft) ?? E.right(undefined);
    },
  );

const byHand = (jobs, max) => async () => {
  const tarn = new Pool({
    create: () => Promise.resolve({}),
    destroy: () => Promise.resolve(),
    min: 0,
    max,
    acquireTimeoutMillis: 600_000,
  });
  try {
    await Promise.all(
      Array.from({ length: jobs }, async () => {
        const r = await tarn.acquire().promise;
        tarn.release(r);
      }),
    );
    return E.right(undefined);
  } finally {
    await tarn.destroy();
  }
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
    `  ${"".padEnd(24)} ${"withPool".padStart(14)} ${"tarn".padStart(14)}`,
  );
  for (const [label, jobs, max] of sizes) {
    const cells = [];
    for (const build of [adapter, byHand]) {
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
