import { Command } from "commander";

import { printJSON, printTable } from "../lib/output.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { parseLabels } from "./cubes.js";

/** Collects a repeatable option's raw values, in the order given. */
function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/** `krova templates` — snapshots kept to create new Cubes from. */
export function templatesCommand(): Command {
  const cmd = new Command("templates").description(
    "list and delete templates: snapshots to create Cubes from (make one with `krova snapshots template`)",
  );

  cmd
    .command("list")
    .option("--label <key=value>", "only templates with this label, as key=value; repeat to add terms (up to 10, all must match exactly)", collect)
    .description("list the Space's templates")
    .action(async (opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const labels = opts.label === undefined ? undefined : parseLabels(opts.label as string[], "--label");
      const templates = await client.templates.list(space, labels === undefined ? undefined : { labels });
      if (rt.json) return printJSON(templates);
      printTable(
        ["ID", "NAME", "STATUS", "SIZE (BYTES)", "SOURCE CUBE", "CREATED"],
        templates.map((t) => [
          t.id,
          t.name,
          t.status,
          t.sizeBytes == null ? "" : String(t.sizeBytes),
          t.sourceCubeId,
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
      // The API has no templates DELETE: a template is deleted through its source Cube's
      // snapshot route, so find the template in the list to learn which Cube that is.
      // Looking it up also means an id that is not a template is never deleted.
      const template = (await client.templates.list(space)).find((t) => t.id === snapshotId);
      if (!template) {
        throw new Error(
          `No template ${snapshotId} in this Space (see \`krova templates list\`). To delete an ordinary snapshot, use \`krova snapshots rm\`.`,
        );
      }
      if (shouldConfirm(opts)) {
        const ok = await confirm(
          `Delete template ${snapshotId}? This is permanent and cannot be undone. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }
      await client.templates.delete(space, template);
      if (rt.json) return printJSON({ id: snapshotId, result: "deleted" });
      process.stdout.write(`Deleted template ${snapshotId}\n`);
    });

  return cmd;
}
