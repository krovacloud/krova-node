import type { AppTemplateSummary, Snapshot } from "@krovacloud/sdk";
import { Command } from "commander";

import {
  collectOption,
  parsePositiveInt,
  resolveTargetProject,
  waitForTemplateRun,
} from "../lib/app-platform.js";
import { loadKrovaConfig } from "../lib/krova-config.js";
import { printJSON, printKeyValue, printTable } from "../lib/output.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { parseLabels } from "./cubes.js";

/** Collects a repeatable option's raw values, in the order given. */
function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function appTemplateRows(templates: AppTemplateSummary[]): string[][] {
  return templates.map((t) => [
    t.slug,
    t.name,
    String(t.version),
    t.category,
    String(t.serviceCount ?? t.services?.length ?? 0),
    t.summary ?? "",
  ]);
}

function parseTemplateInputs(raw: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const value of raw ?? []) {
    const eq = value.indexOf("=");
    if (eq <= 0) throw new Error(`--input must look like key=value (got "${value}")`);
    out[value.slice(0, eq)] = value.slice(eq + 1);
  }
  return out;
}

/**
 * `krova templates` — two catalogs share the route: stack templates on the app
 * platform, and snapshot templates on legacy Spaces. `list` recognises the
 * response shape so both work without a mode flag.
 */
export function templatesCommand(): Command {
  const cmd = new Command("templates").description(
    "list stack templates (app platform) or snapshot templates (legacy), deploy a stack, and delete a snapshot template",
  );

  cmd
    .command("list")
    .option("--label <key=value>", "legacy snapshot templates: only templates with this label, as key=value; repeat (up to 10, all must match)", collect)
    .option("--category <category>", "app-platform stack templates: only this category")
    .option("--q <text>", "app-platform stack templates: search name and description")
    .description("list stack templates (app platform) or snapshot templates (legacy)")
    .action(async (opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (opts.category !== undefined || opts.q !== undefined) {
        if (opts.label !== undefined) {
          throw new Error("--label is for legacy snapshot templates; --category/--q are for stack templates");
        }
        const templates = await client.appPlatform.templates.list(space, {
          ...(typeof opts.category === "string" ? { category: opts.category } : {}),
          ...(typeof opts.q === "string" ? { q: opts.q } : {}),
        });
        if (rt.json) return printJSON(templates);
        printTable(
          ["SLUG", "NAME", "VERSION", "CATEGORY", "SERVICES", "SUMMARY"],
          appTemplateRows(templates),
        );
        return;
      }
      const labels = opts.label === undefined ? undefined : parseLabels(opts.label as string[], "--label");
      const first = await client.templates.listPage(space, {
        ...(labels === undefined ? {} : { labels }),
        page: 1,
        limit: 100,
      });
      const rawFirst = first as unknown as {
        items?: AppTemplateSummary[];
        templates?: Snapshot[];
        pagination?: { totalPages?: number };
      };
      if (Array.isArray(rawFirst.items)) {
        const templates = rawFirst.items;
        if (rt.json) return printJSON(templates);
        printTable(
          ["SLUG", "NAME", "VERSION", "CATEGORY", "SERVICES", "SUMMARY"],
          appTemplateRows(templates),
        );
        return;
      }
      const templates: Snapshot[] = [...(first.templates ?? [])];
      const totalPages = rawFirst.pagination?.totalPages;
      for (let page = 2; typeof totalPages === "number" && page <= totalPages; page++) {
        const next = await client.templates.listPage(space, {
          ...(labels === undefined ? {} : { labels }),
          page,
          limit: 100,
        });
        templates.push(...(next.templates ?? []));
      }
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
    .command("get")
    .argument("<slug>", "the template slug (see `krova templates list`)")
    .option("--version <n>", "template version (default: latest)")
    .description("show a stack template's services and inputs")
    .action(async (slug: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const version =
        opts.version !== undefined ? parsePositiveInt(opts.version, "--version") : undefined;
      const template = await client.appPlatform.templates.get(space, slug, {
        ...(version !== undefined ? { version } : {}),
      });
      if (rt.json) return printJSON(template);
      printKeyValue([
        ["Slug", template.slug],
        ["Name", template.name],
        ["Version", String(template.version)],
        ["Category", template.category],
        ["Summary", template.summary],
        ["Services", String(template.serviceCount ?? template.services?.length ?? 0)],
        ["Requires", JSON.stringify(template.requires)],
        ["Inputs", JSON.stringify(template.inputs ?? {})],
      ]);
      if (template.services?.length) {
        process.stdout.write("\nServices\n");
        printTable(
          ["KEY", "KIND", "ENGINE/IMAGE", "PORT", "DOMAIN"],
          template.services.map((s) => {
            const service = s as Record<string, unknown>;
            return [
              String(service.key ?? service.name ?? ""),
              String(service.kind ?? ""),
              String(service.engine ?? service.image ?? ""),
              String(service.port ?? ""),
              String(service.domain ?? service.hostname ?? ""),
            ];
          }),
        );
      }
    });

  cmd
    .command("deploy")
    .argument("<slug>", "the stack template slug (see `krova templates list`)")
    .option("--project <project>", "project to deploy into (default: krova.toml project, else Default)")
    .option("--input <key=value>", "template input value; repeatable", collectOption)
    .option("--confirm-requires", "confirm growing the Cube to the template's required size (billed hourly above the included block)")
    .option("--database-only", "deploy only the database services of a services-kind template")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("--no-wait", "return after queueing the template run")
    .option("--wait-timeout <seconds>", "give up waiting after this many seconds (default 900)")
    .description("deploy a stack template into a project and wait for its services")
    .action(async (slug: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const project = await resolveTargetProject(client, space, opts.project, config);
      const inputs = parseTemplateInputs(opts.input as string[] | undefined);
      const body = {
        ...(Object.keys(inputs).length ? { inputs } : {}),
        ...(opts.confirmRequires ? { confirmRequires: true } : {}),
        ...(opts.databaseOnly ? { databaseOnly: true } : {}),
      };
      const deploy = await client.appPlatform.templates.deploy(
        space,
        project.id,
        slug,
        body,
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (opts.wait === false) {
        if (rt.json) return printJSON(deploy);
        process.stdout.write(
          `Template ${slug} deployment ${deploy.templateRunId} queued in project ${project.name}\n`,
        );
        return;
      }
      const timeoutS =
        opts.waitTimeout !== undefined
          ? parsePositiveInt(opts.waitTimeout, "--wait-timeout")
          : 900;
      const run = await waitForTemplateRun(client, space, deploy.templateRunId, {
        timeoutMs: timeoutS * 1000,
      });
      if (rt.json) {
        printJSON({ deploy, run });
        if (run.state === "failed" || run.state === "partial") process.exitCode = 1;
        return;
      }
      process.stdout.write(`Template ${slug} run ${run.id}: ${run.state}\n`);
      for (const service of run.services ?? []) {
        process.stdout.write(
          `  ${service.serviceKey}: ${service.status}${service.appId ? ` (app ${service.appId})` : ""}${service.errorCode ? ` — ${service.errorCode}` : ""}\n`,
        );
      }
      if (run.error) {
        process.stdout.write(`Error: ${run.error.code ?? ""} ${run.error.message ?? ""}\n`);
      }
      if (run.state === "failed" || run.state === "partial") process.exitCode = 1;
    });

  cmd
    .command("run")
    .argument("<run-id>", "the template run ID (from `krova templates deploy`)")
    .description("show one template run's state, per-service apps and error")
    .action(async (runId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const run = await client.appPlatform.templates.run(space, runId);
      if (rt.json) return printJSON(run);
      printKeyValue([
        ["ID", run.id],
        ["Project", run.projectId],
        ["Template", `${run.templateSlug}@${run.templateVersion}`],
        ["State", run.state],
        ["Attempt", String(run.attempt)],
        ["Created", run.createdAt],
        ["Started", run.startedAt ?? "—"],
        ["Finished", run.finishedAt ?? "—"],
      ]);
      if (run.services?.length) {
        process.stdout.write("\nServices\n");
        printTable(
          ["SERVICE", "KIND", "STATUS", "APP", "ERROR"],
          run.services.map((s) => [
            s.serviceKey,
            s.kind,
            s.status,
            s.appId ?? "",
            s.errorCode ?? "",
          ]),
        );
      }
      if (run.error) {
        process.stdout.write(`\nError: ${[run.error.code, run.error.message].filter(Boolean).join(" ")}\n`);
      }
      if (run.state === "failed" || run.state === "partial") process.exitCode = 1;
    });

  cmd
    .command("retry")
    .argument("<run-id>", "the failed or partial template run ID")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("retry a failed or partial template run")
    .action(async (runId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const result = await client.appPlatform.templates.retryRun(
        space,
        runId,
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(result);
      process.stdout.write(
        `Template run ${result.templateRunId} retry queued (attempt ${result.attempt}, state ${result.state})\n`,
      );
    });

  cmd
    .command("cancel")
    .argument("<run-id>", "the queued or deploying template run ID")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("cancel a queued or deploying template run")
    .action(async (runId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (shouldConfirm(opts)) {
        const ok = await confirm(`Cancel template run ${runId}? [y/N] `);
        if (!ok) return printAborted(rt.json);
      }
      const result = await client.appPlatform.templates.cancelRun(space, runId, {
        confirm: true,
        ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
      });
      if (rt.json) return printJSON(result);
      process.stdout.write(`Template run ${result.templateRunId} ${result.state}\n`);
    });

  cmd
    .command("delete")
    .argument("<snapshot-id>", "the legacy snapshot template's ID (see `krova templates list`)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("delete a legacy snapshot template (permanent)")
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
