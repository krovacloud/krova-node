import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import schemaV1 from "../../spec/krova-spec-v1.json" with { type: "json" };
import { RESERVED_BUILDER_LABELS } from "./builder-labels.js";
import { durationMs } from "./duration.js";
import {
  type Command,
  type PhaseName,
  type ReadyCheck,
  type ResolvedSecret,
  type SandboxSpec,
  type SpecFile,
  type SpecIssue,
  SpecError,
  type ValidateOptions,
  type ValidatedSpec,
} from "./types.js";

/** The schema this reader implements. The same file is published at {@link SCHEMA_URL}. */
export const SPEC_SCHEMA_V1: unknown = schemaV1;

/** Where the schema is published. It is hosted by Krova Cloud, so the URL can be ahead of the deploy. */
export const SCHEMA_URL = "https://krova.cloud/schemas/krova-spec/v1.json";

/** The highest `version` this reader knows. */
export const SPEC_VERSION = 1;

export const DEFAULT_IMAGE = "ubuntu-24.04";
export const DEFAULT_RESOURCES = { vcpu: 2, ramGb: 4, diskGb: 20 } as const;
export const DEFAULT_TTL_MINUTES = 1440;
export const DEFAULT_WORKDIR = "~/work";
const DEFAULT_TIMEOUTS: Record<PhaseName, string> = {
  setup: "10m",
  create: "5m",
  start: "5m",
  ready: "2m",
  test: "30m",
};

const MIN_TTL_MINUTES = 5;
const MAX_TTL_MINUTES = 43_200;
const MIN_IDLE_MINUTES = 10;
const MAX_IDLE_MINUTES = 10_080;
const MAX_ENV_VALUE_BYTES = 4096;
const MAX_ENV_TOTAL_BYTES = 32 * 1024;
const RESERVED_KEYS = new Set(["user", "network", "source", "volumes", "gpu", "dockerfile"]);
/** The rule for a sandbox name: 1 to 63 characters, starting and ending with a letter or digit. */
export const NAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;

let compiled: ValidateFunction | undefined;
function validator(): ValidateFunction {
  if (!compiled) {
    // strictRequired off: `oneOf: [{required: [content]}, {required: [from]}]` names keys defined beside it.
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
    compiled = ajv.compile(schemaV1);
  }
  return compiled;
}

const escapePointer = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1");
const lastSegment = (path: string): string => (path.split("/").pop() ?? "").replaceAll("~1", "/").replaceAll("~0", "~");
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const DURATION_PATH = /^\/(ttl|idle\/after|timeouts\/[A-Za-z]+)$/;
const DURATION_HELP =
  "must be a duration string such as 30m, 24h or 7d (a whole number and a unit: s, m, h or d). A bare number is refused, because tools disagree on whether it means seconds or milliseconds.";
const NAME_RULE =
  "name must be 1 to 63 letters, digits, dots, underscores or hyphens, starting and ending with a letter or digit";
const LABEL_KEY_RULE =
  "Label keys use lowercase letters, digits, dots, underscores and hyphens, 1 to 63 characters, and start and end with a letter or digit";
const LABEL_VALUE_RULE =
  "Label values use letters, digits, dots, underscores and hyphens, up to 63 characters, and start and end with a letter or digit";
const ENV_NAME_RULE =
  "Names use letters, digits and underscores, do not start with a digit, and do not start with KROVA_";
const COMMAND_RULE = "must be a command: a string, a list of strings, or a map of names to commands";

function typeWord(t: string): string {
  switch (t) {
    case "integer":
      return "a whole number";
    case "string":
      return "a string";
    case "boolean":
      return "true or false";
    case "object":
      return "a map";
    case "array":
      return "a list";
    case "null":
      return "null";
    default:
      return t;
  }
}

function describeError(err: ErrorObject): SpecIssue {
  const path = err.instancePath;
  const params = err.params as Record<string, unknown>;
  const issue = (message: string, at = path): SpecIssue => ({ path: at, message });

  if (err.keyword === "false schema") {
    return issue(`"${lastSegment(path)}" is reserved, not supported yet. Remove it.`);
  }
  if (err.keyword === "additionalProperties") {
    const key = String(params.additionalProperty);
    return issue(
      `unknown key "${key}". Use a key that starts with x- for your own data, or upgrade the Krova tool if this key is newer than the tool.`,
      `${path}/${escapePointer(key)}`,
    );
  }
  if (err.keyword === "required") {
    return issue(`${String(params.missingProperty)} is required`);
  }
  if ((err.keyword === "type" || err.keyword === "pattern") && DURATION_PATH.test(path)) {
    return issue(DURATION_HELP);
  }
  switch (err.keyword) {
    case "type": {
      const types = ([] as string[]).concat(params.type as string | string[]);
      if (/^\/files\/\d+\/mode$/.test(path)) {
        return issue('must be a string such as "0644" (a bare 0644 in YAML is read as the number 644)');
      }
      return issue(`must be ${types.map(typeWord).join(" or ")}`);
    }
    case "enum":
      return issue(`must be one of: ${(params.allowedValues as unknown[]).join(", ")}`);
    case "minimum":
      return issue(`must be at least ${String(params.limit)}`);
    case "maximum":
      return issue(`must be at most ${String(params.limit)}`);
    case "multipleOf":
      return issue(`must be a multiple of ${String(params.multipleOf)}`);
    case "minLength":
      return issue(params.limit === 1 ? "must not be empty" : `must be at least ${String(params.limit)} characters`);
    case "maxLength":
      return issue(`must be at most ${String(params.limit)} characters`);
    case "minItems":
    case "minProperties":
      return issue("must not be empty");
    case "maxItems":
    case "maxProperties":
      return issue(`must have at most ${String(params.limit)} entries`);
    case "uniqueItems":
      return issue("must not have duplicate names");
    case "propertyNames": {
      const key = String(params.propertyName);
      if (path === "/labels") return issue(`"${key}" is not a valid label key. ${LABEL_KEY_RULE}.`, `${path}/${escapePointer(key)}`);
      return issue(`"${key}" is not a valid name. ${ENV_NAME_RULE}.`, `${path}/${escapePointer(key)}`);
    }
    case "pattern": {
      if (path === "/name") return issue(NAME_RULE);
      if (/^\/labels\/[^/]+$/.test(path)) return issue(`${LABEL_VALUE_RULE}.`);
      if (/^\/secrets\/\d+$/.test(path)) return issue(`is not a valid secret name. ${ENV_NAME_RULE}.`);
      if (/^\/files\/\d+\/mode$/.test(path)) return issue('must be octal digits such as "0644"');
      if (/\/url$/.test(path)) return issue("must start with http:// or https://");
      return issue("is not in the required format");
    }
    case "oneOf":
    case "anyOf": {
      if (path === "/ready") return issue("must be a command, {port}, {url, status} or {run}");
      if (/^\/files\/\d+$/.test(path)) return issue("must have content or from, and not both");
      if (/^\/(setup|create|start|test)(\/|$)/.test(path) || /^\/ready\//.test(path)) return issue(COMMAND_RULE);
      return issue("does not match any allowed form");
    }
    default:
      return issue(err.message ?? "is not valid");
  }
}

const BRANCH = /\/(oneOf|anyOf)\/\d+(\/|$)/;
function inside(path: string, parent: string): boolean {
  return path === parent || path.startsWith(`${parent}/`);
}

/** One issue per problem: the errors inside a failed oneOf or anyOf branch are replaced by the one error for the whole choice. */
function collapse(errors: ErrorObject[]): ErrorObject[] {
  const composites = errors.filter((e) => e.keyword === "oneOf" || e.keyword === "anyOf");
  const kept = errors.filter((e) => {
    if (e.keyword === "oneOf" || e.keyword === "anyOf") return true;
    if (!BRANCH.test(e.schemaPath)) return !(e.schemaPath.includes("/propertyNames/") && e.keyword === "pattern");
    return !composites.some((c) => inside(e.instancePath, c.instancePath));
  });
  // A failed choice nested inside another failed choice is covered by the outer one.
  return kept.filter(
    (e) =>
      !(e.keyword === "oneOf" || e.keyword === "anyOf") ||
      !kept.some((o) => o !== e && (o.keyword === "oneOf" || o.keyword === "anyOf") && o.instancePath !== e.instancePath && inside(e.instancePath, o.instancePath)),
  );
}

function deleteAt(root: unknown, pointer: string, key: string): void {
  let node: unknown = root;
  for (const raw of pointer.split("/").slice(1)) {
    const seg = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    node = Array.isArray(node) ? node[Number(seg)] : isMap(node) ? node[seg] : undefined;
  }
  if (isMap(node)) delete node[key];
}

function checkVersion(input: unknown): SpecIssue[] {
  if (!isMap(input)) return [{ path: "", message: "The spec must be a map of keys, such as version: 1." }];
  if (input.version === undefined) return [{ path: "/version", message: "version is required. Start the file with version: 1." }];
  if (typeof input.version === "number" && Number.isInteger(input.version) && input.version > SPEC_VERSION) {
    return [{ path: "/version", message: `version ${input.version} needs a newer Krova tool. This one reads version ${SPEC_VERSION}. Upgrade the tool; it will not guess.` }];
  }
  if (input.version !== SPEC_VERSION) return [{ path: "/version", message: `version must be the number ${SPEC_VERSION}.` }];
  return [];
}

/**
 * Check a spec (already read from YAML or JSON) against the v1 schema and the rules the schema
 * cannot express, and return it with its defaults applied.
 *
 * Strict by default: an unknown key is an error that names the key. With `lenient`, unknown keys
 * are dropped with a warning; every other error still stops. `x-` keys are allowed in structural
 * maps, are kept in `spec.extensions` (top level only) and are never sent or hashed. The input is
 * not changed. Throws {@link SpecError}, whose `issues` lists every problem; no message repeats a
 * value from the spec.
 */
export function validateSpec(input: unknown, options: ValidateOptions = {}): ValidatedSpec {
  const versionIssues = checkVersion(input);
  if (versionIssues.length > 0) throw new SpecError(versionIssues);

  const raw = structuredClone(input) as Record<string, unknown>;
  const validate = validator();
  const warnings: SpecIssue[] = [];
  let issues: SpecIssue[] = [];

  for (let pass = 0; pass < 8; pass++) {
    if (validate(raw)) {
      issues = [];
      break;
    }
    const errors = collapse(validate.errors ?? []);
    issues = errors.map(describeError);
    if (!options.lenient) break;
    const unknown = errors.filter((e) => e.keyword === "additionalProperties");
    if (unknown.length === 0) break;
    for (const e of unknown) {
      const key = String((e.params as Record<string, unknown>).additionalProperty);
      deleteAt(raw, e.instancePath, key);
      warnings.push({ path: `${e.instancePath}/${escapePointer(key)}`, message: describeError(e).message });
    }
    // Validate again without those keys.
  }
  if (issues.length > 0) throw new SpecError(issues);

  const semantic: SpecIssue[] = [];
  const spec = resolve(raw, options, semantic);
  if (semantic.length > 0) throw new SpecError(semantic);
  return { spec, warnings };
}

function bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function checkEnv(map: Record<string, string> | undefined, where: string, out: SpecIssue[]): Record<string, string> {
  const env = map ?? {};
  let total = 0;
  for (const [name, value] of Object.entries(env)) {
    if (value.includes("\0")) out.push({ path: `/${where}/${name}`, message: "must not contain a NUL byte" });
    if (bytes(value) > MAX_ENV_VALUE_BYTES) {
      out.push({ path: `/${where}/${name}`, message: `must be at most ${MAX_ENV_VALUE_BYTES} bytes` });
    }
    total += bytes(name) + bytes(value);
  }
  if (total > MAX_ENV_TOTAL_BYTES) {
    out.push({ path: `/${where}`, message: `is over the limit of 32 KB in total (names and values together)` });
  }
  return Object.fromEntries(Object.entries(env));
}

function command(value: unknown): Command | undefined {
  return value === undefined ? undefined : (structuredClone(value) as Command);
}

function resolve(raw: Record<string, unknown>, options: ValidateOptions, out: SpecIssue[]): SandboxSpec {
  const get = <T>(key: string): T | undefined => raw[key] as T | undefined;

  // name
  let name = get<string>("name");
  if (name === undefined) {
    if (options.defaultName !== undefined && NAME_PATTERN.test(options.defaultName)) name = options.defaultName;
    else {
      out.push({
        path: "/name",
        message:
          options.defaultName !== undefined
            ? `name is required: the spec has none, and "${options.defaultName}" is not a valid name. ${NAME_RULE}.`
            : `name is required: the spec has none. ${NAME_RULE}.`,
      });
      name = "";
    }
  }

  // image or template
  const image = get<string>("image");
  const template = get<string>("template");
  if (image !== undefined && template !== undefined) {
    out.push({ path: "/template", message: "set image or template, not both: a Cube made from a template takes the template's image" });
  }

  // ttl and idle
  let ttlMinutes: number | null = DEFAULT_TTL_MINUTES;
  if (raw.ttl === null) ttlMinutes = null;
  else if (raw.ttl !== undefined) {
    const ms = durationMs(raw.ttl) ?? 0;
    ttlMinutes = Math.floor(ms / 60_000);
    if (ms % 60_000 !== 0 || ttlMinutes < MIN_TTL_MINUTES || ttlMinutes > MAX_TTL_MINUTES) {
      out.push({ path: "/ttl", message: "must be 5m to 30d, in whole minutes (null keeps the sandbox until you delete it)" });
    }
  }
  let idle: SandboxSpec["idle"];
  const rawIdle = get<{ after: string; action?: "stop" | "delete" }>("idle");
  if (rawIdle) {
    const ms = durationMs(rawIdle.after) ?? 0;
    const afterMinutes = Math.floor(ms / 60_000);
    if (ms % 60_000 !== 0 || afterMinutes < MIN_IDLE_MINUTES || afterMinutes > MAX_IDLE_MINUTES) {
      out.push({ path: "/idle/after", message: "must be 10m to 7d, in whole minutes" });
    }
    idle = { afterMinutes, action: rawIdle.action ?? "stop" };
  }

  // labels
  const labels = Object.fromEntries(Object.entries(get<Record<string, string>>("labels") ?? {}));
  for (const key of Object.keys(labels)) {
    if (key === "sandbox") {
      out.push({ path: "/labels/sandbox", message: 'is reserved: Krova sets the label sandbox from the name of the sandbox' });
    } else if (key === "sandbox-id" || key === "sandbox-run") {
      out.push({ path: `/labels/${key}`, message: `is reserved: Krova sets the label ${key}, which marks the Cubes this tool made` });
    } else if (RESERVED_BUILDER_LABELS.includes(key)) {
      out.push({ path: `/labels/${key}`, message: `is reserved: Krova sets the label ${key}, which marks the template builders and templates this tool makes` });
    } else if (key.startsWith("krova.")) {
      out.push({ path: `/labels/${escapePointer(key)}`, message: 'is reserved: label keys starting with "krova." belong to Krova' });
    }
  }

  // env and secrets
  const env = checkEnv(get("env"), "env", out);
  const setupEnv = checkEnv(get("setupEnv"), "setupEnv", out);
  const rawSecrets = get<string[] | Record<string, { from?: string; required?: boolean } | null>>("secrets");
  const secrets: ResolvedSecret[] = [];
  if (Array.isArray(rawSecrets)) {
    for (const n of rawSecrets) secrets.push({ name: n, from: n, required: true });
  } else if (rawSecrets) {
    for (const [n, def] of Object.entries(rawSecrets)) {
      secrets.push({ name: n, from: def?.from ?? n, required: def?.required ?? true });
    }
  }
  for (const s of secrets) {
    if (Object.hasOwn(env, s.name)) {
      out.push({ path: `/secrets/${s.name}`, message: "is also in env: a name is either a literal value or a secret, not both" });
    }
  }

  // files
  const files: SpecFile[] = (get<Record<string, unknown>[]>("files") ?? []).map((f) => ({
    path: f.path as string,
    ...(f.content !== undefined ? { content: f.content as string } : {}),
    ...(f.from !== undefined ? { from: f.from as string } : {}),
    mode: (f.mode as string | undefined) ?? "0644",
    phase: (f.phase as "setup" | "create" | undefined) ?? "create",
  }));

  // timeouts
  const rawTimeouts = get<Record<string, string>>("timeouts") ?? {};
  const timeoutsMs = {} as Record<PhaseName, number>;
  for (const phase of Object.keys(DEFAULT_TIMEOUTS) as PhaseName[]) {
    const ms = durationMs(rawTimeouts[phase] ?? DEFAULT_TIMEOUTS[phase]);
    // The schema takes any run of digits, but a duration too large for a safe integer has no
    // milliseconds value: it would become undefined and a wait on it would never end.
    if (ms === undefined) out.push({ path: `/timeouts/${phase}`, message: "must be a duration that fits the tool's timer (a smaller number with s, m, h or d)" });
    else timeoutsMs[phase] = ms;
  }

  // ready
  let ready: ReadyCheck | undefined;
  const rawReady = get<unknown>("ready");
  if (rawReady !== undefined) {
    if (isMap(rawReady) && typeof rawReady.port === "number") ready = { kind: "port", port: rawReady.port };
    else if (isMap(rawReady) && typeof rawReady.url === "string") {
      ready = { kind: "url", url: rawReady.url, status: typeof rawReady.status === "number" ? rawReady.status : 200 };
    } else if (isMap(rawReady) && Object.keys(rawReady).length === 1 && rawReady.run !== undefined) {
      ready = { kind: "command", command: command(rawReady.run) as Command };
    } else ready = { kind: "command", command: command(rawReady) as Command };
  }

  // services, ports, sync
  const rawServices = get<{ compose: string | string[]; run?: string[] }>("services");
  const services = rawServices
    ? { compose: ([] as string[]).concat(rawServices.compose), run: rawServices.run ?? [] }
    : undefined;
  const ports = (get<(number | { port: number; label?: string; protocol?: "http" | "tcp" })[]>("ports") ?? []).map((p) =>
    typeof p === "number" ? { port: p } : { port: p.port, ...(p.label !== undefined ? { label: p.label } : {}), ...(p.protocol !== undefined ? { protocol: p.protocol } : {}) },
  );
  const rawSync = get<{ from: string; to: string; exclude?: string[] }>("sync");

  const extensions = Object.fromEntries(Object.entries(raw).filter(([k]) => k.startsWith("x-")));
  const resources = { ...DEFAULT_RESOURCES, ...(get<Partial<typeof DEFAULT_RESOURCES>>("resources") ?? {}) };
  for (const key of Object.keys(raw)) {
    // Defense in depth: the schema already refuses these.
    if (RESERVED_KEYS.has(key)) out.push({ path: `/${key}`, message: `"${key}" is reserved, not supported yet. Remove it.` });
  }

  const spec: SandboxSpec = {
    version: 1,
    name,
    ...(template === undefined ? { image: image ?? DEFAULT_IMAGE } : { template }),
    resources: { vcpu: resources.vcpu, ramGb: resources.ramGb, diskGb: resources.diskGb },
    ttlMinutes,
    labels,
    workdir: get<string>("workdir") ?? DEFAULT_WORKDIR,
    env,
    setupEnv,
    secrets,
    files,
    timeoutsMs,
    ports,
    extensions,
  };
  const region = get<string>("region");
  if (region !== undefined) spec.region = region;
  if (idle) spec.idle = idle;
  for (const phase of ["setup", "create", "start", "test"] as const) {
    const c = command(raw[phase]);
    if (c !== undefined) spec[phase] = c;
  }
  if (ready) spec.ready = ready;
  if (services) spec.services = services;
  if (rawSync) spec.sync = { from: rawSync.from, to: rawSync.to, exclude: rawSync.exclude ?? [] };
  return spec;
}
