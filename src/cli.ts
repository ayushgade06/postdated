#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { formatChecks, realDeps, runDoctor } from "./doctor.js";

const USAGE = "Usage: postdated <command>\n\nCommands:\n  doctor   check that this machine can run a night\n";

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

/** Runs one command and returns the exit code. */
export async function main(argv: string[], io: Io, deps = realDeps, cwd = process.cwd()): Promise<number> {
  const [command] = argv;
  if (command === "doctor") {
    const checks = await runDoctor(deps, cwd);
    io.out(formatChecks(checks));
    return checks.every((c) => c.ok) ? 0 : 1;
  }
  if (command === undefined || command === "help" || command === "--help") {
    io.out(USAGE);
    return command === undefined ? 1 : 0;
  }
  io.err(`Unknown command: ${command}\n${USAGE}`);
  return 1;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const io: Io = { out: (t) => process.stdout.write(t), err: (t) => process.stderr.write(t) };
  process.exitCode = await main(process.argv.slice(2), io);
}
