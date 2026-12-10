import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

/**
 * Type-checks and runs the `@example` blocks in lib/withPool.ts. fp-ts-docs
 * does the same when it builds the docs; this does it with the tests, so CI
 * catches an example that no longer compiles or passes.
 *
 * An example imports the package as `fp-ts-pool`, checks with `assert`,
 * and ends with `void <promise>`. The harness points the import at lib/,
 * exports that promise, and awaits it.
 */

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "tests/.examples");

interface Example {
  readonly name: string;
  readonly file: string;
}

/** The text of every `@example` tag, with the name of the export it documents. */
function extractExamples(source: string) {
  const examples: Array<{ name: string; code: string }> = [];
  // a doc comment that doesn't close before the export it documents
  const documented =
    /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*export (?:const|function) (\w+)/g;

  for (const [, comment = "", name = ""] of source.matchAll(documented)) {
    const lines = comment
      .split("\n")
      .map((line) => line.replace(/^\s*\* ?/, ""));
    let code: Array<string> | undefined;

    for (const line of [...lines, "@end"]) {
      if (line.startsWith("@")) {
        if (code) {
          examples.push({ name, code: code.join("\n").trim() });
        }
        code = line.startsWith("@example") ? [] : undefined;
      } else {
        code?.push(line);
      }
    }
  }

  return examples;
}

function writeExamples(): ReadonlyArray<Example> {
  const source = readFileSync(path.join(root, "lib/withPool.ts"), "utf8");
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  return extractExamples(source).map(({ name, code }, i) => {
    if (!/^void /m.test(code)) {
      throw new Error(`the ${name} example doesn't end with void <promise>`);
    }

    const module = [
      code.includes("assert.") ? `import * as assert from "assert";` : "",
      code
        .replace(
          /from (['"])fp-ts-pool(?:\/(\w+))?\1/g,
          (_, _quote, entry?: string) =>
            `from "../../lib/${entry ?? "index"}.js"`,
        )
        .replace(/^void /m, "export default "),
    ].join("\n");

    const file = path.join(outDir, `${name}-${String(i)}.ts`);
    writeFileSync(file, module);
    return { name, file };
  });
}

const examples = writeExamples();

test("the main entry points have examples", () => {
  expect(examples.map(({ name }) => name)).toEqual(
    expect.arrayContaining(["pool", "withPool"]),
  );
});

test("the examples type-check", () => {
  const config = ts.getParsedCommandLineOfConfigFile(
    path.join(root, "tsconfig.eslint.json"),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined },
  );
  if (config === undefined) {
    throw new Error("can't read tsconfig.eslint.json");
  }

  const files = examples.map(({ file }) => file);
  const program = ts.createProgram(files, config.options);
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter(({ file }) => file !== undefined && files.includes(file.fileName));

  expect(
    ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (name) => name,
      getCurrentDirectory: () => root,
      getNewLine: () => "\n",
    }),
  ).toBe("");
});

test.each(examples)("the $name example runs", async ({ file }) => {
  const example = (await import(/* @vite-ignore */ file)) as {
    readonly default: Promise<unknown>;
  };
  await example.default;
});
