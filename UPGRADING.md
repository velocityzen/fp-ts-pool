# Upgrading from 0.1 to 1.0

1.0.0 keeps every export of 0.1.2: `withPool`, `WithPoolOptions` and
`WithPool`, with the same type parameters, so most code compiles unchanged.
What changed is mostly behaviour:

- fp-ts-bracket 1.0 is a peer dependency, and Node.js 22 is the minimum;
- a failed `create` fails an acquire at once rather than after 30 seconds;
- a failed `destroy` fails the program rather than going only to `log`;
- a throw or a rejection gives every resource back and destroys the pool;
- error types join, so `create`, `destroy` and your function may fail with
  types other than `Error`;
- timeouts say what happened.

Each section below says what changed, how to spot affected code and what to
write instead.

## Install fp-ts-bracket yourself

0.1 depended on fp-ts-bracket 0.2 and brought its own copy. The brackets
`acquire()` returns are ones you combine with your own `B.use`,
`B.sequenceT` and the rest, so fp-ts-bracket is now a peer dependency, as
fp-ts is:

```
npm install fp-ts-bracket@^1.0.0
```

fp-ts-bracket 1.0 changes some behaviour of its own; its
[upgrade guide](https://github.com/velocityzen/fp-ts-bracket/blob/main/UPGRADING.md)
lists it. 1.0.0 also needs Node.js 22 or later and fp-ts 2.16 or later.

**Spot it:** `npm ls fp-ts-bracket` shows more than one version.

## A failed create fails the acquire at once

In 0.1, a `create` that returned a Left was retried every 200 ms until the
acquire timed out, 30 seconds by default, and the acquire then failed with
tarn's `TimeoutError`, carrying the create error's message. The pool now sets tarn's
`propagateCreateError` to `true`, so the first acquire waiting for a
resource fails with the same Left as soon as `create` returns it.

**Spot it:** code that counts on retries to ride out a resource that isn't
up yet, such as a database still starting.

**Instead:** keep the retries with `propagateCreateError: false`. The
acquire still times out in the end, and the timeout's `cause` is now the
last failure:

```ts
const database = pool({
  create: () => connect(url),
  destroy: (connection) => connection.close(),
  min: 0,
  max: 10,
  propagateCreateError: false,
});
```

A `create` that throws or rejects, rather than returning a Left, is no
longer retried: the program rejects with what it threw, as fp-ts-bracket
does with a defect.

## A failed destroy fails the program

In 0.1, tarn caught whatever `destroy` failed with and passed it only to
`log`, so a program whose resources couldn't be closed still returned a
Right. Now the pool records every failed destroy, whether it comes while
the pool runs (an invalid or idle resource) or when the pool closes. Once
every resource is destroyed, the first failure fails the program: a Left
as that Left, a throw or a rejection as a rejection. A destroy that
outlives `destroyTimeoutMillis` counts too, with the message
`fp-ts-pool: destroy timed out`. Closing waits up to that long for
destroys still running; only a create still running when the pool closes
has its resource destroyed afterwards, with failures going to `log`.

**Spot it:** a `destroy` that can fail in a way you don't care about, such
as closing a connection the server has already dropped.

**Instead:** recover inside `destroy`, so the failure never reaches the
pool:

```ts
destroy: (connection) =>
  pipe(
    connection.close(),
    TE.orElse(() => TE.right(undefined)),
  ),
```

## Throws and rejections give the resource back

fp-ts-bracket 0.2 released resources only after a Left, so a function that
threw or rejected inside `B.use` kept its resource out of the pool, left
the pool undestroyed and left tarn's timers keeping the process alive. With
fp-ts-bracket 1.0 every resource goes back and the pool is destroyed; then
the program rejects with the original error.

**Spot it:** nothing to change. Code that worked around the leak, for
example with a `try`/`catch` around every use or a `process.exit` at the
end, can go.

## Error types join

`WithPoolOptions<R, E = Error>` takes the error type of `create`, `destroy`
and `validate`, which no longer have to fail with an `Error`. Whatever they
fail with reaches you unchanged, even `undefined`. The function you give
`withPool` may fail with its own type too, and the program's error type is
the union: your types and `Error`, for the pool's own failures.

```ts
interface DbError {
  readonly _tag: "DbError";
}

interface Connection {
  readonly query: (sql: string) => TE.TaskEither<DbError, Array<unknown>>;
  readonly close: () => TE.TaskEither<DbError, void>;
}

declare const connect: TE.TaskEither<DbError, Connection>;

const program = withPool({
  create: () => connect,
  destroy: (connection) => connection.close(),
  min: 0,
  max: 10,
})((acquire) =>
  pipe(
    acquire(),
    B.use((connection) => connection.query("select 1")),
  ),
);
// TaskEither<DbError | Error, Array<unknown>>
```

**Spot it:** with `Error` throughout, nothing changes:
`withPool<R>(options)<T>(fn)` has the same type as in 0.1. Code that
converted other errors to `Error` to fit the pool can drop the conversion.

## Timeouts say what happened

An acquire that times out says how long it waited and how full the pool
was. In 0.1 it was tarn's `TimeoutError`, with the last create error's
message or `operation timed out for an unknown reason`:

```
fp-ts-pool: no resource after 30001 ms, with 10 of 10 in use
```

Its `cause` is the last failed create, if there was one, or tarn's
`TimeoutError`. An acquire made after the pool closed, or still waiting
when it closes, is a Left at once rather than a wait for the timeout.

**Spot it:** code that matches on the old message, or checks
`error instanceof TimeoutError` on the error itself rather than its
`cause`.

## Timeouts fit in a timer

A timeout longer than 2,147,483,647 ms (about 24.8 days), `Infinity`
included, is now a Left when the TaskEither runs, as other invalid options
are. Node runs a timer that long after 1 ms, so in 0.1 such an acquire timed
out at once. For a timeout that never comes, use 2,147,483,647.
`idleTimeoutMillis` is never a timer, so it may be anything, `Infinity`
included.

## Fixed

These worked badly in 0.1 and need no change:

- **Falsy resources.** tarn took a falsy result from `create`, such as `0`,
  `0n`, `""`, `false`, `null`, `undefined` or `NaN`, to mean a callback would
  deliver the resource later, so every acquire timed out. Any value is a
  resource now.
- **`NaN`.** tarn finds a returned resource with `===`, so `NaN` never went
  back to the pool, and closing the pool waited for it forever. Each
  resource is now tracked on its own, so equal and identical values are
  fine.
- **ESM.** The package had no `exports` map, so ESM code got the CommonJS
  build, and the ESM build's imports had no extensions, which Node can't
  resolve. Both builds now load in Node, and their declarations sit beside
  them, in `build/cjs` and `build/esm`; `build/types` is gone.

## Added

- **`pool(options)`**, the pool as a `Bracket` whose resource is the acquire
  function, so a pool combines with other brackets: two pools, or a pool and
  a cache client, in one `B.sequenceT`. `withPool(options)(fn)` is
  `pipe(pool(options), B.use(fn))`.
- **`Acquire<E, R>`**, the type of the acquire function.
- **API docs** at https://velocityzen.github.io/fp-ts-pool/.
