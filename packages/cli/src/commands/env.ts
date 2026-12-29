import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { Command } from "commander";

import { appRefFrom, optionalProjectFilter, resolveApp } from "../lib/app-platform.js";
import { loadKrovaConfig, readEnvFile } from "../lib/krova-config.js";
import { printJSON, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/;

function checkKey(key: string): string {
  if (!ENV_KEY_RE.test(key)) {
    throw new Error(`"${key}" is not a valid environment variable name (letters, digits and _, not starting with a digit)`);
  }
  if (key.startsWith("KROVA_")) {
    throw new Error("environment variable names starting with KROVA_ are reserved");
  }
  return key;
}

function appOptions(cmd: Command): Command {
  return cmd
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)");
}

async function resolveAppForEnv(
  cmd: Command,
  opts: Record<string, unknown>,
  arg?: string,
) {
  const rt = getRuntime(cmd);
  const client = makeClient(rt.res);
  const space = await resolveSpace(rt);
  const config = loadKrovaConfig()?.config ?? {};
  const projectId = await optionalProjectFilter(client, space, opts.project, config);
  const ref = appRefFrom(arg, opts.app, config);
  const app = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
  return { rt, client, space, app };
}

export function envCommand(): Command {
  const cmd = new Command("env").description("manage an app's environment variables (values are write-only)");

  appOptions(cmd.command("list").aliases(["ls"]).description("list the app's env key names (never values)"))
    .argument("[app]", "app name or ID")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const { rt, client, space, app } = await resolveAppForEnv(c, opts, arg);
      const data = await client.appPlatform.env.list(space, app.id);
      if (rt.json) return printJSON(data);
      if (data.keys.length === 0) {
        process.stdout.write(`No env variables set on ${app.name}.\n`);
        return;
      }
      printTable(
        ["KEY", "SECRET", "UPDATED"],
        data.keys.map((k) => [k.key, k.secret ? "yes" : "no", k.updatedAt]),
      );
    });

  appOptions(
    cmd
      .command("set")
      .argument("<key>", "variable name, or KEY=VALUE in one argument")
      .argument("[value]", "variable value (omit when the first argument is KEY=VALUE)")
      .description("set an env variable (takes effect on the next deployment)"),
  ).action(async (key: string, value: string | undefined, opts, c: Command) => {
    let name = key;
    let val = value;
    if (val === undefined && key.includes("=")) {
      const eq = key.indexOf("=");
      name = key.slice(0, eq);
      val = key.slice(eq + 1);
    }
    if (val === undefined) {
      throw new Error("pass a value: `krova env set KEY VALUE` or `krova env set KEY=VALUE`");
    }
    checkKey(name);
    const { rt, client, space, app } = await resolveAppForEnv(c, opts);
    const result = await client.appPlatform.env.set(space, app.id, name, val, {
      ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
    });
    if (rt.json) return printJSON(result);
    process.stdout.write(`Set ${name} on ${app.name}. It takes effect on the next deployment.\n`);
  });

  appOptions(
    cmd
      .command("unset")
      .aliases(["remove", "rm"])
      .argument("<key>", "variable name to remove")
      .description("remove an env variable (takes effect on the next deployment)"),
  ).action(async (key: string, opts, c: Command) => {
    checkKey(key);
    const { rt, client, space, app } = await resolveAppForEnv(c, opts);
    const result = await client.appPlatform.env.unset(space, app.id, key, {
      ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
    });
    if (rt.json) return printJSON(result);
    process.stdout.write(`Removed ${key} from ${app.name}. It takes effect on the next deployment.\n`);
  });

  appOptions(
    cmd
      .command("import")
      .argument("[file]", "env file to import (default: ./.env)")
      .option("-f, --file <path>", "env file to import")
      .description("import every KEY=VALUE from a .env file (values are sent, never printed)"),
  ).action(async (fileArg: string | undefined, opts, c: Command) => {
    const rawPath =
      (typeof opts.file === "string" && opts.file.trim()) ||
      (fileArg ?? "").trim() ||
      ".env";
    const path = resolve(process.cwd(), rawPath);
    if (!existsSync(path)) throw new Error(`env file not found: ${path}`);
    const vars = readEnvFile(path);
    const keys = Object.keys(vars);
    if (keys.length === 0) throw new Error(`${path} has no KEY=VALUE entries`);
    for (const key of keys) checkKey(key);
    const { rt, client, space, app } = await resolveAppForEnv(c, opts);
    const result = await client.appPlatform.env.write(
      space,
      app.id,
      { set: vars },
      opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
    );
    if (rt.json) return printJSON({ ...result, importedFrom: path });
    process.stdout.write(
      `Imported ${keys.length} variable(s) from ${path} into ${app.name}: ${keys.join(", ")}. They take effect on the next deployment.\n`,
    );
  });

  return cmd;
}
