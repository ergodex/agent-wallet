/**
 * The owner at a keyboard: prompts that need a real terminal (a script or a model piping text in is
 * refused), and hidden input for the password and the recovery phrase (no echo, never argv).
 */
import { createInterface } from "node:readline/promises";
import { WalletError } from "./store.ts";

export function requireTty(what: string, needStdout = false): void {
  if (!process.stdin.isTTY || (needStdout && !process.stdout.isTTY)) throw new WalletError(`${what} asks the owner at a terminal; run it yourself, by hand${needStdout ? ", with the output on the screen (not piped)" : ""}`);
}

/** A line typed at the terminal, shown as typed. Prompts go to stderr: stdout keeps only results. */
export async function ask(prompt: string): Promise<string> {
  requireTty("this command");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(prompt)).trim();
  } finally {
    rl.close();
  }
}

/** A line typed without echo (raw mode); Ctrl-C cancels. */
export function askHidden(prompt: string): Promise<string> {
  requireTty("this command");
  const stdin = process.stdin;
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003" || ch === "\u0004") return finish(new WalletError("cancelled"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

/** A new password, typed twice. */
export async function askNewPassword(): Promise<string> {
  const first = await askHidden("New keystore password (12 characters or more): ");
  const second = await askHidden("The same password again: ");
  if (first !== second) throw new WalletError("the two passwords differ");
  return first;
}
