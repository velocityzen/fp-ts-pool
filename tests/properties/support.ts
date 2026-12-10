import * as gs from "@hegeldev/hegel/generators";

/**
 * Values, failures and draws for the property tests.
 */

/** One turn of the real event loop: every queued microtask runs first. */
export const realTurn = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// values

/** Accessing anything on it throws, as a revoked proxy or a hostile getter. */
const hostile = (label: string): object =>
  new Proxy(
    // a function, so that it can also be called or constructed, and throw
    () => label,
    Object.fromEntries(
      (
        [
          "get",
          "set",
          "has",
          "apply",
          "construct",
          "ownKeys",
          "getPrototypeOf",
          "getOwnPropertyDescriptor",
          "defineProperty",
          "deleteProperty",
        ] as const
      ).map((trap) => [
        trap,
        () => {
          throw new Error(`${label} was looked at (${trap})`);
        },
      ]),
    ),
  );

/** `instanceof Error`, for a value that may throw when looked at. */
export const isError = (value: unknown): value is Error => {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
};

/**
 * What a resource is. Each acquire returns a value of its own, so the world
 * can tell which resource a job got; tests/resources.test.ts covers values
 * that repeat.
 */
export type ResourceKind =
  | "number"
  | "string"
  | "bigint"
  | "object"
  | "bare"
  | "symbol"
  | "function"
  | "hostile"
  | "falsy first";

export const resourceKinds: ReadonlyArray<ResourceKind> = [
  "number",
  "string",
  "bigint",
  "object",
  "bare",
  "symbol",
  "function",
  "hostile",
  "falsy first",
];

export type Falsy = "undefined" | "null" | "false" | "NaN";

const falsy = (name: Falsy): unknown =>
  ({ undefined, null: null, false: false, NaN: Number.NaN })[name];

/** The resource the `id`-th acquire returns, counted from 0. */
export function resource(
  kind: ResourceKind,
  first: Falsy,
  id: number,
): unknown {
  switch (kind) {
    case "number":
      return id;
    case "string":
      return "r".repeat(id);
    case "bigint":
      return BigInt(id);
    case "object":
      return { id };
    case "bare":
      return Object.assign(Object.create(null) as object, { id });
    case "symbol":
      return Symbol(`resource ${String(id)}`);
    case "function":
      return () => id;
    case "hostile":
      return hostile(`resource ${String(id)}`);
    case "falsy first":
      return id === 0 ? falsy(first) : id;
  }
}

/** What a failure carries. Some shapes are equal across calls, as 0 is. */
export type Shape =
  | "error"
  | "string"
  | "undefined"
  | "bare"
  | "zero"
  | "null"
  | "NaN"
  | "symbol"
  | "hostile";

export const shapes = gs.sampledFrom<Shape>([
  "error",
  "string",
  "undefined",
  "bare",
  "zero",
  "null",
  "NaN",
  "symbol",
  "hostile",
]);

/** A failure value that says where it came from, of the drawn shape. */
export function failure(shape: Shape, label: string): unknown {
  switch (shape) {
    case "error":
      return new Error(label);
    case "string":
      return label;
    case "undefined":
      return undefined;
    case "bare":
      return Object.assign(Object.create(null) as object, { label });
    case "zero":
      return 0;
    case "null":
      return null;
    case "NaN":
      return Number.NaN;
    case "symbol":
      return Symbol(label);
    case "hostile":
      return hostile(label);
  }
}

/** A message for any value, even one that throws when looked at. */
export const describe = (value: unknown): string => {
  try {
    return value instanceof Error ? value.message : String(value);
  } catch {
    return "a value that can't be printed";
  }
};

// ---------------------------------------------------------------------------
// draws

/** How often things fail: 0, never; 3, as often as not. */
export type Chaos = 0 | 1 | 2 | 3;

/**
 * How a call the machine settles ends. "not an Either", for a resource's
 * acquire or release, makes the resource's bracket end with the failure
 * value, which isn't an Either.
 */
export type Outcome = "right" | "left" | "throw" | "reject" | "not an Either";

/** the longest span, in fake ms */
const longest = 40_000;

/**
 * `happy` first, so values shrink toward it, then `failures`, weighted by
 * chaos: never at 0, rarely at 1, often at 2, as often as `happy` at 3.
 */
export function weighted<T>(
  chaos: Chaos,
  happy: T,
  failures: ReadonlyArray<T>,
): gs.PrintableGenerator<T> {
  const copies = [0, 8, 2, 1][chaos] ?? 1;
  return gs.sampledFrom<T>(
    chaos === 0 ? [happy] : [...Array<T>(copies).fill(happy), ...failures],
  );
}

/** fake ms, at four scales: a few, hundreds, seconds, tens of seconds */
export const span = (minValue: number) =>
  gs.oneOf(
    gs.integers({ minValue, maxValue: 10 }),
    gs.integers({ minValue, maxValue: 250 }),
    gs.integers({ minValue, maxValue: 5_000 }),
    gs.integers({ minValue, maxValue: longest }),
  );

// ---------------------------------------------------------------------------
// unhandled rejections

/**
 * Collects the unhandled rejections of one test case: Vitest would report
 * them once the test ends, where Hegel can't shrink them.
 */
export function catchUnhandled(): { readonly stop: () => Array<unknown> } {
  const caught: Array<unknown> = [];
  const listener = (reason: unknown) => {
    caught.push(reason);
  };
  process.on("unhandledRejection", listener);

  return {
    stop: () => {
      process.off("unhandledRejection", listener);
      return caught;
    },
  };
}
