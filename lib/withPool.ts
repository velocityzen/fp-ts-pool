import { Bracket as B } from "fp-ts-bracket";
import * as E from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import * as IOE from "fp-ts/lib/IOEither.js";
import * as TE from "fp-ts/lib/TaskEither.js";
import { Pool } from "tarn";
import { box, type Box, toPromise, unbox } from "./internal.js";

// tarn's index doesn't export PoolOptions, so take it from the constructor
// rather than from tarn/dist/Pool, which the declarations would then import
type PoolOptions<R> = ConstructorParameters<typeof Pool<R>>[0];

export interface WithPoolOptions<R> extends Omit<
  PoolOptions<R>,
  "create" | "destroy" | "validate"
> {
  create: () => TE.TaskEither<Error, R>;
  destroy: (client: R) => TE.TaskEither<Error, void>;
  validate?: (client: R) => TE.TaskEither<Error, boolean>;
}

export function withPool<R>({
  create,
  destroy,
  validate,
  ...moreOptions
}: WithPoolOptions<R>) {
  const options: PoolOptions<Box<R>> = {
    ...moreOptions,
    create: () => pipe(create(), TE.map(box), toPromise),
    destroy: (resource) => pipe(resource.value, destroy, toPromise),
  };

  if (validate) {
    // tarn types validate as synchronous, but it awaits what validate returns
    // (Promise.resolve(this.validate(resource))), so a promise works
    const validateAsync = (resource: Box<R>) =>
      pipe(resource.value, validate, toPromise);
    options.validate = validateAsync as unknown as (
      resource: Box<R>,
    ) => boolean;
  }

  const acquirePool: TE.TaskEither<Error, Pool<Box<R>>> = TE.fromIOEither(
    IOE.tryCatch(() => new Pool(options), E.toError),
  );

  const releasePool = (pool: Pool<Box<R>>) =>
    TE.tryCatch(async () => {
      await pool.destroy();
    }, E.toError);

  const withPool = B.Bracket(acquirePool, releasePool);

  return <T>(
    fn: (acquire: () => B.Bracket<Error, R>) => TE.TaskEither<Error, T>,
  ): TE.TaskEither<Error, T> =>
    pipe(
      withPool,
      B.use((pool: Pool<Box<R>>) => {
        const acquire = () =>
          pipe(
            B.Bracket(
              TE.tryCatch(() => pool.acquire().promise, E.toError),
              (resource: Box<R>) =>
                TE.fromIO(() => {
                  // a box is in use until it comes back, so tarn always
                  // finds it
                  pool.release(resource);
                }),
            ),
            B.map(unbox),
          );

        return fn(acquire);
      }),
    );
}

export type WithPool<R> = ReturnType<typeof withPool<R>>;
