import { Command } from "commander";

import { printJSON, printTable } from "../lib/output.js";
import { resolveCube } from "../lib/resolve.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { parseLabels } from "./cubes.js";

/** Collects a repeatable option's raw values, in the order given. */
function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/** `krova snapshots` — snapshot and restore a Cube's disk. */
export function snapshotsCommand(): Command {
  const cmd = new Command("snapshots").description("snapshot and restore a Cube's disk");

  cmd
    .command("list")
    .argument("<cube>", "cube name or ID")
    .description("list a Cube's snapshots")
    .action(async (cubeRef: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const snaps = await client.snapshots.list(space, id);
      if (rt.json) return printJSON(snaps);
      printTable(
        ["ID", "NAME", "STATUS", "KIND", "SIZE (BYTES)", "CREATED"],
        snaps.map((s) => [
          s.id,
          s.name,
          s.status,
          s.kind,
          s.sizeBytes == null ? "" : String(s.sizeBytes),
          s.createdAt,
        ]),
      );
    });

  cmd
    .command("create")
    .argument("<cube>", "cube name or ID")
    .option("--name <name>", "a name for the snapshot")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("create a snapshot of a Cube's disk (for a consistent copy, pause the Cube first and resume only after the snapshot completes)")
    .action(async (cubeRef: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const snap = await client.snapshots.create(
        space,
        id,
        opts.name ? { name: opts.name } : {},
        opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined,
      );
      if (rt.json) return printJSON(snap);
      process.stdout.write(`Created snapshot ${snap.id} (${snap.status})\n`);
    });

  cmd
    .command("rm")
    .argument("<cube>", "cube name or ID")
    .argument("<snapshot-id>", "the snapshot ID (see `krova snapshots list`)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("delete a snapshot (permanent)")
    .action(async (cubeRef: string, snapshotId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      if (shouldConfirm(opts)) {
        // Show the snapshot's name when we can find it; the ID alone is hard to recognize.
        const name = (await client.snapshots.list(space, id).catch(() => [])).find(
          (s) => s.id === snapshotId,
        )?.name;
        const ok = await confirm(
          `Delete snapshot ${name ? `"${name}" (${snapshotId})` : snapshotId} of cube ${cubeRef}? This is permanent and cannot be undone. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }
      await client.snapshots.delete(space, id, snapshotId);
      if (rt.json) return printJSON({ id: snapshotId, result: "deleted" });
      process.stdout.write(`Deleted snapshot ${snapshotId}\n`);
    });

  cmd
    .command("template")
    .argument("<cube>", "cube name or ID")
    .argument("<snapshot-id>", "the snapshot ID (see `krova snapshots list`)")
    .option("--off", "turn the template back into an ordinary snapshot")
    .option("--label <key=value>", "set a label on the snapshot, repeatable. The labels you give REPLACE all of the snapshot's labels", collect)
    .description(
      "make a snapshot a template, which Cubes can be created from (`krova cubes create --from-snapshot`) and which retention never removes",
    )
    .action(async (cubeRef: string, snapshotId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      // Checked before any request so a typo never marks anything.
      const labels = opts.label === undefined ? undefined : parseLabels(opts.label as string[], "--label");
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const on = !opts.off;
      const snap = await client.snapshots.setTemplate(space, id, snapshotId, labels === undefined ? on : { isTemplate: on, labels });
      if (rt.json) return printJSON(snap);
      process.stdout.write(
        on
          ? `Snapshot ${snap.id} is now a template. Create a Cube from it with: krova cubes create --from-snapshot ${snap.id}\n`
          : `Snapshot ${snap.id} is no longer a template\n`,
      );
    });

  cmd
    .command("restore")
    .argument("<cube>", "cube name or ID")
    .argument("<snapshot-id>", "the snapshot to restore the Cube's disk from")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe); without one a retry is refused with 422 once the first request was accepted")
    .description("restore a Cube's disk from one of its snapshots (replaces the disk)")
    .action(async (cubeRef: string, snapshotId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      await client.cubes.restore(space, id, snapshotId, opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined);
      if (rt.json) return printJSON({ id, snapshotId, result: "restore enqueued" });
      process.stdout.write(`Restore of cube ${id} from ${snapshotId} enqueued\n`);
    });

  return cmd;
}
