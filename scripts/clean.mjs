// Removes build output so a build never ships a file of an older one: `dist` (the package) and
// `build` (the compiled tests) by default, or the directories named.
import { rmSync } from "node:fs";

const KNOWN = ["dist", "build"];
const asked = process.argv.slice(2);
for (const dir of asked.length ? asked : KNOWN) {
  if (!KNOWN.includes(dir)) throw new Error(`clean: only ${KNOWN.join(" and ")} are build output, not ${dir}`);
  rmSync(new URL(`../${dir}`, import.meta.url), { recursive: true, force: true });
}
