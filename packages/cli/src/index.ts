import { DEFAULT_BASE_URL, ENV, load, resolve } from "./lib/config.js";
import { errorHint } from "./lib/hints.js";
import { exitQuietlyOnBrokenPipe } from "./lib/output.js";
import { activeRuntime } from "./lib/runtime.js";
import { buildProgram } from "./program.js";

exitQuietlyOnBrokenPipe();

/** The base URL for a connection hint: the one the failing command resolved,
 *  else what the environment and saved context would give. */
function hintBaseUrl(): string {
  const active = activeRuntime();
  if (active) return active.baseUrl;
  try {
    return resolve(load(), {}).baseUrl;
  } catch {
    return process.env[ENV.baseUrl] || DEFAULT_BASE_URL;
  }
}

async function main(): Promise<void> {
  try {
    await buildProgram().parseAsync(process.argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    // One actionable line under the error. Not in JSON mode: errors there stay
    // exactly as they were (plain text on stderr), so a script's parsing is unchanged.
    if (!activeRuntime()?.json) {
      const hint = errorHint(err, hintBaseUrl());
      if (hint) process.stderr.write(`${hint}\n`);
    }
    process.exitCode = 1;
  }
}

void main();
