// Loads every public entry point of the built package the way a consumer
// would: through the exports map, with Node's own ESM and CommonJS loaders.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const entries = ["fp-ts-pool", "fp-ts-pool/build/cjs/withPool"];

for (const entry of entries) {
  const esm = await import(entry);
  const cjs = require(entry);
  if (Object.keys(esm).length === 0 || Object.keys(cjs).length === 0) {
    throw new Error(`${entry} loaded with no exports`);
  }
}

// a pool through each build, end to end: create, acquire, use, release,
// destroy
for (const { withPool } of [
  await import("fp-ts-pool"),
  require("fp-ts-pool"),
]) {
  const log = [];
  let created = 0;
  const withTestPool = withPool({
    create: () => async () => {
      created += 1;
      log.push(`create ${created}`);
      return { _tag: "Right", right: created };
    },
    destroy: (n) => async () => {
      log.push(`destroy ${n}`);
      return { _tag: "Right", right: undefined };
    },
    min: 0,
    max: 1,
  });

  const result = await withTestPool((acquire) =>
    acquire()((n) => async () => ({ _tag: "Right", right: n })),
  )();

  const expected = ["create 1", "destroy 1"];
  if (
    result._tag !== "Right" ||
    result.right !== 1 ||
    JSON.stringify(log) !== JSON.stringify(expected)
  ) {
    throw new Error(`unexpected run ${JSON.stringify({ result, log })}`);
  }
}

console.log(`loaded ${entries.length} entry points with import and require`);
