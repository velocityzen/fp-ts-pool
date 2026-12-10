// Seeds known bugs into the pool one at a time and checks that the tests
// catch each: `npm run mutate`, or `npm run mutate -- max-off-by-one` for
// some. Each runs against a copy of the project in a temporary folder, so
// lib/ is never touched, even if the run is stopped.
//
// PROPERTY_TEST_CASES sets how many cases each property tries (default
// 300); MUTATE_TIMEOUT how many seconds a test run may take before it
// counts as hung (default 600). `npm run mutate -- --check` only checks
// that every bug still applies to lib/, as lib/ changes; `--properties`
// runs only the property tests, to see what they catch by themselves.
//
// Exits with 1 if a bug survives the tests, and 2 if one no longer applies.
import { spawn } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pool = "lib/withPool.ts";

/**
 * Each bug is one or more edits to lib/, each of which must match exactly
 * once: [file, text, replacement].
 */
const bugs = {
  // giving resources back
  "no-give-back": [
    [
      pool,
      `      (result) => {
        deliver(state, resource);
        return result;
      },`,
      `      (result) => {
        return result;
      },`,
    ],
  ],
  "free-oldest-first": [
    [
      pool,
      "const resource = state.free.pop();",
      "const resource = state.free.shift();",
    ],
  ],
  "free-while-waiting": [
    [
      pool,
      `  const waiter = shift(state);
  if (waiter === undefined) {
    state.free.push(resource);`,
      `  const waiter = undefined as Waiter<E, R> | undefined;
  if (waiter === undefined) {
    state.free.push(resource);`,
    ],
  ],
  "max-off-by-one": [
    [
      pool,
      "state.creating + state.live + state.releasing < state.max",
      "state.creating + state.live + state.releasing <= state.max",
    ],
  ],

  // failed acquires
  "no-retry-after-failure": [
    [
      pool,
      `    }
      grow(state);
      settle(state);
    },
  );`,
      `    }
      settle(state);
    },
  );`,
    ],
  ],
  "failure-reaches-no-one": [
    [pool, "          waiter.resolve(outcome);", "          void outcome;"],
  ],
  "in-use-counts-creating": [
    [pool, "inUse: state.live,", "inUse: state.live + state.creating,"],
  ],

  // timeouts
  "use-timeout-keeps-count": [
    [
      pool,
      `      late = true;
      state.live -= 1;`,
      "      late = true;",
    ],
  ],
  "abandoned-use-reused": [
    [
      pool,
      `      if (late) {
        resource.retire();`,
      `      if (late) {
        deliver(state, resource);`,
    ],
  ],
  "abandoned-acquire-delivered": [
    [
      pool,
      `        if (abandoned) {
          resource.retire();
          return;
        }
`,
      "",
    ],
  ],
  "release-timeout-ignored": [
    [
      pool,
      `    done({
      _tag: "Left",
      left: { _tag: "ReleaseTimeout", timeout: releases.timeout },
    });`,
      "    done(undefined);",
    ],
  ],
  "arrived-keeps-deadline": [
    [
      pool,
      `        untrack(state.acquires, timed);
        state.creating -= 1;
        state.live += 1;`,
      `        state.creating -= 1;
        state.live += 1;`,
    ],
  ],
  "served-waiter-keeps-deadline": [
    [
      pool,
      `    state.waiting -= 1;
    untrack(state.acquires, waiter);`,
      "    state.waiting -= 1;",
    ],
  ],
  "expiry-a-tick-late": [
    [pool, "timed.deadline <= now", "timed.deadline < now"],
  ],
  "rearm-with-full-timeout": [
    [pool, "        }, next.deadline - now);", "        }, list.timeout);"],
  ],
  "timer-leaks-as-fire-tracks": [
    [
      pool,
      `  const now = performance.now();
  const last = list.newest;`,
      `  list.timer = undefined;
  const now = performance.now();
  const last = list.newest;`,
    ],
  ],
  "timers-outlive-pool": [[pool, "    stop(state.acquires);\n", ""]],
  "expired-waiter-stays-queued": [
    [
      pool,
      `        // the oldest acquire times out first, so this one is at the front
        shift(state);`,
      "",
    ],
  ],
  "released-use-untracked-late": [
    [
      pool,
      `      untrack(uses, timed);
      deliver(state, resource);`,
      "      deliver(state, resource);",
    ],
  ],

  // closing
  "close-keeps-waiters": [[pool, "waiter.resolve(closed);", "void waiter;"]],
  "close-keeps-free": [
    [
      pool,
      `    for (const resource of state.free.splice(0)) {
      release(state, resource);
    }`,
      "",
    ],
  ],
  "last-failure-wins": [
    [
      pool,
      "state.failure ??= failure;",
      "state.failure = failure ?? state.failure;",
    ],
  ],
  "close-ignores-releases": [
    [
      pool,
      "state.creating + state.live + state.releasing === 0",
      "state.creating + state.live === 0",
    ],
  ],
  "acquire-after-close": [
    [
      pool,
      `  if (state.closing) {
    return Promise.resolve(closed);`,
      `  if (state.closing && state.max < 0) {
    return Promise.resolve(closed);`,
    ],
  ],

  // pools side by side: an open pool's options leak into the next
  "max-leaks": [
    [
      pool,
      "function open<E, R>(",
      "let openMax: number | undefined;\nfunction open<E, R>(",
    ],
    [
      pool,
      "        max,\n        closing: false,",
      "        max: (openMax ??= max),\n        closing: false,",
    ],
    [
      pool,
      "    state.closing = true;",
      "    state.closing = true;\n    openMax = undefined;",
    ],
  ],
  "acquire-timeout-leaks": [
    [
      pool,
      "function open<E, R>(",
      "let openAcquire: number | undefined;\nfunction open<E, R>(",
    ],
    [
      pool,
      "        acquires: deadlines(timeout.acquire),",
      "        acquires: deadlines((openAcquire ??= timeout.acquire)),",
    ],
    [
      pool,
      "    state.closing = true;",
      "    state.closing = true;\n    openAcquire = undefined;",
    ],
  ],

  // resources, uses and options that misbehave
  "sync-throw-escapes": [
    [
      pool,
      `    used = Promise.resolve().then(() => {
      throw defect;
    });`,
      "    throw defect;",
    ],
  ],
  "non-promise-use-trusted": [
    [
      pool,
      "    used = Promise.resolve(use(resource.value)());",
      "    used = use(resource.value)();",
    ],
  ],
  "non-either-trusted": [
    [
      "lib/internal.ts",
      "    if (isEither(ended)) {",
      "    if (ended !== undefined) {",
    ],
  ],
  "second-use-ends-at-once": [
    [
      pool,
      "      (held ??= new Promise((resolve) => {",
      "      (held = held ? Promise.resolve(E.right(undefined)) : new Promise((resolve) => {",
    ],
  ],
  "late-use-counts": [
    [
      pool,
      `      abandoned = true;
      untrack(state.acquires, timed);`,
      "      untrack(state.acquires, timed);",
    ],
  ],
  "inherited-timeout-names": [
    [pool, "return Object.hasOwn(defaults, key);", "return key in defaults;"],
  ],
  "options-read-twice": [
    [
      pool,
      "        max,\n        closing: false,",
      "        max: (options as { max: number }).max,\n        closing: false,",
    ],
  ],
};

/** lib/'s files with `bug`'s edits, or the first edit that doesn't apply. */
function seed(bug) {
  const files = new Map();
  for (const [file, text, replacement] of bug) {
    const source = files.get(file) ?? readFileSync(join(root, file), "utf8");
    const matches = source.split(text).length - 1;
    if (matches !== 1) {
      return `${file} has ${String(matches)} matches for ${JSON.stringify(text.split("\n")[0])}`;
    }
    files.set(
      file,
      source.replace(text, () => replacement),
    );
  }
  return files;
}

/** Copies what the tests need, and links node_modules rather than copy it. */
function copyProject() {
  const copy = mkdtempSync(join(tmpdir(), "fp-ts-pool-mutate-"));
  for (const entry of [
    "lib",
    "tests",
    "package.json",
    "tsconfig.json",
    "tsconfig.eslint.json",
    "vitest.config.ts",
  ]) {
    cpSync(join(root, entry), join(copy, entry), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"), "dir");

  // only a test may catch a bug, not the type check: a project's
  // typecheck option isn't set from the command line
  const config = join(copy, "vitest.config.ts");
  const checked = "typecheck: {\n      enabled: true,";
  const source = readFileSync(config, "utf8");
  if (!source.includes(checked)) {
    throw new Error("vitest.config.ts no longer enables typecheck as expected");
  }
  writeFileSync(
    config,
    source.replace(checked, "typecheck: {\n      enabled: false,"),
  );
  return copy;
}

let running;

/** Runs one vitest project in `copy`: caught, survived or hung. */
function runTests(copy, project) {
  const seconds = Number(process.env.MUTATE_TIMEOUT ?? 600);
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      [
        join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        "--project",
        project,
        "--bail=1",
      ],
      {
        cwd: copy,
        // its own process group, so that stopping it stops its workers
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PROPERTY_TESTS: "nightly",
          PROPERTY_TEST_CASES: process.env.PROPERTY_TEST_CASES ?? "300",
        },
      },
    );
    running = child;
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => {
      stop(child);
      done({ result: "hung", output });
    }, seconds * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      running = undefined;
      done({ result: code === 0 ? "survived" : "caught", output });
    });
  });
}

function stop(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // it has already ended
  }
}

/** The first failure in a vitest run's output, to show what caught a bug. */
function firstFailure(output) {
  const line = output
    .split("\n")
    .find((l) => / FAIL | × |Error:|AssertionError/.test(l));
  return line === undefined ? "" : line.trim().slice(0, 110);
}

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const projects = args.includes("--properties")
  ? ["properties"]
  : // the unit tests are quicker, so they go first
    ["unit", "properties"];
const names = args.filter((a) => !a.startsWith("--"));
const unknown = names.filter((name) => !(name in bugs));
if (unknown.length > 0) {
  console.error(`no such bug: ${unknown.join(", ")}`);
  process.exit(2);
}

let stale = 0;
const seeded = [];
for (const name of names.length > 0 ? names : Object.keys(bugs)) {
  const files = seed(bugs[name]);
  if (typeof files === "string") {
    console.log(`${name}: no longer applies: ${files}`);
    stale += 1;
  } else {
    seeded.push([name, files]);
  }
}
if (checkOnly || stale > 0) {
  if (stale === 0) {
    console.log(`every one of ${String(seeded.length)} bugs applies`);
  }
  process.exit(stale > 0 ? 2 : 0);
}

const copy = copyProject();
const cleanUp = () => {
  if (running !== undefined) {
    stop(running);
  }
  rmSync(copy, { recursive: true, force: true });
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    cleanUp();
    process.exit(130);
  });
}

let survived = 0;
try {
  const clean = new Map(
    [pool, "lib/internal.ts"].map((file) => [
      file,
      readFileSync(join(root, file), "utf8"),
    ]),
  );
  for (const [name, files] of seeded) {
    for (const [file, source] of clean) {
      writeFileSync(join(copy, file), files.get(file) ?? source);
    }
    let found = { result: "survived", output: "" };
    let by = "";
    for (const project of projects) {
      found = await runTests(copy, project);
      if (found.result !== "survived") {
        by = project;
        break;
      }
    }
    if (found.result === "survived") {
      survived += 1;
      console.log(`${name}: SURVIVED`);
    } else {
      console.log(
        `${name}: ${found.result} by the ${by} tests  ${firstFailure(found.output)}`,
      );
    }
  }
} finally {
  cleanUp();
}

console.log(
  survived === 0
    ? `the tests caught all ${String(seeded.length)} bugs`
    : `${String(survived)} of ${String(seeded.length)} bugs survived`,
);
process.exit(survived > 0 ? 1 : 0);
