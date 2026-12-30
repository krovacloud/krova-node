import { Command } from "commander";

import { resolveAppFromCommand } from "../lib/app-platform.js";
import { printJSON, printKeyValue } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

function appOptions(cmd: Command): Command {
  return cmd
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to");
}

export function buildCommand(): Command {
  const cmd = new Command("build").description("inspect an app's build estimate and clean its build cache");

  appOptions(
    cmd
      .command("estimate")
      .argument("[app]", "app name or ID")
      .description("show the app's build-memory estimate")
  ).action(async (arg: string | undefined, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await resolveAppFromCommand(client, space, arg, opts);
    const estimate = await client.appPlatform.build.estimate(space, app.id);
    if (rt.json) return printJSON(estimate);
    printKeyValue([
      ["App", `${app.name} (${app.id})`],
      ["Estimate", estimate.estimateMb == null ? "—" : `${estimate.estimateMb} MB`],
      ["Source", estimate.source],
      ["Builder", estimate.detected.builder],
      ["Framework", estimate.detected.framework],
      [
        "Lockfile",
        estimate.detected.lockfileMb === undefined ? "—" : `${estimate.detected.lockfileMb} MB`,
      ],
      ["Available", `${estimate.availableMb} MB`],
      [
        "Build lease",
        `${estimate.buildLease.vcpus} vCPU / ${estimate.buildLease.ramMb} MB / ${estimate.buildLease.diskGb} GB`,
      ],
      [
        "Active builds",
        estimate.capState
          ? `${estimate.capState.appActive}/${estimate.capState.appLimit} app, ${estimate.capState.workspaceActive}/${estimate.capState.workspaceLimit} workspace`
          : "—",
      ],
      [
        "Cache",
        estimate.capState
          ? estimate.capState.cacheAvailable
            ? "available"
            : "unavailable"
          : "—",
      ],
      ["Note", estimate.note],
    ]);
  });

  appOptions(
    cmd
      .command("purge-cache")
      .aliases(["purge"])
      .argument("[app]", "app name or ID")
      .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
      .description("clean the app's saved build cache on every host")
  ).action(async (arg: string | undefined, opts, c: Command) => {
    const rt = getRuntime(c);
    const client = makeClient(rt.res);
    const space = await resolveSpace(rt);
    const app = await resolveAppFromCommand(client, space, arg, opts);
    const result = await client.appPlatform.build.purgeCache(space, app.id, {
      ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
    });
    if (rt.json) return printJSON(result);
    if ("purged" in result) {
      process.stdout.write(`No build cache to purge for ${app.name} (${result.reason}).\n`);
      return;
    }
    process.stdout.write(`Build cache purge queued for ${app.name} (job ${result.jobId}).\n`);
  });

  return cmd;
}
