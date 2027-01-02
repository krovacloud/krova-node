import type { AppBackup, Backup, BackupShare, KrovaClient } from "@krovacloud/sdk";
import { Command } from "commander";

import {
  appRefFrom,
  optionalProjectFilter,
  parsePositiveInt,
  resolveApp,
} from "../lib/app-platform.js";
import { loadKrovaConfig } from "../lib/krova-config.js";
import { printJSON, printKeyValue, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";

function configuredApp(): string | undefined {
  try {
    return loadKrovaConfig()?.config.app;
  } catch {
    return undefined;
  }
}

/** App-platform backup commands run when --app/--project is given or krova.toml names an app. */
function isAppMode(opts: Record<string, unknown>): boolean {
  return (
    typeof opts.app === "string" ||
    typeof opts.project === "string" ||
    configuredApp() !== undefined
  );
}

async function appForBackups(
  client: KrovaClient,
  spaceId: string,
  opts: Record<string, unknown>,
) {
  const config = loadKrovaConfig()?.config ?? {};
  const projectId = await optionalProjectFilter(client, spaceId, opts.project, config);
  const ref = appRefFrom(undefined, opts.app, config);
  return resolveApp(client, spaceId, ref, { ...(projectId ? { projectId } : {}) });
}

function appBackupRows(backups: AppBackup[]): string[][] {
  return backups.map((b) => [
    b.id,
    b.status,
    b.targetKind,
    b.sizeBytes == null ? "" : String(b.sizeBytes),
    String(b.policyId ?? ""),
    b.createdAt,
  ]);
}

function appBackupOptions(cmd: Command): Command {
  return cmd
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to");
}

/**
 * Resolve a backup name-or-id to an id, the same rule as `resolveCube`: an
 * exact id wins; else exactly one exact name match; else a clear error.
 */
export async function resolveBackup(
  client: KrovaClient,
  spaceId: string,
  ref: string
): Promise<string> {
  const backups = await client.backups.list(spaceId);
  if (backups.some((b) => b.id === ref)) return ref;
  const byName = backups.filter((b) => b.name === ref);
  if (byName.length === 1) return byName[0]!.id;
  if (byName.length === 0) {
    throw new Error(
      `no backup named or with ID "${ref}" in this space (see \`krova backups list\`)`
    );
  }
  const ids = byName.map((b) => b.id).join(", ");
  throw new Error(
    `backup name "${ref}" is ambiguous: it matches ${byName.length} backups (${ids}) — use the backup ID instead`
  );
}

/** One row of `krova backups shares`: which way it goes, and the other space. */
export function shareRows(list: { incoming: BackupShare[]; outgoing: BackupShare[] }): string[][] {
  const row = (direction: string, s: BackupShare) => [
    s.id,
    direction,
    s.backupName,
    s.counterpartySpaceName,
    s.status,
    s.expiresAt,
  ];
  return [
    ...list.incoming.map((s) => row("incoming", s)),
    ...list.outgoing.map((s) => row("outgoing", s)),
  ];
}

function backupPairs(b: Backup): Array<[string, string]> {
  return [
    ["ID", b.id],
    ["Name", b.name],
    ["Status", b.status],
    ["From Cube", `${b.originalCubeName} (${b.originalCubeId})`],
    ["Size (bytes)", b.sizeBytes == null ? "" : String(b.sizeBytes)],
    ["Disk (GB)", String(b.diskSizeGb)],
    ["Shared from", b.sharedFromBackupId ?? ""],
    ["Created", b.createdAt],
  ];
}

/**
 * `krova backups` — list, download and share backups, and answer shares.
 *
 * Every subcommand needs the Backups permissions on the API key's member:
 * View Backups to read, Manage Backups for everything else.
 */
export function backupsCommand(): Command {
  const cmd = new Command("backups").description(
    "list, download and share backups, and answer backup shares"
  );

  appBackupOptions(
    cmd
      .command("list")
      .description(
        "list this space's legacy Cube backups, or an app's backups with --app (or krova.toml app)",
      ),
  ).action(async (opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    if (isAppMode(opts)) {
      const app = await appForBackups(client, space, opts);
      const backups = await client.appPlatform.backups.list(space, app.id);
      if (rt.json) return printJSON(backups);
      if (backups.length === 0) {
        process.stdout.write(`No backups for ${app.name} yet. Create one with \`krova backups create --app ${app.name}\`.\n`);
        return;
      }
      printTable(
        ["ID", "STATUS", "TARGET", "SIZE (BYTES)", "POLICY", "CREATED"],
        appBackupRows(backups),
      );
      return;
    }
    const backups = await client.backups.list(space);
    if (rt.json) return printJSON(backups);
    printTable(
      ["ID", "NAME", "STATUS", "SIZE (BYTES)", "SHARED FROM", "CREATED"],
      backups.map((b) => [
        b.id,
        b.name,
        b.status,
        b.sizeBytes == null ? "" : String(b.sizeBytes),
        b.sharedFromBackupId ?? "",
        b.createdAt,
      ]),
    );
  });

  appBackupOptions(
    cmd
      .command("get")
      .argument("<backup>", "backup name or ID")
      .description("show one backup"),
  ).action(async (ref: string, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    if (isAppMode(opts)) {
      const app = await appForBackups(client, space, opts);
      const backup = await client.appPlatform.backups.get(space, app.id, ref);
      if (rt.json) return printJSON(backup);
      printTable(
        ["ID", "STATUS", "TARGET", "SIZE (BYTES)", "POLICY", "CREATED"],
        appBackupRows([backup]),
      );
      return;
    }
    const backup = await client.backups.get(space, await resolveBackup(client, space, ref));
    if (rt.json) return printJSON(backup);
    printKeyValue(backupPairs(backup));
  });

  appBackupOptions(
    cmd
      .command("download")
      .argument("<backup>", "backup name or ID (or app backup ID with --app)")
      .description("print a link to download the backup's .cube archive (valid for 15 minutes)"),
  ).action(async (ref: string, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    if (isAppMode(opts)) {
      const app = await appForBackups(client, space, opts);
      const link = await client.appPlatform.backups.download(space, app.id, ref);
      if (rt.json) return printJSON(link);
      printKeyValue([
        ["URL", link.url ?? ""],
        ["File", link.filename ?? ""],
        ["Size (bytes)", link.sizeBytes == null ? "" : String(link.sizeBytes)],
        ["Expires", link.expiresAt ?? ""],
      ]);
      process.stderr.write(
        "Anyone with this link can download the archive until it expires. Do not paste it anywhere shared.\n"
      );
      return;
    }
    const link = await client.backups.download(space, await resolveBackup(client, space, ref));
    if (rt.json) return printJSON(link);
    if (!link) throw new Error("the API returned no download link");
    printKeyValue([
      ["URL", link.url ?? ""],
      ["File", link.filename ?? ""],
      ["Size (bytes)", link.sizeBytes == null ? "" : String(link.sizeBytes)],
      ["Expires", link.expiresAt ?? ""],
    ]);
    // The link needs no further authentication, and the archive is the whole disk.
    process.stderr.write(
      "Anyone with this link can download the archive until it expires. Do not paste it anywhere shared.\n"
    );
  });

  appBackupOptions(
    cmd
      .command("log")
      .argument("<backup-id>", "the app backup ID (see `krova backups list --app <app>`)")
      .description("show the run log of an app backup (use --app or krova.toml app)"),
  ).action(async (backupId: string, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await appForBackups(client, space, opts);
    const log = await client.appPlatform.backups.log(space, app.id, backupId);
    if (rt.json) return printJSON(log);
    if (log.lines.length === 0) {
      process.stdout.write(`No log lines for backup ${backupId}.\n`);
      return;
    }
    printTable(
      ["SEQUENCE", "LEVEL", "MESSAGE", "CREATED"],
      log.lines.map((l) => [String(l.sequence), l.level, l.message, l.createdAt]),
    );
  });

  cmd
    .command("share")
    .argument("<backup>", "backup name or ID")
    .argument("<destination-space-id>", "the space to offer a copy to")
    .option("--idempotency-key <key>", "replaying the same key returns the original request")
    .description(
      "offer a copy of a backup to another space; it pays for its copy once it accepts (48 hours)"
    )
    .action(async (ref: string, destinationSpaceId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const share = await client.backups.share(
        space,
        await resolveBackup(client, space, ref),
        { destinationSpaceId },
        opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined
      );
      if (rt.json) return printJSON(share);
      process.stdout.write(
        `Share ${share.id} requested. ${share.counterpartySpaceName} has until ${share.expiresAt} to accept.\n`
      );
    });

  cmd
    .command("shares")
    .description("list pending backup shares into and out of this space")
    .action(async (_opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const list = await client.backupShares.list(space);
      if (rt.json) return printJSON(list);
      printTable(["ID", "DIRECTION", "BACKUP", "OTHER SPACE", "STATUS", "EXPIRES"], shareRows(list));
    });

  cmd
    .command("accept")
    .argument("<share-id>", "an incoming share (see `krova backups shares`)")
    .description("accept a backup shared with this space; its storage is billed to this space")
    .action(async (shareId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const accepted = await client.backupShares.accept(space, shareId);
      if (rt.json) return printJSON(accepted);
      process.stdout.write(
        `Accepted. The copy is backup ${accepted.backup.id} ("${accepted.backup.name}").\n`
      );
    });

  cmd
    .command("decline")
    .argument("<share-id>", "an incoming share (see `krova backups shares`)")
    .description("decline a backup shared with this space")
    .action(async (shareId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const share = await client.backupShares.decline(space, shareId);
      if (rt.json) return printJSON(share);
      process.stdout.write(`Declined share ${share.id}. Nothing was copied.\n`);
    });

  cmd
    .command("cancel")
    .argument("<share-id>", "an outgoing share (see `krova backups shares`)")
    .description("withdraw a pending share this space offered")
    .action(async (shareId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const share = await client.backupShares.cancel(space, shareId);
      if (rt.json) return printJSON(share);
      process.stdout.write(`Canceled share ${share.id}.\n`);
    });

  appBackupOptions(
    cmd
      .command("create")
      .option("--target-kind <kind>", "volume_archive (default) or db_dump")
      .option("--destination <id>", "backup destination ID (see `krova backups destinations list`)")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .description("start a manual backup of an app (use --app or krova.toml app)"),
  ).action(async (opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await appForBackups(client, space, opts);
    const targetKind =
      typeof opts.targetKind === "string" ? opts.targetKind : "volume_archive";
    if (targetKind !== "volume_archive" && targetKind !== "db_dump") {
      throw new Error(`--target-kind must be "volume_archive" or "db_dump" (got "${targetKind}")`);
    }
    const result = await client.appPlatform.backups.create(
      space,
      app.id,
      {
        targetKind,
        ...(typeof opts.destination === "string" ? { destinationId: opts.destination } : {}),
      },
      opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
    );
    if (rt.json) return printJSON(result);
    process.stdout.write(`Backup ${result.backupId} queued for ${app.name} (${result.status})\n`);
  });

  appBackupOptions(
    cmd
      .command("restore")
      .argument("<backup-id>", "the backup ID (see `krova backups list --app <app>`)")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .option("-y, --yes", "skip the confirmation prompt")
      .description("restore a backup into its app (replaces current data)"),
  ).action(async (backupId: string, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await appForBackups(client, space, opts);
    if (shouldConfirm(opts)) {
      const ok = await confirm(
        `Restore backup ${backupId} into ${app.name}? Current data is replaced. [y/N] `,
      );
      if (!ok) return printAborted(rt.json);
    }
    const result = await client.appPlatform.backups.restore(
      space,
      app.id,
      backupId,
      {
        confirm: "restore",
        ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
      },
    );
    if (rt.json) return printJSON(result);
    process.stdout.write(`Restore ${result.restoreId} queued for ${app.name} (${result.status})\n`);
  });

  appBackupOptions(
    cmd
      .command("rm")
      .aliases(["delete"])
      .argument("<backup-id>", "the backup ID to delete")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .option("-y, --yes", "skip the confirmation prompt")
      .description("delete one app backup (permanent)"),
  ).action(async (backupId: string, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await appForBackups(client, space, opts);
    if (shouldConfirm(opts)) {
      const ok = await confirm(`Delete backup ${backupId} of ${app.name}? This is permanent. [y/N] `);
      if (!ok) return printAborted(rt.json);
    }
    const result = await client.appPlatform.backups.delete(space, app.id, backupId, {
      confirm: true,
      ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
    });
    if (rt.json) return printJSON(result);
    process.stdout.write(`Deleted backup ${result.id}\n`);
  });

  const policies = cmd
    .command("policies")
    .description("manage an app's scheduled backup policies");

  appBackupOptions(
    policies
      .command("list")
      .argument("[app]", "app name or ID")
      .description("list backup policies for an app"),
  ).action(async (arg: string | undefined, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const config = loadKrovaConfig()?.config ?? {};
    const projectId = await optionalProjectFilter(client, space, opts.project, config);
    const ref = appRefFrom(arg, opts.app, config);
    const app = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
    const list = await client.appPlatform.backupPolicies.list(space, app.id);
    if (rt.json) return printJSON(list);
    if (list.length === 0) {
      process.stdout.write(`No backup policies for ${app.name}.\n`);
      return;
    }
    printTable(
      ["ID", "CRON", "TARGET", "DESTINATION", "ENABLED", "NEXT RUN"],
      list.map((p) => [
        p.id,
        p.cron,
        p.targetKind,
        p.destinationId,
        p.enabled ? "yes" : "no",
        p.nextRunAt ?? "",
      ]),
    );
  });

  appBackupOptions(
    policies
      .command("create")
      .option("--destination <id>", "backup destination ID")
      .option("--target-kind <kind>", "volume_archive (default) or db_dump")
      .option("--cron <expr>", "5-field cron schedule (UTC unless --timezone)")
      .option("--timezone <tz>", "IANA timezone for the cron schedule")
      .option("--keep-latest <n>", "keep this many latest backups")
      .option("--keep-daily <n>", "keep this many daily backups")
      .option("--keep-weekly <n>", "keep this many weekly backups")
      .option("--keep-monthly <n>", "keep this many monthly backups")
      .option("--volume-id <id>", "volume to archive (volume_archive)")
      .option("--db-service <name>", "database service to dump (db_dump)")
      .option("--db-engine <engine>", "database engine (db_dump)")
      .option("--disabled", "create the policy disabled")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .description("create a scheduled backup policy for an app"),
  ).action(async (opts, c: Command) => {
    if (!opts.destination || !opts.cron) {
      throw new Error("--destination and --cron are required");
    }
    const targetKind =
      typeof opts.targetKind === "string" ? opts.targetKind : "volume_archive";
    if (targetKind !== "volume_archive" && targetKind !== "db_dump") {
      throw new Error(`--target-kind must be "volume_archive" or "db_dump" (got "${targetKind}")`);
    }
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await appForBackups(client, space, opts);
    const num = (raw: unknown, flag: string): number | undefined =>
      raw === undefined ? undefined : parsePositiveInt(raw, flag);
    const policy = await client.appPlatform.backupPolicies.create(
      space,
      app.id,
      {
        destinationId: String(opts.destination),
        targetKind,
        cron: String(opts.cron),
        ...(typeof opts.timezone === "string" ? { timezone: opts.timezone } : {}),
        ...(opts.keepLatest !== undefined ? { keepLatestCount: num(opts.keepLatest, "--keep-latest") } : {}),
        ...(opts.keepDaily !== undefined ? { keepDaily: num(opts.keepDaily, "--keep-daily") } : {}),
        ...(opts.keepWeekly !== undefined ? { keepWeekly: num(opts.keepWeekly, "--keep-weekly") } : {}),
        ...(opts.keepMonthly !== undefined ? { keepMonthly: num(opts.keepMonthly, "--keep-monthly") } : {}),
        ...(typeof opts.volumeId === "string" ? { volumeId: opts.volumeId } : {}),
        ...(typeof opts.dbService === "string" ? { dbService: opts.dbService } : {}),
        ...(typeof opts.dbEngine === "string" ? { dbEngine: opts.dbEngine } : {}),
        ...(opts.disabled ? { enabled: false } : {}),
      },
      opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
    );
    if (rt.json) return printJSON(policy);
    process.stdout.write(`Created backup policy ${policy.id} for ${app.name} (cron ${policy.cron})\n`);
  });

  appBackupOptions(
    policies
      .command("update")
      .argument("<policy-id>", "the policy ID")
      .option("--cron <expr>", "new 5-field cron schedule")
      .option("--timezone <tz>", "new IANA timezone")
      .option("--keep-latest <n>", "keep this many latest backups")
      .option("--keep-daily <n>", "keep this many daily backups")
      .option("--keep-weekly <n>", "keep this many weekly backups")
      .option("--keep-monthly <n>", "keep this many monthly backups")
      .option("--enable", "enable the policy")
      .option("--disable", "disable the policy")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .description("change a backup policy"),
  ).action(async (policyId: string, opts, c: Command) => {
    if (opts.enable && opts.disable) throw new Error("pass --enable or --disable, not both");
    const body: Record<string, unknown> = {};
    for (const [key, field] of [
      ["cron", "cron"],
      ["timezone", "timezone"],
    ] as const) {
      if (typeof opts[key] === "string") body[field] = opts[key];
    }
    for (const [key, field] of [
      ["keepLatest", "keepLatestCount"],
      ["keepDaily", "keepDaily"],
      ["keepWeekly", "keepWeekly"],
      ["keepMonthly", "keepMonthly"],
    ] as const) {
      if (opts[key] !== undefined) body[field] = parsePositiveInt(opts[key], `--${key}`);
    }
    if (opts.enable) body.enabled = true;
    if (opts.disable) body.enabled = false;
    if (Object.keys(body).length === 0) throw new Error("nothing to update: pass at least one option");
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await appForBackups(client, space, opts);
    const policy = await client.appPlatform.backupPolicies.update(
      space,
      app.id,
      policyId,
      body as never,
      opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
    );
    if (rt.json) return printJSON(policy);
    process.stdout.write(`Updated backup policy ${policy.id} for ${app.name}\n`);
  });

  appBackupOptions(
    policies
      .command("run")
      .argument("<policy-id>", "the policy ID")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .description("run a backup policy now (the schedule is kept)"),
  ).action(async (policyId: string, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await appForBackups(client, space, opts);
    const result = await client.appPlatform.backupPolicies.run(
      space,
      app.id,
      policyId,
      opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
    );
    if (rt.json) return printJSON(result);
    process.stdout.write(
      `Backup ${result.backupId} queued from policy ${policyId} for ${app.name} (${result.status})\n`,
    );
  });

  appBackupOptions(
    policies
      .command("remove")
      .aliases(["rm", "delete"])
      .argument("<policy-id>", "the policy ID")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .description("delete a backup policy"),
  ).action(async (policyId: string, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await appForBackups(client, space, opts);
    const result = await client.appPlatform.backupPolicies.delete(
      space,
      app.id,
      policyId,
      opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
    );
    if (rt.json) return printJSON(result);
    process.stdout.write(`Deleted backup policy ${result.id}\n`);
  });

  const destinations = cmd
    .command("destinations")
    .description("list backup destinations (create/edit them in the dashboard or with an OAuth credential)");
  destinations
    .command("list")
    .description("list this space's backup destinations")
    .action(async (_opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const list = await client.appPlatform.backupDestinations.list(space);
      if (rt.json) return printJSON(list);
      if (list.length === 0) {
        process.stdout.write("No backup destinations configured.\n");
        return;
      }
      printTable(
        ["ID", "NAME", "PROVIDER", "BUCKET", "REGION", "STATUS"],
        list.map((d) => [d.id, d.name, d.provider, d.bucket, d.region, d.status]),
      );
    });

  return cmd;
}
