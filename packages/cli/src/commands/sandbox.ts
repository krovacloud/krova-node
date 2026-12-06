import { readFileSync, statSync } from "node:fs";

import {
  loadSpecFile,
  resolveSecrets,
  SecretsError,
  type SandboxSpec,
  type SandboxSshKey,
  SpecError,
  type SpecIssue,
  sandboxDown,
  sandboxStatus,
  sandboxUp,
} from "@krovacloud/sdk/sandbox";
import { Command } from "commander";

import { printJSON, printKeyValue } from "../lib/output.js";
import { parseOutputFormat } from "../lib/output-format.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

const DEFAULT_SPEC_FILE = "krova.yaml";
const MAX_KEY_FILE_BYTES = 64 * 1024;

/** One line per problem, so a user sees every one of them. */
function formatIssues(issues: SpecIssue[]): string {
  return issues.map((i) => `  ${i.path === "" ? "(whole file)" : i.path}: ${i.message}`).join("\n");
}

/** Run `fn`; a spec or secrets error becomes an Error that lists every problem. */
async function explain<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SpecError) {
      throw new Error(`the spec is not valid:\n${formatIssues(err.issues)}`);
    }
    if (err instanceof SecretsError) throw new Error(err.message);
    throw err;
  }
}

function isJson(cmd: Command): boolean {
  const opts = cmd.optsWithGlobals() as { json?: unknown; output?: unknown };
  return Boolean(opts.json) || parseOutputFormat(opts.output) === "json";
}

/**
 * The private key to log in to the Cube: `--identity`, else KROVA_SSH_KEY_FILE. The passphrase
 * comes only from KROVA_SSH_KEY_PASSPHRASE, so it is never in a process list. Errors name the file
 * and never its content.
 */
function readSshKey(identity: string | undefined): SandboxSshKey | undefined {
  const file = identity ?? (process.env.KROVA_SSH_KEY_FILE?.trim() || undefined);
  if (!file) return undefined;
  let privateKey: Buffer;
  try {
    const size = statSync(file).size;
    if (size === 0 || size > MAX_KEY_FILE_BYTES) throw new Error("size");
    privateKey = readFileSync(file);
  } catch {
    throw new Error(`cannot read the SSH private key file ${file}`);
  }
  const passphrase = process.env.KROVA_SSH_KEY_PASSPHRASE;
  return passphrase === undefined || passphrase === "" ? { privateKey } : { privateKey, passphrase };
}

function requireSshKey(identity: string | undefined): SandboxSshKey {
  const key = readSshKey(identity);
  if (!key) {
    throw new Error(
      "an SSH private key is needed to log in to the Cube: pass --identity <file>, or set KROVA_SSH_KEY_FILE. Its public key goes into the new Cube. If the key has a passphrase, set KROVA_SSH_KEY_PASSPHRASE.",
    );
  }
  return key;
}

/** Load the spec file, and say which one when it is missing. */
function load(file: string | undefined, lenient: boolean) {
  const path = file ?? DEFAULT_SPEC_FILE;
  return loadSpecFile(path, { lenient });
}

/** The sandbox name and, when there is one, its spec: from `--name`, or from the spec file. */
function nameAndSpec(file: string | undefined, name: string | undefined, lenient: boolean): { name: string; spec?: SandboxSpec } {
  if (name !== undefined && file === undefined) return { name };
  const { spec } = load(file, lenient);
  return { name: name ?? spec.name, spec };
}

/** `krova sandbox` — a Cube that comes up ready from a krova.yaml spec. */
export function sandboxCommand(): Command {
  const cmd = new Command("sandbox").description(
    "bring up, check and delete a sandbox Cube described by a krova.yaml spec (env vars and secrets are written over SSH, never to the API)",
  );

  cmd
    .command("validate")
    .argument("[file]", `the spec file (default ${DEFAULT_SPEC_FILE})`)
    .option("--lenient", "warn about unknown keys instead of refusing them")
    .description("check a spec on this machine, without calling the API")
    .action(async (file: string | undefined, opts: { lenient?: boolean }, c: Command) => {
      const json = isJson(c);
      try {
        const { spec, warnings, file: path } = load(file, Boolean(opts.lenient));
        if (json) {
          printJSON({
            valid: true,
            file: path,
            name: spec.name,
            warnings,
            secrets: spec.secrets.map((s) => ({ name: s.name, required: s.required })),
          });
          return;
        }
        for (const w of warnings) process.stderr.write(`warning ${w.path}: ${w.message}\n`);
        process.stdout.write(`${path} is a valid spec (sandbox "${spec.name}").\n`);
      } catch (err) {
        if (!(err instanceof SpecError)) throw err;
        if (json) printJSON({ valid: false, issues: err.issues });
        else process.stderr.write(`the spec is not valid:\n${formatIssues(err.issues)}\n`);
        process.exitCode = 1;
      }
    });

  cmd
    .command("up")
    .argument("[file]", `the spec file (default ${DEFAULT_SPEC_FILE})`)
    .option("-i, --identity <file>", "SSH private key file to log in to the Cube (or set KROVA_SSH_KEY_FILE); its public key goes into a new Cube")
    .option("--keep-on-failure", "keep a Cube that this run created when a step fails, instead of deleting it")
    .option("--lenient", "warn about unknown keys instead of refusing them")
    .description(
      "create the sandbox (or find it by its label) and run its setup, create, start and ready steps. Secrets are read from this machine by name; running it again is safe.",
    )
    .action(async (file: string | undefined, opts: { identity?: string; keepOnFailure?: boolean; lenient?: boolean }, c: Command) => {
      // Everything that can fail on this machine fails before the API is called.
      const { spec, warnings } = await explain(() => load(file, Boolean(opts.lenient)));
      const ssh = requireSshKey(opts.identity);
      const secrets = await explain(() => resolveSecrets(spec.secrets));
      const rt = getRuntime(c);
      const json = rt.json;
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (!json) for (const w of warnings) process.stderr.write(`warning ${w.path}: ${w.message}\n`);

      const result = await explain(() =>
        sandboxUp(client, {
          spaceId: space,
          spec,
          secretValues: secrets.values,
          ssh,
          ...(opts.keepOnFailure ? { keepOnFailure: true } : {}),
          ...(json
            ? {}
            : {
                onEvent: (e) => {
                  if (e.status === "start") process.stderr.write(`${e.phase}...${e.detail ? ` ${e.detail}` : ""}\n`);
                  else if (e.status === "skipped") process.stderr.write(`${e.phase}: skipped${e.detail ? ` (${e.detail})` : ""}\n`);
                },
                onOutput: (o) => process.stderr.write(o.text),
              }),
        }),
      );
      if (json) return printJSON(result);
      const pairs: Array<[string, string]> = [
        ["Sandbox", result.name],
        ["Cube", `${result.cubeId} (${result.created ? "created" : "found"})`],
        ["State", result.state],
        ["SSH", `${result.user}@${result.host} -p ${result.port}`],
        ["Secrets", result.secrets.length > 0 ? `${result.secrets.join(", ")} (names only)` : "none"],
      ];
      if (result.skippedSecrets.length > 0) pairs.push(["Not set", `${result.skippedSecrets.join(", ")} (optional)`]);
      if (result.specHash) pairs.push(["Setup hash", result.specHash]);
      printKeyValue(pairs);
      for (const w of result.warnings) process.stderr.write(`warning: ${w}\n`);
    });

  cmd
    .command("down")
    .argument("[file]", `the spec file (default: none when --name is given, else ${DEFAULT_SPEC_FILE})`)
    .option("--name <name>", "the sandbox name, instead of reading it from a spec file")
    .option("--stop", "power the Cube off and keep it, instead of deleting it")
    .option("-y, --yes", "skip the confirmation prompt")
    .option("--lenient", "warn about unknown keys instead of refusing them")
    .description("delete the sandbox found by its label (nothing found is not an error)")
    .action(async (file: string | undefined, opts: { name?: string; stop?: boolean; yes?: boolean; lenient?: boolean }, c: Command) => {
      const target = await explain(() => nameAndSpec(file ?? (opts.name === undefined ? DEFAULT_SPEC_FILE : undefined), opts.name, Boolean(opts.lenient)));
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (shouldConfirm(opts)) {
        const verb = opts.stop ? "Power off" : "Delete";
        const ok = await confirm(`${verb} the sandbox "${target.name}"? ${opts.stop ? "" : "This is permanent. "}[y/N] `);
        if (!ok) return printAborted(rt.json);
      }
      const result = await sandboxDown(client, { spaceId: space, name: target.name, ...(opts.stop ? { stop: true } : {}) });
      if (rt.json) return printJSON(result);
      if (result.found === 0) {
        process.stdout.write(`No sandbox named "${target.name}" was found; nothing to do.\n`);
        return;
      }
      for (const cube of result.cubes) {
        process.stdout.write(`${cube.action === "delete" ? "Deleting" : "Powering off"} ${cube.id}\n`);
      }
    });

  cmd
    .command("status")
    .argument("[file]", `the spec file (default: none when --name is given, else ${DEFAULT_SPEC_FILE})`)
    .option("--name <name>", "the sandbox name, instead of reading it from a spec file")
    .option("-i, --identity <file>", "SSH private key file; with it and a spec, status also checks ready and ports (or set KROVA_SSH_KEY_FILE)")
    .option("--lenient", "warn about unknown keys instead of refusing them")
    .description("show the sandbox's Cube and, with an SSH key and a spec, whether it is ready and its ports are listening. Exits 1 when there is no such sandbox.")
    .action(async (file: string | undefined, opts: { name?: string; identity?: string; lenient?: boolean }, c: Command) => {
      const target = await explain(() => nameAndSpec(file ?? (opts.name === undefined ? DEFAULT_SPEC_FILE : undefined), opts.name, Boolean(opts.lenient)));
      const ssh = readSshKey(opts.identity);
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const result = await sandboxStatus(client, {
        spaceId: space,
        name: target.name,
        ...(ssh && target.spec ? { ssh, spec: target.spec } : {}),
      });
      if (!result.found) process.exitCode = 1;
      if (rt.json) return printJSON(result);
      if (!result.found) {
        process.stdout.write(`No sandbox named "${target.name}" was found.\n`);
        return;
      }
      for (const cube of result.cubes) {
        const pairs: Array<[string, string]> = [
          ["Sandbox", result.name],
          ["Cube", cube.id],
          ["State", cube.operation ? `${cube.state} (${cube.operation})` : cube.state],
          ["Image", cube.image],
          ["Size", `${cube.resources.vcpu} vCPU, ${cube.resources.ramGb} GB RAM, ${cube.resources.diskGb} GB disk`],
          ["Deleted at", cube.deleteAt ?? "-"],
        ];
        if (cube.lastError) pairs.push(["Error", `${cube.lastError.code}: ${cube.lastError.message}`]);
        printKeyValue(pairs);
      }
      if (result.checks === "done") {
        if (result.ready !== null) process.stdout.write(`Ready  ${result.ready ? "yes" : "no"}\n`);
        for (const p of result.ports ?? []) process.stdout.write(`Port ${p.port}  ${p.listening ? "listening" : "not listening"}\n`);
      }
      for (const n of result.notes) process.stderr.write(`note: ${n}\n`);
    });

  return cmd;
}
