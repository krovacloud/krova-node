import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative as relativePath, resolve as resolvePath, sep } from "node:path";

import {
  applyDockerfile,
  DEFAULT_MAX_TEMPLATE_AGE_MS,
  durationMs,
  loadSpecFile,
  NAME_PATTERN,
  resolveSecrets,
  SecretsError,
  type SandboxSpec,
  type SandboxSshKey,
  SpecError,
  type SpecIssue,
  sandboxDown,
  sandboxPrune,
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
  let stats;
  try {
    stats = statSync(file);
  } catch {
    throw new Error(`cannot read the SSH private key file ${file}`);
  }
  if (!stats.isFile() || stats.size === 0 || stats.size > MAX_KEY_FILE_BYTES) throw new Error(`cannot read the SSH private key file ${file}`);
  // Other users can read it: refuse, as OpenSSH does, before the key is used anywhere.
  if (process.platform !== "win32" && (stats.mode & 0o077) !== 0) {
    throw new Error(`the SSH private key file ${file} can be read by other users: run chmod 600 on it`);
  }
  let privateKey: Buffer;
  try {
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

const MAX_DOCKERFILE_BYTES = 256 * 1024;

/** The Dockerfile as text. A Dockerfile is a build for a template, so it is read here and applied to the spec before anything else. */
function readDockerfile(file: string): string {
  try {
    if (statSync(file).size > MAX_DOCKERFILE_BYTES) throw new Error("size");
    return readFileSync(file, "utf8");
  } catch {
    throw new Error(`cannot read the Dockerfile ${file} (it must exist and be under ${MAX_DOCKERFILE_BYTES / 1024} KB)`);
  }
}

/** `--max-template-age 7d` as ms, with the units a spec uses (s, m, h, d). */
function parseAge(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const ms = durationMs(text);
  if (ms === undefined || ms < 60_000) {
    throw new Error(`--max-template-age must be a duration of at least 1 minute with a unit, such as 12h or 7d; got "${text}"`);
  }
  return ms;
}

/** The real path of a file when it exists, else the path as written. */
function realOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolvePath(path);
  }
}

function isInsideDir(dir: string, path: string): boolean {
  const rel = relativePath(dir, path);
  // "..data/x" is a name inside, ".." and "../x" are not: compare the first name, not a prefix.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

interface SecretSource {
  name: string;
  kind: "environment variable" | "file";
  /** The variable name, or the path (as the file is really named). */
  source: string;
  allowed: boolean;
  why: string;
}

/**
 * Where each secret of the spec will be read from, and whether this run may read it. A spec can
 * come from a cloned repository, so it must not be able to name any variable or file of yours
 * and have it sent to a Cube without you saying so. A `file:` inside the spec's own folder is
 * allowed; every environment variable, and a file outside the folder (after symbolic links are
 * followed), needs `--allow-secret-env NAME` or `--allow-secret-file PATH`, or a yes at the
 * terminal.
 */
export function reviewSecretSources(
  spec: SandboxSpec,
  specFile: string,
  allow: { env: readonly string[]; files: readonly string[] },
): SecretSource[] {
  const folder = realOrSame(dirname(specFile));
  const allowedFiles = new Set(allow.files.map((f) => realOrSame(f)));
  return spec.secrets.map((s) => {
    if (s.from.startsWith("file:")) {
      const real = realOrSame(s.from.slice(5));
      if (isInsideDir(folder, real)) return { name: s.name, kind: "file", source: real, allowed: true, why: "in the spec's folder" };
      if (allowedFiles.has(real)) return { name: s.name, kind: "file", source: real, allowed: true, why: "--allow-secret-file" };
      return { name: s.name, kind: "file", source: real, allowed: false, why: "outside the spec's folder" };
    }
    if (allow.env.includes(s.from)) return { name: s.name, kind: "environment variable", source: s.from, allowed: true, why: "--allow-secret-env" };
    return { name: s.name, kind: "environment variable", source: s.from, allowed: false, why: "not allowed with --allow-secret-env" };
  });
}

/**
 * Show every secret source (names, never values) and stop unless each is allowed or the person at
 * the terminal says yes. Without a terminal and without the flags it refuses.
 */
async function approveSecretSources(sources: SecretSource[]): Promise<void> {
  if (sources.length === 0) return;
  // A path can hold escape sequences or line breaks that would rewrite what the person is asked to approve.
  const lines = sources.map((s) => `  ${plain(s.name)}  <-  ${s.kind} ${plain(s.source)}  (${s.allowed ? "allowed" : "needs your approval"}: ${s.why})`);
  process.stderr.write(`These secrets will be read on this machine and sent over SSH to the Cube (names only, never values):\n${lines.join("\n")}\n`);
  const pending = sources.filter((s) => !s.allowed);
  if (pending.length === 0) return;
  if (process.stdin.isTTY && process.stderr.isTTY) {
    const ok = await confirm(`Send ${pending.length === 1 ? "this secret" : `these ${pending.length} secrets`} to the Cube? [y/N] `);
    if (!ok) throw new Error("not approved; nothing was created");
    return;
  }
  const flags = pending.map((s) => (s.kind === "file" ? `--allow-secret-file ${JSON.stringify(plain(s.source))}` : `--allow-secret-env ${plain(s.source)}`));
  throw new Error(
    `the spec reads secrets that you have not approved, and there is no terminal to ask on. Nothing was created. If you trust this spec, add: ${flags.join(" ")}`,
  );
}

const collect = (value: string, previous: string[]): string[] => [...previous, value];

/** Text for a terminal: every control character (including ESC and line breaks) becomes `?`. */
export function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?");
  // Cc is the control characters (ESC, line breaks, C1), Cf the format characters (bidi marks, zero-width), Zl and Zp the line and paragraph separators.
}

/** The sandbox name and, when there is one, its spec: from `--name`, or from the spec file. */
function nameAndSpec(file: string | undefined, name: string | undefined, lenient: boolean): { name: string; spec?: SandboxSpec } {
  if (name !== undefined && !NAME_PATTERN.test(name)) {
    throw new Error(`--name must be 1 to 63 letters, digits, dots, underscores or hyphens, starting and ending with a letter or digit (got ${JSON.stringify(plain(name))}).`);
  }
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
    .option("--allow-secret-env <name>", "allow the spec to read this environment variable as a secret (repeat for more)", collect, [] as string[])
    .option("--allow-secret-file <path>", "allow the spec to read this file, outside the spec's folder, as a secret (repeat for more)", collect, [] as string[])
    .option("--fresh", "build a new setup template even if a good one exists, then delete the older builders of this setup")
    .option("--max-template-age <duration>", `do not use a setup template older than this, such as 12h or 7d (default ${DEFAULT_MAX_TEMPLATE_AGE_MS / 86_400_000}d)`)
    .option("--dockerfile <file>", "take the image, baked files and setup from a Dockerfile of the supported subset (FROM, ARG, ENV, WORKDIR, RUN, COPY) instead of the spec's setup")
    .description(
      "create the sandbox (or find it by its label) and run its setup, create, start and ready steps. A spec with a setup is built once on a builder Cube whose disk is kept as a template, and the next run forks it (the builder rents its disk until sandbox prune deletes it). Secrets are read from this machine by name, after you approve where they come from; running it again is safe. Ctrl-C deletes a Cube this run made (or keeps it with --keep-on-failure).",
    )
    .action(
      async (
        file: string | undefined,
        opts: {
          identity?: string;
          keepOnFailure?: boolean;
          lenient?: boolean;
          allowSecretEnv: string[];
          allowSecretFile: string[];
          fresh?: boolean;
          maxTemplateAge?: string;
          dockerfile?: string;
        },
        c: Command,
      ) => {
      // Everything that can fail on this machine fails before the API is called.
      const loaded = await explain(() => load(file, Boolean(opts.lenient)));
      const { warnings, file: specFile } = loaded;
      const maxAgeMs = parseAge(opts.maxTemplateAge);
      const spec = opts.dockerfile === undefined ? loaded.spec : await explain(() => applyDockerfile(loaded.spec, readDockerfile(opts.dockerfile as string), { contextDir: dirname(resolvePath(opts.dockerfile as string)) }));
      const ssh = requireSshKey(opts.identity);
      await approveSecretSources(reviewSecretSources(spec, specFile, { env: opts.allowSecretEnv, files: opts.allowSecretFile }));
      const secrets = await explain(() => resolveSecrets(spec.secrets));
      const rt = getRuntime(c);
      const json = rt.json;
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (!json) for (const w of warnings) process.stderr.write(`warning ${w.path}: ${w.message}\n`);

      // Ctrl-C, SIGTERM or SIGHUP (a closed terminal): stop, and delete the Cube this run made (unless --keep-on-failure). A second one ends the process.
      const abort = new AbortController();
      const onSignal = (name: string) => {
        if (abort.signal.aborted) {
          process.stderr.write(`\n${name} again: stopping now. A Cube made by this run may still exist; run krova sandbox down.\n`);
          process.exit(130);
        }
        process.stderr.write(`\n${name}: stopping and cleaning up (a second one stops at once)...\n`);
        abort.abort();
      };
      const onInt = () => onSignal("SIGINT");
      const onTerm = () => onSignal("SIGTERM");
      const onHup = () => onSignal("SIGHUP");
      process.on("SIGINT", onInt);
      process.on("SIGTERM", onTerm);
      process.on("SIGHUP", onHup);

      let result: Awaited<ReturnType<typeof sandboxUp>>;
      try {
        result = await explain(() =>
          sandboxUp(client, {
            spaceId: space,
            spec,
            secretValues: secrets.values,
            ssh,
            signal: abort.signal,
            ...(opts.keepOnFailure ? { keepOnFailure: true } : {}),
            ...(opts.fresh || maxAgeMs !== undefined ? { templateCache: { ...(opts.fresh ? { fresh: true } : {}), ...(maxAgeMs !== undefined ? { maxAgeMs } : {}) } } : {}),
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
      } finally {
        process.off("SIGINT", onInt);
        process.off("SIGTERM", onTerm);
        process.off("SIGHUP", onHup);
      }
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
      if (result.template) {
        const t = result.template;
        pairs.push(["Template", t.outcome === "uncached" ? "not used (see the warning)" : `${t.outcome === "hit" ? "forked" : "built, then forked"} ${t.snapshotId} (builder ${t.builderCubeId})`]);
      }
      printKeyValue(pairs);
      for (const w of result.warnings) process.stderr.write(`warning: ${w}\n`);
      },
    );

  cmd
    .command("down")
    .argument("[file]", `the spec file (default: none when --name is given, else ${DEFAULT_SPEC_FILE})`)
    .option("--name <name>", "the sandbox name, instead of reading it from a spec file")
    .option("--stop", "power the Cube off and keep it, instead of deleting it")
    .option("-y, --yes", "skip the confirmation prompt")
    .option("-i, --identity <file>", "the SSH private key `up` used (or set KROVA_SSH_KEY_FILE). Required: only a Cube that this key made is acted on")
    .option("--label-only", "with no key, act on the label sandbox=<name> alone. The label can be set by hand on any Cube, so check the Cube shown first")
    .option("--all-matching", "when more than one Cube carries the label, act on every one that is not protected (default: refuse)")
    .option("--lenient", "warn about unknown keys instead of refusing them")
    .description(
      "delete the sandbox found by its label (nothing found is not an error). It needs the SSH key `up` used, to prove the Cube is the one up made. A Cube with termination protection is never touched, and more than one match is refused.",
    )
    .action(
      async (
        file: string | undefined,
        opts: { name?: string; stop?: boolean; yes?: boolean; identity?: string; labelOnly?: boolean; allMatching?: boolean; lenient?: boolean },
        c: Command,
      ) => {
      const target = await explain(() => nameAndSpec(file ?? (opts.name === undefined ? DEFAULT_SPEC_FILE : undefined), opts.name, Boolean(opts.lenient)));
      const ssh = readSshKey(opts.identity);
      if (!ssh && !opts.labelOnly) {
        throw new Error(
          `sandbox down needs the SSH key that sandbox up used, to prove that a Cube labeled sandbox=${target.name} is the one up made (the label can be set by hand on any Cube): pass --identity <file>, or set KROVA_SSH_KEY_FILE. If you have checked which Cube it is, pass --label-only. Nothing was changed.`,
        );
      }
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (shouldConfirm(opts)) {
        // Show which Cubes the label points at before asking, so a wrong one is seen.
        const seen = await sandboxStatus(client, { spaceId: space, name: target.name });
        const which = seen.cubes.map((cube) => `${cube.id} (${cube.state}, made ${cube.createdAt})`).join(", ");
        const verb = opts.stop ? "Power off" : "Delete";
        const ok = await confirm(`${verb} the sandbox "${target.name}"${which ? ` — Cube ${which}` : ""}? ${opts.stop ? "" : "This is permanent. "}[y/N] `);
        if (!ok) return printAborted(rt.json);
      }
      const result = await sandboxDown(client, {
        spaceId: space,
        name: target.name,
        ...(opts.stop ? { stop: true } : {}),
        ...(opts.allMatching ? { allMatching: true } : {}),
        ...(ssh ? { ssh } : { labelOnly: true }),
      });
      if (rt.json) return printJSON(result);
      if (result.found === 0) {
        process.stdout.write(`No sandbox named "${target.name}" was found; nothing to do.\n`);
        return;
      }
      for (const cube of result.cubes) {
        process.stdout.write(cube.action === "delete" ? `Deleting ${cube.id}\n` : cube.action === "stop" ? `Powering off ${cube.id}\n` : `${cube.id} is already stopped; nothing was done\n`);
      }
      for (const cube of result.skipped) {
        process.stderr.write(`left alone: ${cube.id} (${cube.reason === "protected" ? "it has termination protection" : "this SSH key did not make it"})\n`);
      }
      },
    );

  cmd
    .command("status")
    .argument("[file]", `the spec file (default: none when --name is given, else ${DEFAULT_SPEC_FILE})`)
    .option("--name <name>", "the sandbox name, instead of reading it from a spec file")
    .option("-i, --identity <file>", "SSH private key file; with it and a spec, status also checks the ports (or set KROVA_SSH_KEY_FILE)")
    .option("--run-ready", "also run the spec's ready command or URL on the Cube. A command's pass or fail is shown, never its output: status does not read the secrets, so it cannot mask them")
    .option("--lenient", "warn about unknown keys instead of refusing them")
    .description(
      "show the sandbox's Cube and, with an SSH key and a spec, whether its ports are listening. It does not run the spec's ready command unless you pass --run-ready. Exits 1 when there is no such sandbox.",
    )
    .action(async (file: string | undefined, opts: { name?: string; identity?: string; runReady?: boolean; lenient?: boolean }, c: Command) => {
      const target = await explain(() => nameAndSpec(file ?? (opts.name === undefined ? DEFAULT_SPEC_FILE : undefined), opts.name, Boolean(opts.lenient)));
      const ssh = readSshKey(opts.identity);
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const result = await sandboxStatus(client, {
        spaceId: space,
        name: target.name,
        ...(ssh && target.spec ? { ssh, spec: target.spec, runReadyCommands: Boolean(opts.runReady) } : {}),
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

  cmd
    .command("prune")
    .option("--keep <n>", "keep the newest n finished template builders for each setup (default 1)", "1")
    .option("--max-template-age <duration>", "also delete finished builders older than this, such as 14d, whatever --keep says")
    .option("--dry-run", "show what would be deleted and delete nothing")
    .option("-y, --yes", "skip the confirmation prompt")
    .option("-i, --identity <file>", "the SSH private key `up` used (or set KROVA_SSH_KEY_FILE). Required: only builders that this key made are touched")
    .description(
      "delete template builders you no longer need. A setup template lives in the disk of its builder Cube, which rents its disk until it is deleted, so pruning a template deletes its builder (and the template with it). A builder with no template goes too. Only builders that the SSH key made are touched, and one still being built is left alone.",
    )
    .action(async (opts: { keep: string; maxTemplateAge?: string; dryRun?: boolean; yes?: boolean; identity?: string }, c: Command) => {
      const keep = Number(opts.keep);
      if (!Number.isInteger(keep) || keep < 0) throw new Error(`--keep must be a whole number, 0 or more; got "${opts.keep}"`);
      const maxAgeMs = parseAge(opts.maxTemplateAge);
      const ssh = requireSshKey(opts.identity);
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const base = { spaceId: space, ssh, keep, ...(maxAgeMs !== undefined ? { maxAgeMs } : {}) };
      if (!opts.dryRun && shouldConfirm(opts)) {
        const plan = await sandboxPrune(client, { ...base, dryRun: true });
        if (plan.deleted.length === 0) {
          if (rt.json) return printJSON(plan);
          process.stdout.write("Nothing to prune.\n");
          return;
        }
        const list = plan.deleted.map((d) => `${d.id} (${d.reason})`).join(", ");
        const ok = await confirm(`Delete ${plan.deleted.length} template builder${plan.deleted.length === 1 ? "" : "s"} and their templates: ${list}? This is permanent. [y/N] `);
        if (!ok) return printAborted(rt.json);
      }
      const result = await sandboxPrune(client, { ...base, ...(opts.dryRun ? { dryRun: true } : {}) });
      if (rt.json) return printJSON(result);
      for (const d of result.deleted) process.stdout.write(`${result.dryRun ? "Would delete" : "Deleted"} builder ${d.id} for ${d.hash} (${d.reason})\n`);
      for (const k of result.kept) process.stdout.write(`Kept builder ${k.id} for ${k.hash}\n`);
      for (const s of result.skipped) process.stderr.write(`left alone: ${s.id} (${s.reason}${s.detail ? `: ${s.detail}` : ""})\n`);
      if (result.deleted.length === 0) process.stdout.write("Nothing to prune.\n");
      if (result.skipped.some((s) => s.reason === "delete-failed")) process.exitCode = 1;
    });

  return cmd;
}
