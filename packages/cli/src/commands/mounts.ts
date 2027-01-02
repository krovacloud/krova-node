import type { AppMount, CreateAppMountInput, UpdateAppMountInput } from "@krovacloud/sdk";
import { Command } from "commander";

import { parsePositiveInt, resolveAppFromCommand } from "../lib/app-platform.js";
import { printJSON, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";

const MOUNT_KINDS = ["volume", "bind", "file"] as const;
type MountKind = (typeof MOUNT_KINDS)[number];

function mountKind(raw: unknown): MountKind {
  const value = String(raw ?? "").trim();
  if (!MOUNT_KINDS.includes(value as MountKind)) {
    throw new Error(`--kind must be volume, bind or file (got "${String(raw)}")`);
  }
  return value as MountKind;
}

function parseOnOff(raw: unknown, flag: string): boolean {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "on" || value === "true") return true;
  if (value === "off" || value === "false") return false;
  throw new Error(`${flag} must be "on" or "off" (got "${String(raw)}")`);
}

function nonEmpty(raw: unknown, flag: string): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error(`${flag} must not be empty`);
  return value;
}

export function mountRows(mounts: AppMount[]): string[][] {
  return mounts.map((m) => [
    m.id,
    m.kind,
    m.mountPath,
    m.kind === "bind"
      ? m.hostPath
        ? `app-data/${m.hostPath}`
        : "app-data"
      : (m.name ?? ""),
    m.readOnly ? "yes" : "no",
    m.sizeLimitMb == null ? "" : String(m.sizeLimitMb),
    m.backup ? `${m.backup.policyId}${m.backup.enabled ? "" : " (disabled)"}` : "",
  ]);
}

function appOptions(cmd: Command): Command {
  return cmd
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to");
}

export function mountsCommand(): Command {
  const cmd = new Command("mounts").description("manage an app's mounts (volumes, directories and files)");

  appOptions(
    cmd
      .command("list")
      .aliases(["ls"])
      .argument("[app]", "app name or ID")
      .description("list an app's mounts (they apply on the next deploy)"),
  ).action(async (arg: string | undefined, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await resolveAppFromCommand(client, space, arg, opts);
    const mounts = await client.appPlatform.mounts.list(space, app.id);
    if (rt.json) return printJSON(mounts);
    if (mounts.length === 0) {
      process.stdout.write(`No mounts on ${app.name}.\n`);
      return;
    }
    printTable(
      ["ID", "KIND", "MOUNT PATH", "SOURCE", "READ ONLY", "SIZE (MB)", "BACKUP"],
      mountRows(mounts),
    );
  });

  appOptions(
    cmd
      .command("add")
      .aliases(["create"])
      .argument("[app]", "app name or ID")
      .requiredOption("--kind <kind>", "mount kind: volume, bind or file")
      .requiredOption("--mount-path <path>", "absolute path inside the container")
      .option("--name <name>", "volume name or relative path for a file mount")
      .option("--path <path>", "relative data path for a bind mount or file")
      .option("--content <text>", "inline file content (file mounts, up to 256 KiB)")
      .option("--read-only", "mount read-only")
      .option("--size-limit-mb <n>", "size limit in MB for a volume")
      .option("--revision <n>", "require the app to still be on this revision")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .description("add an app mount (applies on the next deploy)"),
  ).action(async (arg: string | undefined, opts, c: Command) => {
    const kind = mountKind(opts.kind);
    const mountPath = nonEmpty(opts.mountPath, "--mount-path");
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await resolveAppFromCommand(client, space, arg, opts);
    const body: CreateAppMountInput = {
      kind,
      mountPath,
      ...(typeof opts.name === "string" ? { name: opts.name } : {}),
      ...(typeof opts.path === "string" ? { path: opts.path } : {}),
      ...(typeof opts.content === "string" ? { content: opts.content } : {}),
      ...(opts.readOnly ? { readOnly: true } : {}),
      ...(opts.sizeLimitMb !== undefined
        ? { sizeLimitMb: parsePositiveInt(opts.sizeLimitMb, "--size-limit-mb") }
        : {}),
      ...(opts.revision !== undefined
        ? { revision: parsePositiveInt(opts.revision, "--revision") }
        : {}),
    };
    const result = await client.appPlatform.mounts.create(space, app.id, body, {
      ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
    });
    if (rt.json) return printJSON(result);
    process.stdout.write(
      `Added ${result.mount.kind} mount ${result.mount.mountPath} to ${app.name} (${result.mount.id}). It applies on the next deployment.\n`,
    );
  });

  appOptions(
    cmd
      .command("update")
      .argument("[app]", "app name or ID")
      .argument("<mount-id>", "the mount ID (see `krova mounts list`)")
      .option("--mount-path <path>", "new absolute path inside the container")
      .option("--name <name>", "new volume name or file path")
      .option("--path <path>", "new relative data path for a bind mount or file")
      .option("--content <text>", "new inline file content")
      .option("--read-only <on|off>", "read-only or writable")
      .option("--size-limit-mb <n>", "new size limit in MB")
      .option("--revision <n>", "require the app to still be on this revision")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .description("change a mount's path, flags or content (kind is immutable)"),
  ).action(async (arg: string | undefined, mountId: string, opts, c: Command) => {
    const body: UpdateAppMountInput = {
      ...(typeof opts.mountPath === "string" ? { mountPath: nonEmpty(opts.mountPath, "--mount-path") } : {}),
      ...(typeof opts.name === "string" ? { name: opts.name } : {}),
      ...(typeof opts.path === "string" ? { path: opts.path } : {}),
      ...(typeof opts.content === "string" ? { content: opts.content } : {}),
      ...(opts.readOnly !== undefined ? { readOnly: parseOnOff(opts.readOnly, "--read-only") } : {}),
      ...(opts.sizeLimitMb !== undefined
        ? { sizeLimitMb: parsePositiveInt(opts.sizeLimitMb, "--size-limit-mb") }
        : {}),
      ...(opts.revision !== undefined
        ? { revision: parsePositiveInt(opts.revision, "--revision") }
        : {}),
    };
    if (Object.keys(body).length === 0) {
      throw new Error("nothing to update: pass at least one field flag (see `krova mounts update --help`)");
    }
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await resolveAppFromCommand(client, space, arg, opts);
    const result = await client.appPlatform.mounts.update(space, app.id, mountId, body, {
      ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
    });
    if (rt.json) return printJSON(result);
    process.stdout.write(
      `Updated mount ${result.mount.id} on ${app.name}: ${result.mount.kind} ${result.mount.mountPath}. It applies on the next deployment.\n`,
    );
  });

  appOptions(
    cmd
      .command("rm")
      .aliases(["remove", "delete"])
      .argument("[app]", "app name or ID")
      .argument("<mount-id>", "the mount ID (see `krova mounts list`)")
      .option("--revision <n>", "require the app to still be on this revision")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .option("-y, --yes", "skip the confirmation prompt")
      .description("remove an app mount (applies on the next deploy)"),
  ).action(async (arg: string | undefined, mountId: string, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await resolveAppFromCommand(client, space, arg, opts);
    if (shouldConfirm(opts)) {
      const ok = await confirm(`Remove mount ${mountId} from ${app.name}? [y/N] `);
      if (!ok) return printAborted(rt.json);
    }
    const result = await client.appPlatform.mounts.delete(space, app.id, mountId, {
      confirm: true,
      ...(opts.revision !== undefined
        ? { revision: parsePositiveInt(opts.revision, "--revision") }
        : {}),
      ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
    });
    if (rt.json) return printJSON(result);
    process.stdout.write(`Removed mount ${result.id} from ${app.name}\n`);
  });

  return cmd;
}
