// The compiled entry point is a command: make it executable (npm does the same on install).
import { chmodSync } from "node:fs";

chmodSync(new URL("../dist/cli.js", import.meta.url), 0o755);
