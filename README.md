# Resource Pool for fp-ts

[![NPM Version](https://img.shields.io/npm/v/fp-ts-pool.svg?style=flat-square)](https://www.npmjs.com/package/fp-ts-pool)
[![NPM Downloads](https://img.shields.io/npm/dt/fp-ts-pool.svg?style=flat-square)](https://www.npmjs.com/package/fp-ts-pool)

A pool of resources, such as database connections, for
[fp-ts](https://gcanti.github.io/fp-ts), built on
[tarn](https://github.com/vincit/tarn.js). You describe how to create and
destroy a resource as TaskEithers. The pool hands each one out as a
[Bracket](https://github.com/velocityzen/fp-ts-bracket), so it goes back to
the pool however its use ends, and the pool is itself a Bracket, which
destroys every resource when it closes.

**Upgrading from 0.1?** 1.0.0 makes fp-ts-bracket 1.0 a peer dependency,
fails an acquire at once when `create` fails, reports failed destroys and
joins error types. The
[upgrade guide](https://github.com/velocityzen/fp-ts-pool/blob/main/UPGRADING.md)
lists every change and what to do about it.

## Installation

```
npm install fp-ts fp-ts-bracket fp-ts-pool
```

It needs Node.js 22 or later. `fp-ts` 2.16 or later and `fp-ts-bracket` 1.0
or later are peer dependencies: the pool hands out brackets that you combine
with your own. Make sure to always have a single version of `fp-ts` installed in your project. Multiple versions are known to cause `tsc` to hang during compilation. You can check the versions currently installed using `npm ls fp-ts` (make sure there's a single version and all the others are marked as `deduped`).

Import from the package root, with ESM or CommonJS:

```ts
import { pool, withPool } from "fp-ts-pool";
```

# Usage

`pool(options)` is a `Bracket` whose resource is `acquire`, a function that
takes a resource from the pool. `acquire()` is a `Bracket` too: hand it to
`B.use` with what to do with the resource, and it goes back to the pool when
that's done.

```ts
import { pipe } from "fp-ts/function";
import * as TE from "fp-ts/TaskEither";
import { Bracket as B } from "fp-ts-bracket";
import { pool } from "fp-ts-pool";

interface Connection {
  readonly query: (sql: string) => TE.TaskEither<Error, Array<unknown>>;
  readonly close: () => TE.TaskEither<Error, void>;
}

declare const connect: (url: string) => TE.TaskEither<Error, Connection>;

const database = pool({
  create: () => connect("postgres://localhost/shop"),
  destroy: (connection) => connection.close(),
  min: 0,
  max: 10,
});

// one pool for the whole program; each query borrows a connection
const program = pipe(
  database,
  B.use((acquire) => {
    const query = (sql: string) =>
      pipe(
        acquire(),
        B.use((connection) => connection.query(sql)),
      );

    // two connections at once, both back in the pool when their query ends
    return pipe(
      TE.Do,
      TE.apS("users", query("select * from users")),
      TE.apS("orders", query("select * from orders")),
    );
  }),
);

const result = await program(); // Either<Error, { users; orders }>
```

`withPool(options)(fn)` is the same as `pipe(pool(options), B.use(fn))`:

```ts
import { withPool } from "fp-ts-pool";

const withDatabase = withPool({
  create: () => connect("postgres://localhost/shop"),
  destroy: (connection) => connection.close(),
  min: 0,
  max: 10,
});

const program = withDatabase((acquire) =>
  pipe(
    acquire(),
    B.use((connection) => connection.query("select 1")),
  ),
);
```

A pool combines with other brackets, so a program can open two pools, or a
pool and a cache client, together. If one fails to open, the others are
closed:

```ts
const program = pipe(
  B.sequenceT(database, cache),
  B.use(([acquireConnection, acquireCacheClient]) => ...),
);
```

# How the pool behaves

- **One pool per run.** Nothing happens until the TaskEither runs. Each run
  creates a pool and destroys it, with every resource in it, once the
  function given to `B.use` settles. Run it once around the program rather
  than once per request: a second run starts again with no resources.
- **Resources are created on demand.** An acquire takes a free resource or,
  when fewer than `max` exist, creates one; otherwise it waits for one to
  come back. `min` doesn't create any up front: it only stops idle
  resources from being destroyed.
- **Every resource goes back.** The resource returns to the pool when the
  function given to its `B.use` ends, whether it returns a Left or a Right,
  throws or rejects.
- **Validation.** `validate` checks a free resource before it's handed out.
  On `false`, a Left, a throw or a rejection, the pool destroys it and tries
  another.
- **More than `max` at once can't be acquired.** A group that holds all its
  resources until it has every one, such as
  `B.sequenceT(acquire(), acquire(), acquire())` with `max: 2`, or an
  acquire inside the `use` of another with `max: 1`, waits until
  `acquireTimeoutMillis` and fails. Acquire inside each task instead, as
  `query` does above: tasks then take turns with the resources.
- **Errors join.** `create`, `destroy` and `validate` may fail with any type
  `E`, and so may the function given to `B.use`. The pool's own failures are
  `Error`s, so the program is a `TaskEither<E | Error | …, A>`.
- **A failed create** fails the first acquire waiting for a resource with
  the same Left, at once. With `propagateCreateError: false`, tarn's default, the pool retries
  every `createRetryIntervalMillis` until the acquire times out, and the
  timeout's `cause` is the last failure.
- **A failed destroy** doesn't stop the others. The pool records every
  failure, whether it comes while the pool runs (an invalid or idle resource)
  or when it closes, and the first one fails the program once every resource
  is destroyed, even if the program succeeded. A destroy that outlives
  `destroyTimeoutMillis` counts as a failure. `log` hears about each one,
  and the pool ignores whatever `log` throws.
- **Closing waits for destroys**, up to `destroyTimeoutMillis`, including
  those of resources whose create outlived `createTimeoutMillis`. A create
  still running when the pool closes has its resource destroyed when it
  arrives, after the program ends, and only `log` hears if that fails.
- **Timeouts** are Lefts that say how long the acquire waited and how full
  the pool was:

  ```
  fp-ts-pool: no resource after 30001 ms, with 10 of 10 in use
  ```

  An acquire made after the pool closed, or still waiting when it closes, is
  a Left too.

- **Invalid options** (`min` greater than `max`, a `max` of 0, an unknown
  option) are a Left when the TaskEither runs, not a throw. So is a timeout
  longer than 2,147,483,647 ms (about 24.8 days), `Infinity` included:
  Node runs such a timer after 1 ms. `idleTimeoutMillis` may be anything.
- **Throws and rejections** in `create`, `destroy` or a function given to
  `B.use` release every resource and destroy the pool, and then the
  TaskEither rejects with the original error, as in fp-ts-bracket.

## Options

`create`, `destroy`, `min` and `max` are required.

| Option                      | Default    |                                                                                 |
| --------------------------- | ---------- | ------------------------------------------------------------------------------- |
| `create`                    |            | `() => TaskEither<E, R>`                                                        |
| `destroy`                   |            | `(resource: R) => TaskEither<E, void>`                                          |
| `validate`                  |            | `(resource: R) => TaskEither<E, boolean>`, before each hand-out                 |
| `min`                       |            | free resources to keep from being destroyed when idle                           |
| `max`                       |            | resources that may exist at once                                                |
| `acquireTimeoutMillis`      | `30000`    | how long an acquire waits                                                       |
| `createTimeoutMillis`       | `30000`    | how long a create may take                                                      |
| `destroyTimeoutMillis`      | `5000`     | how long a destroy may take                                                     |
| `idleTimeoutMillis`         | `30000`    | how long a free resource above `min` lives                                      |
| `reapIntervalMillis`        | `1000`     | how often idle resources are looked for                                         |
| `createRetryIntervalMillis` | `200`      | how long to wait before retrying a failed create                                |
| `propagateCreateError`      | **`true`** | fail the waiting acquire at once when `create` fails; tarn's default is `false` |
| `log`                       |            | `(message: string) => void`, for tarn's warnings and failed destroys            |

# Performance

The pool adds about 0.2 µs and 1 KB to each acquire, over the cost of
fp-ts-bracket and of tarn itself, which is about 2 µs and 7 KB (Node 26,
Apple M4 Max). In all, an acquire through the pool takes 10–20% longer than
the same acquire made with tarn by hand.

```sh
npm run bench            # throughput against tarn by hand
npm run bench:scaling    # time per job as the pool grows
```

Two limits are tarn's, and apply with or without the adapter:

- **More than about 16,000 acquires waiting at once** make each one cost
  tens of microseconds rather than one, because tarn takes waiting acquires
  off the front of an array with `shift`, which V8 can't do in constant
  time once an array is that long.
- **A `max` in the thousands** makes each release and each create cost more,
  because tarn finds a resource by scanning the list of those in use.

# Documentation

**Disclaimer**. Teaching functional programming is out of scope of this project, so the documentation assumes you already know what FP is.

- [API reference](https://velocityzen.github.io/fp-ts-pool/), generated from
  the source with `npm run docs` by
  [fp-ts-docs](https://github.com/velocityzen/fp-ts-docs), which also
  type-checks and runs every example.
- [Upgrading from 0.1](https://github.com/velocityzen/fp-ts-pool/blob/main/UPGRADING.md),
  with every change in 1.0.0 and what to do about it.
- [fp-ts-bracket](https://github.com/velocityzen/fp-ts-bracket), for
  combining and using brackets.
- [tarn](https://github.com/vincit/tarn.js), the pool underneath.
- [fp-ts docs](https://gcanti.github.io/fp-ts)
- [ecosystem](https://gcanti.github.io/fp-ts/ecosystem/)

# License

The MIT License (MIT)
