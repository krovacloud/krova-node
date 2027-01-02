import { resolve } from "node:path";

import { Command } from "commander";

import {
  type KrovaFileConfig,
  deriveAppName,
  detectGitSource,
  gitRemoteFromUrl,
  loadKrovaConfig,
  writeKrovaToml,
} from "../lib/krova-config.js";
import { collectOption, parseEnvFlags } from "../lib/app-platform.js";
import { printJSON, printKeyValue } from "../lib/output.js";
import { getRuntime } from "../lib/runtime.js";

const APP_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

function validateAppName(name: string): string {
  if (name.length < 2 || name.length > 40 || !APP_NAME_RE.test(name) || name.startsWith("krova-")) {
    throw new Error(
      `"${name}" is not a valid app name: 2-40 lowercase letters, digits and hyphens, starting and ending with a letter or digit, and not starting with "krova-"`,
    );
  }
  return name;
}

/** `krova init` — write `krova.toml` for this directory. */
export function initCommand(): Command {
  return new Command("init")
    .description("write krova.toml for this project (app, project, source, build, env defaults)")
    .option("--name <name>", "app name (default: a slug of the directory name)")
    .option("--project <project>", "project name (default: the space's Default project)")
    .option("--image <image>", "deploy this container image instead of a Git repo")
    .option("--git <url>", "Git remote URL for the source (default: the checkout's origin remote)")
    .option("--branch <ref>", "branch, tag or commit to deploy (default: the current branch)")
    .option("--build <type>", "build type for a Git source (for example nixpacks, dockerfile)")
    .option("--env <key=value>", "write a non-secret env default into [env]; repeatable (>.env and --env stay out of the file)", collectOption)
    .option("--dir <path>", "project directory (default: the current directory)")
    .option("--force", "overwrite an existing krova.toml")
    .action(async (opts, cmd: Command) => {
      const rt = getRuntime(cmd, { apiCall: false });
      const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
      const existing = loadKrovaConfig(dir)?.config ?? {};
      const name = validateAppName(
        typeof opts.name === "string" && opts.name.trim()
          ? opts.name.trim()
          : (existing.app ?? deriveAppName(dir)),
      );
      const config: KrovaFileConfig = { app: name };
      const project =
        (typeof opts.project === "string" && opts.project.trim()) || existing.project;
      if (project) config.project = project;

      let source = existing.source;
      if (typeof opts.image === "string" && opts.image.trim()) {
        source = { type: "image", image: opts.image.trim() };
      } else if (typeof opts.git === "string" && opts.git.trim()) {
        const parsed = gitRemoteFromUrl(
          opts.git,
          typeof opts.branch === "string" ? opts.branch : undefined,
        );
        if (!parsed || parsed.type !== "git") {
          throw new Error(`--git must be a Git remote URL like https://github.com/owner/repo.git (got "${opts.git}")`);
        }
        source = parsed;
      } else if (!source) {
        const detected = detectGitSource(dir, {
          ...(typeof opts.branch === "string" ? { branch: opts.branch } : {}),
        });
        if (detected) source = detected.source;
      } else if (typeof opts.branch === "string" && source.type === "git") {
        source = { ...source, ref: opts.branch };
      }
      if (source) {
        if (source.type === "git") {
          const buildType =
            (typeof opts.build === "string" && opts.build.trim()) || existing.build?.type;
          config.source = buildType ? { ...source, build: { type: buildType } } : source;
        } else {
          config.source = source;
        }
      }
      const build: KrovaFileConfig["build"] = { ...(existing.build ?? {}) };
      if (typeof opts.build === "string" && opts.build.trim()) build.type = opts.build.trim();
      if (Object.keys(build).length > 0) config.build = build;
      const env = { ...(existing.env ?? {}), ...parseEnvFlags(opts.env as string[] | undefined) };
      if (Object.keys(env).length > 0) config.env = env;

      const path = writeKrovaToml(dir, config, { force: Boolean(opts.force) });
      if (rt.json) return printJSON({ path, config });
      process.stdout.write(`Wrote ${path}\n`);
      printKeyValue([
        ["App", name],
        ...(config.project ? ([["Project", config.project]] as [string, string][]) : []),
        [
          "Source",
          config.source
            ? config.source.type === "git"
              ? `${config.source.provider}:${config.source.owner}/${config.source.repo}@${config.source.ref}`
              : config.source.type === "image"
                ? config.source.image
                : config.source.type === "drop"
                  ? `archive ${config.source.filename}`
                  : "compose"
            : "(none yet — pass --image or push to a Git remote before `krova launch`)",
        ],
      ]);
      if (!config.source) {
        process.stdout.write(
          "\nNo Git remote was detected here. Add a [source] block (or pass --image) before running `krova launch`.\n",
        );
      }
      process.stdout.write("\nNext: `krova launch` deploys this project; `.env` and --env supply secret values.\n");
    });
}

/** `krova config` — show the local krova.toml/krova.json that `launch` and `deploy` read. */
export function configCommand(): Command {
  return new Command("config")
    .description("show the krova.toml (or krova.json) in the current directory")
    .option("--dir <path>", "project directory (default: the current directory)")
    .action(async (opts, cmd: Command) => {
      const rt = getRuntime(cmd, { apiCall: false });
      const dir = resolve(typeof opts.dir === "string" ? opts.dir : process.cwd());
      const loaded = loadKrovaConfig(dir);
      if (!loaded) {
        throw new Error(`no krova.toml or krova.json in ${dir} — run \`krova init\` to create one`);
      }
      if (rt.json) return printJSON(loaded);
      const { config } = loaded;
      printKeyValue([
        ["File", loaded.path],
        ["Format", loaded.format],
        ["App", config.app ?? "—"],
        ["Project", config.project ?? "—"],
        [
          "Source",
          config.source
            ? config.source.type === "git"
              ? `git ${config.source.provider}:${config.source.owner}/${config.source.repo}@${config.source.ref}`
              : config.source.type === "image"
                ? `image ${config.source.image}`
                : config.source.type
            : "—",
        ],
        ["Build", config.build?.type ?? "—"],
        ["Env defaults", config.env ? Object.keys(config.env).join(", ") || "—" : "—"],
      ]);
    });
}
