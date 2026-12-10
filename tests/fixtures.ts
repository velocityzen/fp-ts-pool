import * as TE from "fp-ts/lib/TaskEither.js";

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Numbered resources that record what happens to them, with state per call
 * so tests can't leak into each other. The log has `create <n>` and
 * `destroy <n>`; `live` is how many are created and not yet destroyed.
 */
export function createResources() {
  const log: Array<string> = [];
  let created = 0;
  let live = 0;

  const create = () =>
    TE.fromIO(() => {
      created += 1;
      live += 1;
      log.push(`create ${created}`);
      return created;
    });

  const destroy = (resource: number) =>
    TE.fromIO(() => {
      live -= 1;
      log.push(`destroy ${resource}`);
    });

  return {
    log,
    /** the create and destroy options */
    factory: { create, destroy },
    get created() {
      return created;
    },
    get live() {
      return live;
    },
  };
}

/**
 * How many timers are running. tarn's reaping interval and its operation
 * timeouts are timers, so a pool that wasn't destroyed leaves some behind.
 */
export const activeTimers = () =>
  process.getActiveResourcesInfo().filter((resource) => resource === "Timeout")
    .length;
