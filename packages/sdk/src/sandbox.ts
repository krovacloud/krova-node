/**
 * `@krovacloud/sdk/sandbox` — bring a sandbox Cube up from a krova.yaml spec.
 *
 * Node only. The functions `sandboxUp`, `sandboxDown` and `sandboxStatus` do the work; the CLI
 * (`krova sandbox up|down|status|validate`) and the MCP tools are thin wrappers over them, and
 * {@link Sandbox} here is the minimal object form of the same thing.
 *
 * Environment variables from the spec are written to the Cube over SSH. Secrets are read by
 * name from this machine and sent over SSH on stdin to a file that only the Cube's login user
 * can read. They never go in `userData`, the create request, labels, logs or errors.
 *
 * The spec format is the JSON Schema in `spec/krova-spec-v1.json`, published at
 * {@link SCHEMA_URL}.
 *
 * @example
 * ```ts
 * import { KrovaClient } from "@krovacloud/sdk";
 * import { Sandbox } from "@krovacloud/sdk/sandbox";
 *
 * const krova = new KrovaClient({ apiKey });
 * const sbx = await Sandbox.create(krova, {
 *   spaceId,
 *   spec: "./krova.yaml",
 *   ssh: { privateKey: readFileSync("id_ed25519") },
 * });
 * console.log(sbx.cubeId, sbx.result.warnings);
 * await sbx.down();
 * ```
 */
import type { KrovaClient } from "./client.js";
import {
  loadSpecFile,
  type ResolveSecretsOptions,
  resolveSecrets,
  type SandboxDownResult,
  type SandboxSshKey,
  type SandboxStatusResult,
  type SandboxUpOptions,
  type SandboxUpResult,
  sandboxDown,
  sandboxStatus,
  sandboxUp,
  validateSpec,
} from "./spec/index.js";

export * from "./spec/index.js";

export interface SandboxCreateOptions
  extends Pick<SandboxUpOptions, "keepOnFailure" | "onEvent" | "onOutput" | "pollIntervalMs" | "bootTimeoutMs" | "sshTimeoutMs" | "sshRetryMs" | "idempotencyKey" | "signal" | "templateCache"> {
  spaceId: string;
  /** A path to a spec file, or a spec as an object (the file's own keys). */
  spec: string | Record<string, unknown>;
  ssh: SandboxSshKey;
  /** Where secrets are read. Default: this process's environment. */
  secrets?: ResolveSecretsOptions;
  /** Warn about unknown keys instead of refusing them. */
  lenient?: boolean;
}

/**
 * The minimal object form of a sandbox: what `Sandbox.create` returns. The full class (commands,
 * files, snapshots, pause) is a later addition; this holds the Cube id and the two operations.
 */
export class Sandbox {
  readonly name: string;
  readonly cubeId: string;
  readonly result: SandboxUpResult;
  readonly #krova: KrovaClient;
  readonly #spaceId: string;
  readonly #ssh: SandboxSshKey;

  private constructor(krova: KrovaClient, spaceId: string, ssh: SandboxSshKey, result: SandboxUpResult) {
    this.#krova = krova;
    this.#spaceId = spaceId;
    this.#ssh = ssh;
    this.name = result.name;
    this.cubeId = result.cubeId;
    this.result = result;
  }

  /**
   * Read the spec, read its secrets from this machine, and run `sandboxUp`: find the Cube by its
   * label `sandbox=<name>` or create it, write env and secrets over SSH, and run the phases.
   * A missing required secret throws before any API call.
   */
  static async create(krova: KrovaClient, options: SandboxCreateOptions): Promise<Sandbox> {
    const { spec } =
      typeof options.spec === "string"
        ? loadSpecFile(options.spec, { lenient: options.lenient === true })
        : validateSpec(options.spec, { lenient: options.lenient === true });
    const secrets = resolveSecrets(spec.secrets, options.secrets);
    const result = await sandboxUp(krova, {
      spaceId: options.spaceId,
      spec,
      secretValues: secrets.values,
      ssh: options.ssh,
      ...(options.keepOnFailure !== undefined ? { keepOnFailure: options.keepOnFailure } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      ...(options.onOutput ? { onOutput: options.onOutput } : {}),
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.bootTimeoutMs !== undefined ? { bootTimeoutMs: options.bootTimeoutMs } : {}),
      ...(options.sshTimeoutMs !== undefined ? { sshTimeoutMs: options.sshTimeoutMs } : {}),
      ...(options.sshRetryMs !== undefined ? { sshRetryMs: options.sshRetryMs } : {}),
      ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(options.templateCache !== undefined ? { templateCache: options.templateCache } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    return new Sandbox(krova, options.spaceId, options.ssh, result);
  }

  /** Delete the sandbox's Cube (or power it off with `{ stop: true }`). It refuses a Cube that has termination protection or that this key did not make. */
  down(options: { stop?: boolean } = {}): Promise<SandboxDownResult> {
    return sandboxDown(this.#krova, {
      spaceId: this.#spaceId,
      name: this.name,
      ssh: this.#ssh,
      ...(options.stop ? { stop: true } : {}),
    });
  }

  /** What the API says about the sandbox's Cube. */
  status(): Promise<SandboxStatusResult> {
    return sandboxStatus(this.#krova, { spaceId: this.#spaceId, name: this.name });
  }
}
