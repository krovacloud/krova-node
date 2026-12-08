import { statSync } from "node:fs";
import { posix } from "node:path";
import { shellQuote } from "../ssh.js";
import { confinedPath } from "./load.js";
import { type SandboxSpec, type SpecFile, SpecError } from "./types.js";

/**
 * The Dockerfile subset that describes a template build (the v1 build language): `FROM`, `ARG`,
 * `ENV`, `WORKDIR`, `RUN` and `COPY`. Anything else is refused with a message that names the line.
 *
 * It is a reader for a text format, not a Docker build. Nothing here talks to Docker: the steps
 * run as shell commands on a builder Cube, as the login user, so `RUN` needs `sudo` where Docker
 * would have run it as root. There are no layers: one snapshot is taken after the last step.
 */

/** One step of a parsed Dockerfile, with the line it came from (1-based). */
export type DockerfileStep =
  | { kind: "arg"; name: string; value: string; line: number }
  | { kind: "env"; name: string; value: string; line: number }
  | { kind: "workdir"; path: string; line: number }
  | { kind: "run"; command: string | string[]; line: number }
  | { kind: "copy"; src: string; dest: string; chmod?: string; line: number };

export interface ParsedDockerfile {
  /** A Krova image id. */
  from: string;
  steps: DockerfileStep[];
}

/** A Dockerfile this tool does not accept. The message names the line and what to do. */
export class DockerfileError extends SpecError {
  readonly line: number;
  constructor(line: number, message: string) {
    super([{ path: "/dockerfile", message: `line ${line}: ${message}` }]);
    this.name = "DockerfileError";
    this.line = line;
  }
}

const SUPPORTED = "FROM, ARG, ENV, WORKDIR, RUN and COPY";

const HINTS: Record<string, string> = {
  CMD: "what runs when the Cube starts belongs in the spec's start step",
  ENTRYPOINT: "what runs when the Cube starts belongs in the spec's start step",
  EXPOSE: "ports belong in the spec's ports",
  ADD: "use COPY for a file on this machine, or RUN curl for a download",
  USER: "RUN steps run as the Cube's login user; use sudo where a step needs root",
  VOLUME: "a Cube has one disk and no volumes",
  LABEL: "a template carries labels from the spec hash, not from the Dockerfile",
  HEALTHCHECK: "use the spec's ready check",
  SHELL: "RUN steps always use /bin/sh",
  ONBUILD: "there is no child build to trigger",
  STOPSIGNAL: "a Cube is a virtual machine, not a container",
  MAINTAINER: "it has no effect on a build",
};

/** Names that mean a secret. A template holds everything it was built with, and anyone who can clone it can read it. */
const SECRET_NAME = /(SECRET|PASSWORD|PASSWD|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|ACCESS[_-]?KEY)/i;

/** True when an environment variable name looks like it holds a secret. */
export const looksLikeSecretName = (name: string): boolean => SECRET_NAME.test(name);

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IMAGE_ID = /^[a-z0-9][a-z0-9._-]*$/;
const IMAGE_TAG = /^([a-z0-9][a-z0-9._-]*):([a-z0-9][a-z0-9._-]*)$/;

interface Logical {
  line: number;
  text: string;
}

/** Join backslash continuations, drop blank and comment lines, and refuse parser directives. */
function logicalLines(text: string): Logical[] {
  const out: Logical[] = [];
  let current: Logical | undefined;
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = index + 1;
    const isComment = /^\s*#/.test(raw);
    if (isComment) {
      if (current === undefined && out.length === 0 && /^\s*#\s*(syntax|escape|check)\s*=/i.test(raw)) {
        throw new DockerfileError(line, "parser directives (# syntax, # escape, # check) are not supported. Remove the line.");
      }
      return;
    }
    if (raw.trim() === "") return;
    const trimmed = raw.replace(/\s+$/, "");
    const continues = trimmed.endsWith("\\");
    const piece = continues ? trimmed.slice(0, -1) : trimmed;
    if (current === undefined) current = { line, text: piece.replace(/^\s+/, "") };
    else current.text += piece;
    if (!continues) {
      out.push(current);
      current = undefined;
    }
  });
  if (current !== undefined) out.push(current);
  return out;
}

/** Split on unquoted whitespace, keeping each word as written (quotes included). */
function splitRaw(text: string, line: number): string[] {
  const words: string[] = [];
  let word = "";
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote !== undefined) {
      word += c;
      if (c === "\\" && quote === '"' && i + 1 < text.length) word += text[++i] as string;
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      word += c;
    } else if (c === "\\" && i + 1 < text.length) {
      word += c + (text[++i] as string);
    } else if (/\s/.test(c)) {
      if (word !== "") words.push(word);
      word = "";
    } else word += c;
  }
  if (quote !== undefined) throw new DockerfileError(line, `a ${quote === '"' ? "double" : "single"} quote is never closed.`);
  if (word !== "") words.push(word);
  return words;
}

/** The value a word stands for, with quotes and escapes resolved. A `$` that would be expanded is refused. */
function unquote(raw: string, line: number, where: string): string {
  let out = "";
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as string;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else out += c;
      continue;
    }
    if (c === "\\") {
      const next = raw[i + 1];
      if (next === undefined) {
        out += c;
      } else if (quote === '"') {
        if (next === '"' || next === "\\" || next === "$") {
          out += next;
          i++;
        } else out += c;
      } else {
        out += next;
        i++;
      }
      continue;
    }
    if (c === "$") {
      throw new DockerfileError(
        line,
        `variable substitution ("$") is not supported in ${where}. Write the value out, or escape the dollar sign as \\$.`,
      );
    }
    if (quote === '"') {
      if (c === '"') quote = undefined;
      else out += c;
    } else if (c === '"' || c === "'") quote = c;
    else out += c;
  }
  return out;
}

function checkVarName(name: string, line: number, instruction: string): void {
  if (!VAR_NAME.test(name)) {
    throw new DockerfileError(line, `${instruction} name "${name}" is not a valid name: use letters, digits and underscores, not starting with a digit.`);
  }
  if (looksLikeSecretName(name)) {
    throw new DockerfileError(
      line,
      `${instruction} ${name} looks like a secret. A template holds everything it was built with, and anyone who can clone it can read it, so a secret never goes into a build. Pass it at run time as a spec secret instead.`,
    );
  }
}

function imageOf(ref: string, line: number): string {
  if (IMAGE_ID.test(ref)) return ref;
  const tag = IMAGE_TAG.exec(ref);
  if (tag) return `${tag[1]}-${tag[2]}`;
  throw new DockerfileError(line, `FROM "${ref}" is not a Krova image. Use an image id such as ubuntu-24.04 or ubuntu-24.04-docker, or a tag such as ubuntu:24.04 (which means ubuntu-24.04).`);
}

function jsonStrings(text: string, line: number, instruction: string): string[] | undefined {
  if (!text.startsWith("[")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DockerfileError(line, `${instruction} looks like the list form but is not valid JSON.`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((v) => typeof v === "string")) {
    throw new DockerfileError(line, `${instruction} in list form takes a non-empty list of strings.`);
  }
  return parsed as string[];
}

/**
 * Read a Dockerfile of the supported subset. Throws {@link DockerfileError} for anything else:
 * another instruction, a second `FROM` (multi-stage), a flag this tool cannot honor, a variable
 * substitution, an `ENV` or `ARG` whose name looks like a secret, or a `COPY` after a `RUN`.
 * Paths in `COPY` stay as written (sources) or are made absolute with `WORKDIR` (destinations).
 */
export function parseDockerfile(text: string): ParsedDockerfile {
  const lines = logicalLines(text);
  let from: string | undefined;
  const steps: DockerfileStep[] = [];
  let workdir: string | undefined;
  let sawRun = false;

  for (const { line, text: logical } of lines) {
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(logical);
    const name = (match?.[1] ?? "").toUpperCase();
    const rest = (match?.[2] ?? "").trim();

    if (from === undefined) {
      if (name === "ARG") throw new DockerfileError(line, "ARG before FROM is not supported. Put ARG after FROM.");
      if (name !== "FROM") throw new DockerfileError(line, "the first instruction must be FROM.");
      const words = splitRaw(rest, line);
      const flag = words.find((w) => w.startsWith("--"));
      if (flag !== undefined) throw new DockerfileError(line, `FROM ${flag.split("=")[0]} is not supported.`);
      if (words.length === 3 && (words[1] as string).toUpperCase() === "AS") {
        throw new DockerfileError(line, "FROM ... AS is not supported: multi-stage builds are not supported, so a build has one FROM.");
      }
      if (words.length !== 1) throw new DockerfileError(line, "FROM takes one image.");
      from = imageOf(unquote(words[0] as string, line, "FROM"), line);
      continue;
    }

    switch (name) {
      case "FROM":
        throw new DockerfileError(line, "a second FROM is not supported: multi-stage builds are not supported, so a build has one FROM.");
      case "ARG": {
        const words = splitRaw(rest, line);
        if (words.length === 0) throw new DockerfileError(line, "ARG needs a name and a default value, as ARG NAME=value.");
        for (const word of words) {
          const eq = word.indexOf("=");
          if (eq < 0) {
            throw new DockerfileError(line, `ARG ${word} needs a default value (ARG ${word}=value): this tool cannot pass build arguments.`);
          }
          const argName = word.slice(0, eq);
          checkVarName(argName, line, "ARG");
          steps.push({ kind: "arg", name: argName, value: unquote(word.slice(eq + 1), line, "ARG"), line });
        }
        break;
      }
      case "ENV": {
        const words = splitRaw(rest, line);
        if (words.length === 0) throw new DockerfileError(line, "ENV needs a name and a value.");
        const first = words[0] as string;
        if (!first.includes("=")) {
          // The old form: ENV name value with spaces
          const afterName = rest.slice(first.length).trim();
          if (afterName === "") throw new DockerfileError(line, `ENV ${first} needs a value.`);
          checkVarName(first, line, "ENV");
          steps.push({ kind: "env", name: first, value: unquote(afterName, line, "ENV"), line });
          break;
        }
        for (const word of words) {
          const eq = word.indexOf("=");
          if (eq < 0) throw new DockerfileError(line, `ENV ${word} has no value: write name=value.`);
          const envName = word.slice(0, eq);
          checkVarName(envName, line, "ENV");
          steps.push({ kind: "env", name: envName, value: unquote(word.slice(eq + 1), line, "ENV"), line });
        }
        break;
      }
      case "WORKDIR": {
        if (rest === "") throw new DockerfileError(line, "WORKDIR needs a path.");
        const given = unquote(rest, line, "WORKDIR");
        const path = posix.resolve(workdir ?? "/", given);
        workdir = path;
        steps.push({ kind: "workdir", path, line });
        break;
      }
      case "RUN": {
        if (rest.startsWith("--")) {
          throw new DockerfileError(line, `RUN flag ${(rest.split(/\s/, 1)[0] as string).split("=")[0]} is not supported.`);
        }
        const list = jsonStrings(rest, line, "RUN");
        if (list === undefined) {
          if (rest === "") throw new DockerfileError(line, "RUN needs a command.");
          if (/<<-?\s*["']?[A-Za-z_]/.test(rest)) {
            throw new DockerfileError(line, "RUN with a heredoc (<<EOF) is not supported. Write the commands on one line, joined with && or ;.");
          }
        }
        sawRun = true;
        steps.push({ kind: "run", command: list ?? rest, line });
        break;
      }
      case "COPY": {
        if (sawRun) {
          throw new DockerfileError(line, "COPY after RUN is not supported: the files are written before the RUN steps run. Move the COPY lines above the first RUN.");
        }
        let args = rest;
        let chmod: string | undefined;
        for (;;) {
          const flag = /^(--[A-Za-z-]+)(?:=(\S*))?\s*/.exec(args);
          if (flag === null) break;
          if (flag[1] !== "--chmod") throw new DockerfileError(line, `COPY ${flag[1]} is not supported. Only --chmod is.`);
          if (flag[2] === undefined || !/^[0-7]{3,4}$/.test(flag[2])) {
            throw new DockerfileError(line, "COPY --chmod takes octal digits, such as --chmod=0755.");
          }
          chmod = flag[2];
          args = args.slice(flag[0].length);
        }
        const list = jsonStrings(args, line, "COPY");
        const parts = list ?? splitRaw(args, line).map((w) => unquote(w, line, "COPY"));
        if (list !== undefined) {
          for (const p of list) if (p.includes("$")) throw new DockerfileError(line, 'variable substitution ("$") is not supported in COPY.');
        }
        if (parts.length > 2) throw new DockerfileError(line, "COPY takes one source and one destination: several sources are not supported. Use one COPY per file.");
        if (parts.length < 2) throw new DockerfileError(line, "COPY needs a source and a destination.");
        const [src, dest] = parts as [string, string];
        if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(src)) throw new DockerfileError(line, "COPY of a URL is not supported. Use RUN curl in a RUN step.");
        if (/[*?[]/.test(src)) throw new DockerfileError(line, `COPY source "${src}" has a wildcard (glob): name one file.`);
        if (dest.startsWith("~")) throw new DockerfileError(line, "COPY needs an absolute destination (starting with /), not one starting with ~.");
        if (!dest.startsWith("/") && workdir === undefined) {
          throw new DockerfileError(line, `COPY destination "${dest}" is relative, so it needs an absolute destination (starting with /) or a WORKDIR before it.`);
        }
        const resolved = posix.resolve(workdir ?? "/", dest);
        const isFolder = dest.endsWith("/") || dest === "." || dest === "..";
        const path = isFolder ? posix.join(resolved, posix.basename(src)) : resolved;
        steps.push({ kind: "copy", src, dest: path, ...(chmod !== undefined ? { chmod } : {}), line });
        break;
      }
      default: {
        const why = HINTS[name];
        throw new DockerfileError(
          line,
          `${match?.[1] ?? "(empty)"} is not supported. The Dockerfile subset takes ${SUPPORTED}.${why ? ` ${why[0]?.toUpperCase()}${why.slice(1)}.` : ""}`,
        );
      }
    }
  }
  if (from === undefined) throw new DockerfileError(1, "the Dockerfile has no FROM. Start it with FROM ubuntu-24.04, or another Krova image id.");
  return { from, steps };
}

export interface DockerfileSetup {
  /** The Krova image id from `FROM`. */
  image: string;
  /** The `COPY` steps, as files that are baked into the template before setup runs. */
  files: SpecFile[];
  /** The `ARG`, `ENV`, `WORKDIR` and `RUN` steps as one shell script, for the spec's `setup`. */
  setup: string;
}

export interface DockerfileSetupOptions {
  /**
   * The folder `COPY` sources are read from, usually the folder of the Dockerfile. Sources must
   * stay inside it. A caller that must not read this machine (the MCP server, where the Dockerfile
   * text comes from a model) leaves it out, and any `COPY` is then refused.
   */
  contextDir?: string;
}

/**
 * Turn a parsed Dockerfile into what a spec bakes into a template. The script starts in the login
 * user's home, runs each `RUN` in its own subshell (as Docker does, so a `cd` in one does not carry
 * to the next), exports `ARG` and `ENV` values from where they appear, and creates `WORKDIR`
 * (with `sudo` when the user cannot). The text is part of the template hash, so the same
 * Dockerfile gives the same script on every machine and in both SDKs.
 */
export function dockerfileToSetup(parsed: ParsedDockerfile, options: DockerfileSetupOptions): DockerfileSetup {
  const files: SpecFile[] = [];
  const script = ["set -e", 'cd "$HOME"'];
  for (const step of parsed.steps) {
    if (step.kind === "arg" || step.kind === "env") {
      script.push(`export ${step.name}=${shellQuote(step.value)}`);
    } else if (step.kind === "workdir") {
      const p = shellQuote(step.path);
      script.push(`mkdir -p ${p} || { sudo -n mkdir -p ${p} && sudo -n chown "$(id -u):$(id -g)" ${p}; }`, `cd ${p}`);
    } else if (step.kind === "run") {
      script.push(typeof step.command === "string" ? `(\n${step.command}\n)` : `(exec ${step.command.map((a) => shellQuote(a)).join(" ")})`);
    } else {
      if (options.contextDir === undefined) {
        throw new DockerfileError(step.line, "COPY reads a file on this machine, which this caller cannot do. Send the file text in the spec's files instead, or use RUN to write it.");
      }
      const from = confinedPath(step.src, options.contextDir, "/dockerfile", "the Dockerfile");
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(from);
      } catch {
        throw new DockerfileError(step.line, `COPY source "${step.src}" does not exist in the Dockerfile's folder.`);
      }
      if (!stat.isFile()) throw new DockerfileError(step.line, `COPY source "${step.src}" is a folder: a folder is not supported, copy one file per COPY.`);
      files.push({ path: step.dest, from, mode: step.chmod ?? "0644", phase: "setup" });
    }
  }
  return { image: parsed.from, files, setup: script.join("\n") };
}

/**
 * The spec with its image, baked files and setup taken from a Dockerfile. A Dockerfile replaces
 * those parts, so a spec that already has a `setup`, a `setupEnv`, a file with `phase: setup` or a
 * `template` is refused: say the build once.
 */
export function applyDockerfile(spec: SandboxSpec, text: string, options: DockerfileSetupOptions): SandboxSpec {
  const clash: string[] = [];
  if (spec.template !== undefined) clash.push("template");
  if (spec.setup !== undefined) clash.push("setup");
  if (Object.keys(spec.setupEnv).length > 0) clash.push("setupEnv");
  if (spec.files.some((f) => f.phase === "setup")) clash.push("files with phase setup");
  if (clash.length > 0) {
    throw new SpecError([
      { path: "/dockerfile", message: `a Dockerfile describes the build, so the spec must not also have ${clash.join(", ")}. Say the build once: remove those from the spec, or the Dockerfile.` },
    ]);
  }
  const out = dockerfileToSetup(parseDockerfile(text), options);
  return { ...spec, image: out.image, files: [...spec.files, ...out.files], setup: out.setup };
}
