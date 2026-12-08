/**
 * Types of a krova.yaml spec after it has been validated and its defaults applied.
 *
 * The file format is the JSON Schema in `spec/krova-spec-v1.json`. These types describe what the
 * rest of the code works with, so no other file has to look at raw YAML again.
 */

/** One thing wrong with a spec: where, and what. A message never contains a secret value. */
export interface SpecIssue {
  /** A JSON pointer such as `/resources/vcpu`. Empty for the whole document. */
  path: string;
  message: string;
}

/** Thrown when a spec cannot be read or is not valid. `issues` lists every problem found. */
export class SpecError extends Error {
  readonly issues: SpecIssue[];

  constructor(issues: SpecIssue[]) {
    const first = issues[0];
    const head = first ? (first.path ? `${first.path}: ${first.message}` : first.message) : "Invalid spec.";
    super(issues.length > 1 ? `${head} (and ${issues.length - 1} more)` : head);
    this.name = "SpecError";
    this.issues = issues;
  }
}

/** A string runs through `/bin/sh -c`, a list runs with no shell, a map of names runs in parallel. */
export type Command = string | string[] | { [name: string]: string | string[] };

export type ReadyCheck =
  | { kind: "command"; command: Command }
  | { kind: "port"; port: number }
  | { kind: "url"; url: string; status: number };

export interface ResolvedSecret {
  name: string;
  /** An environment variable name, or `file:<path>`. */
  from: string;
  required: boolean;
}

export interface SpecFile {
  path: string;
  content?: string;
  /** A local file, relative to the spec file. */
  from?: string;
  mode: string;
  phase: "setup" | "create";
}

export interface SpecPort {
  port: number;
  label?: string;
  protocol?: "http" | "tcp";
}

export type PhaseName = "setup" | "create" | "start" | "ready" | "test";

/** A validated spec with its defaults applied. */
export interface SandboxSpec {
  version: 1;
  name: string;
  /** Set unless the spec uses `template`. */
  image?: string;
  template?: string;
  resources: { vcpu: number; ramGb: number; diskGb: number };
  region?: string;
  /** `null` means no deadline. */
  ttlMinutes: number | null;
  idle?: { afterMinutes: number; action: "stop" | "delete" };
  labels: Record<string, string>;
  workdir: string;
  env: Record<string, string>;
  setupEnv: Record<string, string>;
  secrets: ResolvedSecret[];
  files: SpecFile[];
  setup?: Command;
  create?: Command;
  start?: Command;
  ready?: ReadyCheck;
  test?: Command;
  timeoutsMs: Record<PhaseName, number>;
  services?: { compose: string[]; run: string[] };
  ports: SpecPort[];
  sync?: { from: string; to: string; exclude: string[] };
  /** Top-level `x-` keys, kept as written. Never sent anywhere and never hashed. */
  extensions: Record<string, unknown>;
}

export interface ValidatedSpec {
  spec: SandboxSpec;
  /** Unknown keys that lenient mode dropped. Empty in strict mode. */
  warnings: SpecIssue[];
}

export interface ValidateOptions {
  /** Warn about unknown keys instead of refusing them. Default false. */
  lenient?: boolean;
  /** The name to use when the spec has none, such as the name of its folder. */
  defaultName?: string;
}
