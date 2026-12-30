import { Command } from "commander";

import { resolveAppFromCommand } from "../lib/app-platform.js";
import { printJSON, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { mountRows } from "./mounts.js";

export function volumesCommand(): Command {
  const cmd = new Command("volumes").description("list an app's named volume mounts");

  cmd
    .command("list")
    .aliases(["ls"])
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .description("list an app's named volumes with their backup pointers")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const app = await resolveAppFromCommand(client, space, arg, opts);
      const volumes = await client.appPlatform.volumes.list(space, app.id);
      if (rt.json) return printJSON(volumes);
      if (volumes.length === 0) {
        process.stdout.write(`No volumes on ${app.name}.\n`);
        return;
      }
      printTable(
        ["ID", "KIND", "MOUNT PATH", "NAME", "READ ONLY", "SIZE (MB)", "BACKUP"],
        mountRows(volumes),
      );
    });

  return cmd;
}
