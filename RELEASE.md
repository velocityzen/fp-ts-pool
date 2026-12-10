fp-ts-pool 2.0.0 drops tarn. The pool is built on fp-ts-bracket alone: you
describe a resource as a `Bracket`, the one you'd write to use it without a
pool, and the pool keeps up to `max` of them open and lends each to one task
at a time. Acquiring, using and releasing a resource each have a timeout.

**Upgrading from 1.0?** The
[upgrade guide](https://github.com/velocityzen/fp-ts-pool/blob/main/UPGRADING.md)
lists every change, how to spot affected code and what to write instead.

## Breaking changes

- **The resource is a `Bracket`.** `pool(resource, options)` and
  `withPool(resource, options)(fn)` take it in place of `create` and
  `destroy`. Any bracket works, one combined from others included.
- **The options are `max` and `timeout`.** `timeout.acquire` (30 s by
  default) covers both waiting for a resource and acquiring one, and
  `timeout.release` (5 s) how long closing waits for a release. `min`, idle
  reaping, `validate`, create retries, `propagateCreateError` and `log` are
  gone: a resource stays open until the pool closes, and a failed acquire
  of the resource fails the acquire that has waited longest, at once.
- **The pool's failures are tagged values**, `AcquireTimeout`,
  `UseTimeout`, `ReleaseTimeout`, `PoolClosed` and `InvalidPoolOptions`,
  joined as `PoolError`, rather than `Error`s with a message.
- **Type parameters are `<E, R>`**, as in `Bracket<E, R>`. `WithPoolOptions`
  is `PoolOptions`.
- **fp-ts-bracket 1.0.1** is the lowest version: it releases a resource
  when the use fails with a value that throws as it's looked at.
- **Fake timers must fake `performance`.** The pool reads deadlines with
  `performance.now()`, which a change to the system clock can't move. Tests
  that list what fake timers fake need `performance` in the list; Vitest's
  and Jest's defaults already include it.
- **tarn is no longer a dependency.** The package has none.

## Added

- **`timeout.use`.** A use that runs longer fails at once with
  `UseTimeout`, the pool stops counting its resource, and releases it,
  rather than lending it again, when the use ends.
- **`isPoolError`**, which tells the pool's failures from your own.
- **`timeout` values of `Infinity`**, for no timeout.

## Improvements

- **7 to 14 times as fast as 1.0.0**, allocating a fifth as much. An
  acquire takes 0.16 µs one at a time and about 0.3 µs with 2,000 waiting,
  where 1.0.0 took 2.3 µs; a pool per run, opened, used once and closed,
  takes 2.9 µs rather than 10.6 µs.
- **One timer per timeout.** Waiting acquires, resources being acquired,
  uses and releases each share one timer per pool, set for whichever is due
  first, rather than setting one each.
- **No slowdown with many acquires waiting.** tarn took waiting acquires off
  the front of an array, which costs more the longer the array, past about
  16,000. The pool keeps them in a linked list.
- **Brackets and tasks that break the rules don't break the pool.** A
  resource's bracket that ends with something other than an Either fails
  as if it threw a `TypeError`, and one that calls `use` again releases
  only when the pool does. A use whose task returns no promise, or a
  thenable that calls back twice, gives its resource back once. Each option
  is read once, and a timeout named after one of `Object`'s methods, such
  as `constructor`, is an unknown timeout.

## Docs and tests

- The README, upgrade guide and API reference describe the new pool.
- Every line and branch of the library is tested, with a fake clock for the
  timeouts.
- A [Hegel](https://github.com/hegeldev/hegel) state machine drives one run
  of a pool, several runs of one pool at once, and several pools side by
  side, each with its own options and resources, through every order of
  acquires, releases, uses, failures, timeouts and closing, on a fake clock.
  After every step it checks the pool's rules: each resource lent to one
  task of its own run at a time, a returning one to the acquire that has
  waited longest and a free one last back first out, at most `max` counted,
  every timeout exactly on time, each run keeping to its own pool's max and
  timeouts, no timer left once the pool closes, every failure reaching the
  task it should, and every resource released exactly once. Its resources'
  brackets may call `use` twice or end with something other than an
  Either, and its uses' tasks may return no promise or call back twice. The
  nightly job runs 2,000 cases of each, or `PROPERTY_TEST_CASES`.
- `npm run mutate` seeds 33 bugs into a copy of the pool, one at a time,
  from a lost resource to a timer left behind, and checks that the tests
  catch each; `--properties` checks what the state machine catches by
  itself.
- A test fails if a job takes 6 times as long with 50,000 acquires waiting
  as with 2,500. On 1.0.0 it took 12 to 17 times as long.
- Benchmarks, `npm run bench` and `npm run bench:scaling`, measure the pool
  against 1.0.0.

**Full changelog:**
https://github.com/velocityzen/fp-ts-pool/compare/1.0.0...2.0.0
