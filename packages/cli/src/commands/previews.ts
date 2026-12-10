import type { Preview } from "@krovacloud/sdk";
import { Command, Option } from "commander";

import { printJSON, printKeyValue, printTable, sanitizeForTerminal } from "../lib/output.js";
import { resolveCube } from "../lib/resolve.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 604_800;

/** A whole number in `min`..`max`, as typed. Checked before any request. */
function wholeNumber(flag: string, raw: string, min: number, max: number): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${flag} must be a whole number from ${min} to ${max} (got "${raw}").`);
  }
  return n;
}

function previewPairs(p: Preview): Array<[string, string]> {
  const pairs: Array<[string, string]> = [
    ["ID", p.id],
    ["Cube", p.cubeId],
    ["Port", String(p.port)],
    ["Mode", p.mode],
    ["Status", p.status],
    ["Hostname", p.hostname],
    ["Expires", p.expiresAt],
    ["Created", p.createdAt],
    ["Ready", p.readyAt ?? "-"],
    ["Ended", p.endedAt ?? "-"],
    ["End reason", p.endReason ?? "-"],
  ];
  return pairs.map(([k, v]) => [k, sanitizeForTerminal(v)]);
}

/** `krova previews` — private links to a Cube's ports. */
export function previewsCommand(): Command {
  const cmd = new Command("previews").description(
    "manage a Cube's preview links: a private link to one port, shown once when you create it",
  );

  cmd
    .command("list")
    .aliases(["ls"])
    .argument("<cube>", "cube name or ID")
    .description("list a Cube's preview links, newest first (a link itself is never shown again)")
    .action(async (cubeRef: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const previews = await client.previews.list(space, id);
      if (rt.json) return printJSON(previews);
      printTable(
        ["ID", "PORT", "MODE", "STATUS", "HOSTNAME", "EXPIRES"],
        previews.map((p) => [p.id, String(p.port), p.mode, p.status, p.hostname, p.expiresAt]),
      );
    });

  cmd
    .command("create")
    .argument("<cube>", "cube name or ID")
    .requiredOption("--port <n>", "the Cube port the link opens (1 to 65535)")
    .option(
      "--ttl-seconds <n>",
      `how long the link lasts, ${MIN_TTL_SECONDS} to ${MAX_TTL_SECONDS} seconds (7 days; default 3600)`,
    )
    .addOption(
      new Option("--mode <mode>", "metadata shown with the preview; it does not restrict a visitor (default view)").choices([
        "view",
        "control",
      ]),
    )
    .option("--idempotency-key <key>", "idempotency key (24h dedupe); a replay does not show the link again")
    .description(
      "make a private link to a Cube port. The link is shown ONCE, here: anyone who holds it can open the port until it expires or you revoke it, so share it like a password",
    )
    .action(async (cubeRef: string, opts, c: Command) => {
      // Every value is checked before the first request.
      const port = wholeNumber("--port", opts.port as string, 1, 65535);
      const ttlSeconds =
        opts.ttlSeconds === undefined
          ? undefined
          : wholeNumber("--ttl-seconds", opts.ttlSeconds as string, MIN_TTL_SECONDS, MAX_TTL_SECONDS);
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const result = await client.previews.create(
        space,
        id,
        {
          port,
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          ...(opts.mode !== undefined ? { mode: opts.mode as "view" | "control" } : {}),
        },
        opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined,
      );
      if (rt.json) return printJSON(result);
      const { preview, link } = result;
      process.stdout.write(
        sanitizeForTerminal(`Created preview ${preview.id} for port ${preview.port} (${preview.status}, expires ${preview.expiresAt})`) + "\n",
      );
      if (link) {
        process.stdout.write(
          `Link (shown once, never stored; anyone who holds it can open the port):\n${sanitizeForTerminal(link)}\n`,
        );
      } else {
        process.stdout.write(
          "The link was shown by the first request with this idempotency key and is not shown again. Revoke this preview and create another if it was lost.\n",
        );
      }
      process.stdout.write(`Do not open it until the status is ready: krova previews get ${cubeRef} ${preview.id}\n`);
    });

  cmd
    .command("get")
    .argument("<cube>", "cube name or ID")
    .argument("<preview-id>", "the preview ID (see `krova previews list`)")
    .description("show one preview: its hostname and status, never the link")
    .action(async (cubeRef: string, previewId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const preview = await client.previews.get(space, id, previewId);
      if (rt.json) return printJSON(preview);
      printKeyValue(previewPairs(preview));
    });

  cmd
    .command("rm")
    .aliases(["delete"])
    .argument("<cube>", "cube name or ID")
    .argument("<preview-id>", "the preview ID (see `krova previews list`)")
    .description("revoke a preview link; the status reads revoking until the host confirms")
    .action(async (cubeRef: string, previewId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const preview = await client.previews.delete(space, id, previewId);
      if (rt.json) return printJSON(preview);
      process.stdout.write(`${sanitizeForTerminal(`Revoking preview ${preview.id} (${preview.status})`)}\n`);
    });

  return cmd;
}
