// Where things are, whether the tests run from the TypeScript sources or from the compiled `build/`.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** The repository root: the first directory up from here that holds package.json. */
function findRoot(): string {
  let dir = here;
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, "package.json"))) return dir;
    dir = dirname(dir);
  }
  throw new Error("package.json not found above the tests");
}

export const ROOT = findRoot();

export const fixturePath = (name: string) => join(ROOT, "test", "fixtures", name);

/** The command as these tests run it: cli.js next to the compiled tests, or cli.ts from the sources. */
const fromSource = import.meta.url.endsWith(".ts");
export const CLI = join(here, "..", "src", fromSource ? "cli.ts" : "cli.js");
export const CLI_FLAGS = fromSource ? ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"] : [];
