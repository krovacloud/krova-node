import { Command } from "commander";

import { printJSON, printTable } from "../lib/output.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

/** `krova templates` — snapshots kept to create new Cubes from. */
export function templatesCommand(): Command {
  const cmd = new Command("templates").description(
    "list and delete templates: snapshots to create Cubes from (make one with `krova snapshots template`)",
  );

  cmd
    .command("list")
    .description("list the Space's templates")
    .action(async (_opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const templates = await client.templates.list(space);
      if (rt.json) return printJSON(templates);
      printTable(
        ["ID", "NAME", "STATUS", "SIZE (BYTES)", "SOURCE CUBE", "CREATED"],
        templates.map((t) => [
          t.id,
          t.name,
          t.status,
          t.sizeBytes == null ? "" : String(t.sizeBytes),
          t.sourceCubeId ?? "(deleted)",
          t.createdAt,
        ]),
      );
    });

  cmd
    .command("delete")
    .argument("<snapshot-id>", "the template's snapshot ID (see `krova templates list`)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("delete a template (permanent)")
    .action(async (snapshotId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (shouldConfirm(opts)) {
        const ok = await confirm(
          `Delete template ${snapshotId}? This is permanent and cannot be undone. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }
      await client.templates.delete(space, snapshotId);
      if (rt.json) return printJSON({ id: snapshotId, result: "deleted" });
      process.stdout.write(`Deleted template ${snapshotId}\n`);
    });

  return cmd;
}
