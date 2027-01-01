import { createRequire } from "node:module";

import { Command } from "commander";

import { printJSON } from "../lib/output.js";
import { getRuntime } from "../lib/runtime.js";

const require = createRequire(import.meta.url);
// The built file is dist/index.js, so package.json is one level up; run from
// source (`pnpm dev`, `tsx`) this file is src/commands/version.ts, so it is two up.
function readPackage(): { version: string } {
  try {
    return require("../package.json") as { version: string };
  } catch {
    return require("../../package.json") as { version: string };
  }
}
const pkg = readPackage();

export const CLI_VERSION = pkg.version;

export function versionCommand(): Command {
  return new Command("version")
    .description("print the krova CLI version")
    .action((_opts, cmd: Command) => {
      const rt = getRuntime(cmd, { apiCall: false });
      const info = {
        version: CLI_VERSION,
        node: process.version,
        platform: `${process.platform}/${process.arch}`,
      };
      if (rt.json) return printJSON(info);
      process.stdout.write(`krova ${info.version} (node ${info.node}, ${info.platform})\n`);
    });
}
