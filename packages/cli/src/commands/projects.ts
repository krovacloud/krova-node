import { Command } from "commander";

import { appUrl, resolveProject } from "../lib/app-platform.js";
import { printJSON, printKeyValue, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

function projectCounts(p: { counts?: { apps?: number; databases?: number; compose?: number; services?: number } }): string {
  const c = p.counts ?? {};
  return `${c.apps ?? 0} apps, ${c.databases ?? 0} databases${c.compose ? `, ${c.compose} compose` : ""}`;
}

export function projectsCommand(): Command {
  const cmd = new Command("projects").description("manage projects (groups of apps, databases and domains)");

  cmd
    .command("list")
    .aliases(["ls"])
    .description("list projects in the space")
    .option("--q <text>", "only projects whose name contains this text")
    .action(async (opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const projects = await client.projects.list(space, {
        ...(typeof opts.q === "string" && opts.q ? { q: opts.q } : {}),
      });
      if (rt.json) return printJSON(projects);
      if (projects.length === 0) {
        process.stdout.write("No projects found.\n");
        return;
      }
      printTable(
        ["ID", "NAME", "SLUG", "DEFAULT", "SERVICES", "UPDATED"],
        projects.map((p) => [
          p.id,
          p.name,
          p.slug,
          p.isDefault ? "yes" : "",
          projectCounts(p),
          p.updatedAt,
        ]),
      );
    });

  cmd
    .command("create")
    .argument("<name>", "project name")
    .option("--slug <slug>", "URL-safe slug (default: derived from the name)")
    .option("--description <text>", "project description")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("create a project")
    .action(async (name: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const project = await client.projects.create(
        space,
        {
          name,
          ...(typeof opts.slug === "string" ? { slug: opts.slug } : {}),
          ...(typeof opts.description === "string" ? { description: opts.description } : {}),
        },
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(project);
      process.stdout.write(`Created project ${project.name} (${project.id}, slug ${project.slug})\n`);
    });

  cmd
    .command("get")
    .argument("<project>", "project name, slug or ID")
    .description("show one project")
    .action(async (ref: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const project = await resolveProject(client, space, ref);
      if (rt.json) return printJSON(project);
      printKeyValue([
        ["ID", project.id],
        ["Name", project.name],
        ["Slug", project.slug],
        ["Description", project.description ?? "—"],
        ["Default", project.isDefault ? "yes" : "no"],
        ["Apps", String(project.counts.apps)],
        ["Databases", String(project.counts.databases)],
        ["Compose stacks", String(project.counts.compose)],
        ["Created", project.createdAt],
        ["Updated", project.updatedAt],
      ]);
    });

  cmd
    .command("update")
    .aliases(["rename"])
    .argument("<project>", "project name, slug or ID")
    .option("--name <name>", "new name")
    .option("--description <text>", "new description (empty string clears it)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("rename or describe a project")
    .action(async (ref: string, opts, c: Command) => {
      if (opts.name === undefined && opts.description === undefined) {
        throw new Error("nothing to update: pass --name and/or --description");
      }
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const project = await resolveProject(client, space, ref);
      const updated = await client.projects.update(
        space,
        project.id,
        {
          ...(typeof opts.name === "string" ? { name: opts.name } : {}),
          ...(typeof opts.description === "string"
            ? { description: opts.description === "" ? null : opts.description }
            : {}),
        },
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(updated);
      process.stdout.write(`Updated project ${updated.name} (${updated.id})\n`);
    });

  cmd
    .command("delete")
    .aliases(["destroy", "rm"])
    .argument("<project>", "project name, slug or ID")
    .requiredOption("--confirm <name>", "the project's exact name (typed confirmation)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("delete a project and its apps and databases (backups are kept); the last project cannot be deleted")
    .action(async (ref: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const project = await resolveProject(client, space, ref);
      if (opts.confirm !== project.name) {
        throw new Error(`--confirm must be the project's exact name ("${project.name}")`);
      }
      const result = await client.projects.delete(
        space,
        project.id,
        project.name,
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(result);
      process.stdout.write(`Deleted project ${project.name} (${project.id})\n`);
    });

  cmd
    .command("apps")
    .argument("<project>", "project name, slug or ID")
    .option("--kind <kind>", "filter by kind: app, compose, database")
    .description("list the apps in a project")
    .action(async (ref: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const project = await resolveProject(client, space, ref);
      const apps = await client.projects.apps(space, project.id, {
        ...(typeof opts.kind === "string" ? { kind: opts.kind } : {}),
      });
      if (rt.json) return printJSON(apps);
      printTable(
        ["ID", "NAME", "KIND", "STATUS", "URL"],
        apps.map((a) => [a.id, a.name, a.kind, a.status, appUrl(a) ?? ""]),
      );
    });

  cmd
    .command("databases")
    .argument("<project>", "project name, slug or ID")
    .description("list the databases in a project")
    .action(async (ref: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const project = await resolveProject(client, space, ref);
      const dbs = await client.projects.databases(space, project.id);
      if (rt.json) return printJSON(dbs);
      printTable(
        ["ID", "NAME", "ENGINE", "VERSION", "STATUS", "HOST", "PORT"],
        dbs.map((d) => [
          d.id,
          d.name,
          d.database.engine,
          d.database.engineVersion,
          d.status,
          d.database.internalHost,
          String(d.database.port),
        ]),
      );
    });

  return cmd;
}
