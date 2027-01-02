import { existsSync } from "node:fs";
import { resolve } from "node:path";

import type { AppEnvScope, WriteEnvInput, WriteSpaceEnvInput } from "@krovacloud/sdk";
import { Command } from "commander";

import { appRefFrom, optionalProjectFilter, resolveApp } from "../lib/app-platform.js";
import { loadKrovaConfig, readEnvFile } from "../lib/krova-config.js";
import { printJSON, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/;
const ENV_SCOPES = ["runtime", "build", "both"] as const;

function checkKey(key: string): string {
  if (!ENV_KEY_RE.test(key)) {
    throw new Error(`"${key}" is not a valid environment variable name (letters, digits and _, not starting with a digit)`);
  }
  if (key.startsWith("KROVA_")) {
    throw new Error("environment variable names starting with KROVA_ are reserved");
  }
  return key;
}

function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function parseScope(raw: unknown, flag: string): AppEnvScope {
  const value = String(raw ?? "").trim();
  if (!ENV_SCOPES.includes(value as AppEnvScope)) {
    throw new Error(`${flag} must be runtime, build or both (got "${String(raw)}")`);
  }
  return value as AppEnvScope;
}

function parseBooleanText(raw: unknown, flag: string): boolean {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${flag} must be true or false (got "${String(raw)}")`);
}

function parseFlagMap<T>(
  values: string[] | undefined,
  flag: string,
  parse: (raw: unknown, flag: string) => T,
): Record<string, T> | undefined {
  if (!values || values.length === 0) return undefined;
  const out: Record<string, T> = {};
  for (const raw of values) {
    const eq = raw.indexOf("=");
    if (eq <= 0) throw new Error(`${flag} must look like KEY=VALUE (got "${raw}")`);
    const key = checkKey(raw.slice(0, eq));
    out[key] = parse(raw.slice(eq + 1), flag);
  }
  return out;
}

function splitKeyValue(key: string, value: string | undefined): { name: string; val: string } {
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
  return { name: checkKey(name), val };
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
        ["KEY", "SCOPE", "SECRET", "UPDATED"],
        data.keys.map((k) => [k.key, k.scope, k.secret ? "yes" : "no", k.updatedAt]),
      );
    });

  appOptions(
    cmd
      .command("set")
      .argument("<key>", "variable name, or KEY=VALUE in one argument")
      .argument("[value]", "variable value (omit when the first argument is KEY=VALUE)")
      .option("--secret", "mark the variable as secret")
      .option("--scope <scope>", "runtime, build or both (default: runtime)")
      .option("--secret-flag <key=true|false>", "set a key's secret flag without a value; repeatable", collect)
      .option("--scope-flag <key=runtime|build|both>", "set a key's scope without a value; repeatable", collect)
      .description("set an env variable (takes effect on the next deployment)"),
  ).action(async (key: string, value: string | undefined, opts, c: Command) => {
    const { name, val } = splitKeyValue(key, value);
    const body: WriteEnvInput = { set: { [name]: val } };
    if (opts.secret) body.secret = true;
    if (opts.scope !== undefined) body.scope = parseScope(opts.scope, "--scope");
    const secretFlags = parseFlagMap(opts.secretFlag, "--secret-flag", parseBooleanText);
    if (secretFlags) body.secretFlags = secretFlags;
    const scopeFlags = parseFlagMap(opts.scopeFlag, "--scope-flag", parseScope);
    if (scopeFlags) body.scopeFlags = scopeFlags;
    const { rt, client, space, app } = await resolveAppForEnv(c, opts);
    const result = await client.appPlatform.env.write(space, app.id, body, {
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

  cmd
    .command("export")
    .argument("[app]", "app name or ID")
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--format <format>", "dotenv (default, .env.example) or json")
    .description("export variable names and flags as an empty-value template (values are never read)")
    .action(async (arg: string | undefined, opts, c: Command) => {
      const format = String(opts.format ?? "dotenv").trim();
      if (format !== "dotenv" && format !== "json") {
        throw new Error("--format must be dotenv or json");
      }
      const { rt, client, space, app } = await resolveAppForEnv(c, opts, arg);
      const data = await client.appPlatform.env.export(space, app.id, format);
      if (rt.json) return printJSON(data);
      process.stdout.write(data.content.endsWith("\n") ? data.content : `${data.content}\n`);
    });

  const shared = cmd
    .command("shared")
    .description("manage workspace-shared env variables (merged under every app's own values)");

  shared
    .command("list")
    .aliases(["ls"])
    .description("list the workspace's shared env key names, flags and scopes (never values)")
    .action(async (_opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const data = await client.appPlatform.spaceEnv.list(space);
      if (rt.json) return printJSON(data);
      if (data.keys.length === 0) {
        process.stdout.write("No shared env variables set in this workspace.\n");
        return;
      }
      printTable(
        ["KEY", "SCOPE", "SECRET", "DESCRIPTION", "UPDATED"],
        data.keys.map((k) => [
          k.key,
          k.scope,
          k.secret ? "yes" : "no",
          k.description ?? "",
          k.updatedAt,
        ]),
      );
    });

  shared
    .command("set")
    .argument("<key>", "variable name, or KEY=VALUE in one argument")
    .argument("[value]", "variable value (omit when the first argument is KEY=VALUE)")
    .option("--secret", "mark the variable as secret")
    .option("--scope <scope>", "runtime, build or both (default: runtime)")
    .option("--secret-flag <key=true|false>", "set a key's secret flag without a value; repeatable", collect)
    .option("--scope-flag <key=runtime|build|both>", "set a key's scope without a value; repeatable", collect)
    .option("--description <text>", "description for the variable")
    .option("--clear-description", "remove the variable's description")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("set a workspace-shared env variable (merged under every app; app values win)")
    .action(async (key: string, value: string | undefined, opts, c: Command) => {
      if (opts.description !== undefined && opts.clearDescription) {
        throw new Error("pass --description or --clear-description, not both");
      }
      const { name, val } = splitKeyValue(key, value);
      const body: WriteSpaceEnvInput = { set: { [name]: val } };
      if (opts.secret) body.secret = true;
      if (opts.scope !== undefined) body.scope = parseScope(opts.scope, "--scope");
      const secretFlags = parseFlagMap(opts.secretFlag, "--secret-flag", parseBooleanText);
      if (secretFlags) body.secretFlags = secretFlags;
      const scopeFlags = parseFlagMap(opts.scopeFlag, "--scope-flag", parseScope);
      if (scopeFlags) body.scopeFlags = scopeFlags;
      if (opts.description !== undefined) body.descriptions = { [name]: String(opts.description) };
      if (opts.clearDescription) body.descriptions = { [name]: null };
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const result = await client.appPlatform.spaceEnv.write(space, body, {
        ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
      });
      if (rt.json) return printJSON(result);
      process.stdout.write(`Set shared variable ${name}. Apps pick it up on their next deployment.\n`);
    });

  shared
    .command("unset")
    .aliases(["remove", "rm"])
    .argument("<key>", "shared variable name to remove")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("remove a workspace-shared env variable")
    .action(async (key: string, opts, c: Command) => {
      checkKey(key);
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const result = await client.appPlatform.spaceEnv.write(
        space,
        { unset: [key] },
        { ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}) },
      );
      if (rt.json) return printJSON(result);
      process.stdout.write(`Removed shared variable ${key}. Apps pick it up on their next deployment.\n`);
    });

  return cmd;
}
