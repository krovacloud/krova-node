import { Command } from "commander";

import { mappingConnectTarget, printJSON, printTable } from "../lib/output.js";
import { resolveCube } from "../lib/resolve.js";
import {
  confirm,
  isOpenWhitelist,
  printAborted,
  publicExposureWarning,
  shouldConfirm,
} from "../lib/safety.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

/** The longest label the API takes for a mapping. */
const MAX_TCP_LABEL_LENGTH = 100;

/** `krova tcp` — manage a Cube's TCP port mappings. */
export function tcpCommand(): Command {
  const cmd = new Command("tcp").description("manage a Cube's TCP port mappings");

  cmd
    .command("list")
    .argument("<cube>", "cube name or ID")
    .description("list a Cube's TCP port mappings")
    .action(async (cubeRef: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const maps = await client.tcpMappings.list(space, id);
      if (rt.json) return printJSON(maps);
      // CONNECT is what a reader actually needs: the table used to print a
      // host port with no host, so building a connect string meant a second
      // command and knowing to combine the two. `host` is the Cube's own
      // stable name (it survives migration), so this string keeps working
      // after the Cube moves — unlike the server's hostname.
      printTable(
        [
          "ID",
          "CUBE PORT",
          "CONNECT",
          "LABEL",
          "STATUS",
          "SSH",
          "UDP",
        ],
        maps.map((m) => [
          m.id,
          String(m.cubePort),
          mappingConnectTarget(m),
          m.label ?? "",
          m.status,
          m.isSsh ? "yes" : "no",
          m.udpEnabled ? "yes" : "no",
        ]),
      );
    });

  cmd
    .command("add")
    .argument("<cube>", "cube name or ID")
    .requiredOption("--port <n>", "the in-Cube port to expose")
    .option(
      "--whitelist <cidr>",
      "restrict access to this IP/CIDR (repeatable)",
      (val: string, acc: string[]) => {
        acc.push(val);
        return acc;
      },
      [] as string[],
    )
    .option("-y, --yes", "skip the confirmation prompt when the port would be open to the whole internet")
    .option("--no-udp", "don't forward UDP on this port (UDP is forwarded by default alongside TCP)")
    .option("--label <text>", "a label for the mapping (up to 100 characters)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("expose a Cube TCP port on the host, optionally IP-restricted")
    .action(async (cubeRef: string, opts, c: Command) => {
      // Checked before any request.
      const label = opts.label as string | undefined;
      if (label !== undefined && [...label].length > MAX_TCP_LABEL_LENGTH) {
        throw new Error(`--label must be at most ${MAX_TCP_LABEL_LENGTH} characters`);
      }
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const cubePort = Number(opts.port);
      if (!Number.isInteger(cubePort) || cubePort <= 0 || cubePort > 65535) {
        throw new Error(`--port must be a valid port (got "${opts.port}").`);
      }
      const whitelist = opts.whitelist as string[];
      // A port with no whitelist (or 0.0.0.0/0, ::/0) is open to everyone. Warn on
      // stderr every time; only a person at a terminal is asked to confirm, so a
      // script keeps working unchanged.
      if (isOpenWhitelist(whitelist)) {
        process.stderr.write(`${publicExposureWarning(cubeRef, cubePort)}\n`);
        if (shouldConfirm(opts)) {
          const ok = await confirm("Open this port to the whole internet? [y/N] ");
          if (!ok) return printAborted(rt.json);
        }
      }
      // ⛔ `whitelistedIps` — NOT `whitelistIps`. The published spec named the
      // field `whitelistIps` while the server has always read
      // `whitelistedIps`, so every `--whitelist` mapping this CLI created was
      // silently published WORLD-OPEN, with a 201 and no error. Reproduced on
      // production 2026-09-02: a mapping added with `--whitelist
      // 203.0.113.0/24` served content to an off-list address.
      //
      // The server now accepts both names, so an older CLI keeps working; this
      // sends the canonical one.
      //
      // ⛔ `udpEnabled` — omit it unless `--no-udp` was passed. The server
      // defaults `udpEnabled` to `true` when the field is absent, so this must
      // NOT send `udpEnabled: opts.udp` (commander defaults `opts.udp` to
      // `true`, but sending that explicitly is fine — sending `false` on mere
      // silence would not be). Only `--no-udp` sets `opts.udp` to `false`, and
      // only then do we send the field at all.
      const mapping = await client.tcpMappings.create(
        space,
        id,
        {
          cubePort,
          ...(whitelist.length ? { whitelistedIps: whitelist } : {}),
          ...(opts.udp === false ? { udpEnabled: false } : {}),
          ...(label !== undefined ? { label } : {}),
        },
        opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined,
      );
      if (rt.json) return printJSON(mapping);
      // Say where to reach it, not just which port was picked — the point of
      // adding a mapping is to connect to it. Falls back to the bare port if
      // the Cube has no host yet (no server assigned).
      process.stdout.write(
        `Mapped cube port ${mapping.cubePort} → ${mappingConnectTarget(mapping)} (${mapping.id})\n`,
      );
    });

  cmd
    .command("rm")
    .argument("<cube>", "cube name or ID")
    .argument("<mapping-id>", "the mapping ID (see `krova tcp list`)")
    .description("remove a TCP port mapping")
    .action(async (cubeRef: string, mappingId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      await client.tcpMappings.delete(space, id, mappingId);
      if (rt.json) return printJSON({ id: mappingId, result: "removed" });
      process.stdout.write(`Removed TCP mapping ${mappingId}\n`);
    });

  return cmd;
}
