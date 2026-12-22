# Resource Pool for fp-ts

[![NPM Version](https://img.shields.io/npm/v/fp-ts-pool.svg?style=flat-square)](https://www.npmjs.com/package/fp-ts-pool)
[![NPM Downloads](https://img.shields.io/npm/dt/fp-ts-pool.svg?style=flat-square)](https://www.npmjs.com/package/fp-ts-pool)

A pool of resources, such as database connections, for
[fp-ts](https://gcanti.github.io/fp-ts), built on
[fp-ts-bracket](https://github.com/velocityzen/fp-ts-bracket). You describe a
resource as a `Bracket`, the one you'd write to use it without a pool. The
pool keeps up to `max` of them open, lends each to one task at a time as a
`Bracket` of its own, and releases them all when it closes. Acquiring, using
and releasing a resource each have a timeout.

**Upgrading from 1.0?** 2.0.0 drops tarn: the resource is a `Bracket`, the
options are `max` and three timeouts, and the pool's failures are tagged
values. The
[upgrade guide](https://github.com/velocityzen/fp-ts-pool/blob/main/UPGRADING.md)
lists every change and what to do about it.

## Installation

```
npm install fp-ts fp-ts-bracket fp-ts-pool
```

It needs Node.js 22 or later. `fp-ts` 2.16 or later and `fp-ts-bracket`
1.0.1 or later are peer dependencies: the pool takes and hands out brackets
that you combine with your own. Make sure to always have a single version of `fp-ts` installed in your project. Multiple versions are known to cause `tsc` to hang during compilation. You can check the versions currently installed using `npm ls fp-ts` (make sure there's a single version and all the others are marked as `deduped`).

Import from the package root, with ESM or CommonJS:

```ts
import { pool, withPool } from "fp-ts-pool";
```

# Usage

`pool(resource, options)` is a `Bracket` whose resource is `acquire`, a
function that takes a resource from the pool. `acquire()` is a `Bracket`
too: hand it to `B.use` with what to do with the resource, and it goes back
to the pool when that's done.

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

const connection = B.Bracket(
  () => connect("postgres://localhost/shop"),
  (connection) => connection.close(),
);

const database = pool(connection, { max: 10, timeout: { acquire: 5_000 } });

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

const result = await program(); // Either<Error | PoolError, { users; orders }>
```

`withPool(resource, options)(fn)` is the same as
`pipe(pool(resource, options), B.use(fn))`:

```ts
import { withPool } from "fp-ts-pool";

const withDatabase = withPool(connection, { max: 10 });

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

The resource can be any bracket: one made with `B.sequenceT` from two
others is acquired, lent and released as one.

# How the pool behaves

- **One pool per run.** Nothing happens until the TaskEither runs. Each run
  opens a pool and closes it, releasing every resource in it, once the
  function given to `B.use` settles. Run it once around the program rather
  than once per request: a second run starts again with no resources.
- **Resources are acquired on demand.** An acquire takes the free resource
  used last or, when fewer than `max` count, acquires another; otherwise it
  waits. Acquires that wait are served in the order they asked. A resource
  stays open until the pool closes.
- **Every resource goes back.** The resource returns to the pool when the
  function given to its `B.use` ends, whether it returns a Left or a Right,
  throws or rejects.
- **At most `max` count at once:** those being acquired, free, lent and,
  as the pool closes, being released.
- **More than `max` at once can't be acquired.** A group that holds all its
  resources until it has every one, such as
  `B.sequenceT(acquire(), acquire(), acquire())` with `max: 2`, or an
  acquire inside the `use` of another with `max: 1`, waits until
  `timeout.acquire` and fails. Acquire inside each task instead, as
  `query` does above: tasks then take turns with the resources.
- **A failed acquire** of the resource fails the acquire that has waited
  longest, at once, with the same Left, and the pool acquires another for
  the others. A throw or a rejection reaches that acquire as a rejection.
- **Timeouts.** An acquire that waits longer than `timeout.acquire` fails
  with `AcquireTimeout`. A resource whose own acquire takes that long is
  abandoned: it stops counting towards `max`, and is released as soon as it
  arrives. A use that runs longer than `timeout.use` fails with
  `UseTimeout` at once; the pool stops counting its resource, and releases
  it, rather than lending it again, when the use ends. A release that takes
  longer than `timeout.release` as the pool closes counts as a
  `ReleaseTimeout` failure.
- **Closing** fails the acquires still waiting, and any made later, with
  `PoolClosed`, releases every free resource and each lent one as it comes
  back, and waits for those releases. Then the program ends with the first
  release that failed, even if the program succeeded. Releases of abandoned
  resources aren't waited for, and their failures are ignored.
- **Errors join.** The resource's bracket may fail with any type `E`, and so
  may the function given to `B.use`. The pool's own failures are
  `PoolError`s, tagged values that `isPoolError` recognises, so the program
  is a `TaskEither<E | PoolError | …, A>`.
- **Invalid options** (a `max` of 0, an unknown option, a negative timeout)
  are an `InvalidPoolOptions` Left when the TaskEither runs, not a throw. So
  is a timeout longer than 2,147,483,647 ms (about 24.8 days), other than
  `Infinity`: Node runs such a timer after 1 ms.
- **Throws and rejections** in the resource's bracket or a function given to
  `B.use` give the resource back, and the TaskEither rejects with the
  original error once the pool has closed, as in fp-ts-bracket.
- **Brackets and tasks that break the rules** don't break the pool. A
  resource's bracket that ends without calling `use` fails the acquire that
  has waited longest with an `Error`, and one that ends with something other
  than an Either fails as if it threw a `TypeError`. A bracket that calls
  `use` again waits with the first call, so it releases only when the pool
  does. A use whose task returns no promise, or a thenable that calls back
  twice, gives its resource back once.

## Options

`max` is required.

| Option            | Default    |                                                          |
| ----------------- | ---------- | -------------------------------------------------------- |
| `max`             |            | resources that may count at once                         |
| `timeout.acquire` | `30000`    | how long an acquire waits, and a resource's acquire runs |
| `timeout.use`     | `Infinity` | how long a use runs before it fails                      |
| `timeout.release` | `5000`     | how long closing waits for a release                     |

Every timeout is in milliseconds, from 0 to 2,147,483,647, or `Infinity`
for none.

## Errors

| `_tag`               | Fields                    | When                                                |
| -------------------- | ------------------------- | --------------------------------------------------- |
| `AcquireTimeout`     | `timeout`, `inUse`, `max` | an acquire waited `timeout` ms                      |
| `UseTimeout`         | `timeout`                 | a use ran `timeout` ms                              |
| `ReleaseTimeout`     | `timeout`                 | a release took `timeout` ms as the pool closed      |
| `PoolClosed`         |                           | an acquire waited as the pool closed, or came after |
| `InvalidPoolOptions` | `message`                 | the options were invalid                            |

# Performance

2.0 is 7 to 14 times as fast as 1.0.0, and allocates a fifth as much. Each
row is per acquire, or per run for the last one (Node 26, Apple M4 Max):

|                                          | 1.0.0          | 2.0                  |
| ---------------------------------------- | -------------- | -------------------- |
| one acquire at a time, `max: 1`          | 2.3 µs, 8.6 KB | 0.16 µs, 0.9 KB      |
| the same, with `timeout.use`             |                | 0.22 µs, 1.4 KB      |
| 2,000 acquires at once, `max` 1 to 100   | 2.3 µs, 8.2 KB | 0.27–0.32 µs, 1.7 KB |
| a pool per run: open, one acquire, close | 10.6 µs, 31 KB | 2.9 µs, 9.3 KB       |

An acquire from the pool costs less than acquiring and releasing a resource
that's ready at once with a bare `B.Bracket`, 0.31 µs.

The cost stays flat as the pool grows. Waiting acquires form a linked list
and free resources a stack, so with 100,000 acquires waiting, or 10,000
resources in use, each acquire costs about what it does with 1,000. In
1.0.0, tarn's arrays made it 10 to 45 times slower.

**Timeouts** set one timer per pool for each of `acquire`, `use` and
`release`, for whichever is due first, rather than one for each acquire,
use or release. The pool reads the time with `performance.now()`, so fake
timers in tests must fake `performance` too, as Vitest's and Jest's do by
default.

```sh
npm run bench            # throughput against 1.0.0
npm run bench:scaling    # time per job as the pool grows
npm run bench:memory     # memory that stays after each operation
```

The pool keeps no memory for finished work. `npm run bench:memory` repeats
each kind of work 80,000 times, with failures and timeouts included. It fails
if the heap grows with the number of operations.

# Documentation

**Disclaimer**. Teaching functional programming is out of scope of this project, so the documentation assumes you already know what FP is.

- [API reference](https://velocityzen.github.io/fp-ts-pool/), generated from
  the source with `npm run docs` by
  [fp-ts-docs](https://github.com/velocityzen/fp-ts-docs), which also
  type-checks and runs every example.
- [Upgrading](https://github.com/velocityzen/fp-ts-pool/blob/main/UPGRADING.md)
  from 1.0 to 2.0, and from 0.1 to 1.0, with every change and what to do
  about it.
- [fp-ts-bracket](https://github.com/velocityzen/fp-ts-bracket), for
  combining and using brackets.
- [fp-ts docs](https://gcanti.github.io/fp-ts)
- [ecosystem](https://gcanti.github.io/fp-ts/ecosystem/)

# License

The MIT License (MIT)
