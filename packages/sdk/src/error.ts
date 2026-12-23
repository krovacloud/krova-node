/**
 * The flat error body shape returned by the Krova Cloud API.
 *
 * Per the OpenAPI spec (`components.schemas.Error`), every non-2xx response
 * body is `{ "error": string }`. Many endpoints also send a machine-readable
 * `code` beside it, for example `{ "error": "Cube is already paused.", "code":
 * "already_paused" }`.
 */
export interface KrovaErrorBody {
  error?: string;
  code?: string;
  /** Extra fields some refusals send, such as a domain 409 that names a TXT record to publish. */
  errorMeta?: {
    needsOwnershipRecord?: boolean;
    recordHost?: string;
    recordValue?: string;
    [key: string]: unknown;
  };
}

/**
 * The richer 409 body shape the v1 API returns for a termination-protected
 * Cube. The base {@link KrovaErrorBody} only carries `error: string` because
 * the documented `Error` schema is flat; the DELETE handler returns this
 * nested form for `error.code = "termination_protected"`. The {@link KrovaError}
 * `body` slot stays a `KrovaErrorBody` for backwards compatibility — the
 * dedicated error class below carries the parsed cube fields instead.
 */
export interface TerminationProtectedErrorBody {
  error?: {
    code?: string;
    message?: string;
    cube?: {
      id?: string;
      terminationProtectionChangedAt?: string | null;
      terminationProtectionChangedBy?: string | null;
    };
  };
}

/**
 * Error thrown by the ergonomic {@link KrovaClient} helpers when the API
 * responds with a non-2xx status.
 *
 * The raw openapi-fetch client (`client.raw`) never throws — it returns
 * `{ data, error, response }`. The helpers wrap that and throw `KrovaError`
 * so callers can `try/catch`.
 */
export class KrovaError extends Error {
  /** HTTP status code of the failing response. */
  readonly status: number;

  /**
   * A machine-readable error code, when the response carries one. Read from
   * the `X-Error-Code` response header when present, else from the JSON body:
   * `code` beside a string `error` (`{ "error": "...", "code": "already_paused" }`)
   * or `error.code` in the nested form (`{ "error": { "code", "message" } }`).
   * The Krova API sends it in the body, not the header. Best-effort: many
   * errors carry no code.
   */
  readonly code?: string;

  /**
   * The request id from the `X-Request-Id` response header, when present.
   * Useful when contacting Krova Cloud support about a specific failure.
   */
  readonly requestId?: string;

  /** The parsed JSON error body, when the response had one. */
  readonly body?: KrovaErrorBody;

  /** The raw `Response` object, for callers that need headers/url/etc. */
  readonly response?: Response;

  constructor(
    message: string,
    init: {
      status: number;
      code?: string;
      requestId?: string;
      body?: KrovaErrorBody;
      response?: Response;
    },
  ) {
    super(message);
    this.name = "KrovaError";
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    this.body = init.body;
    this.response = init.response;
    // Restore prototype chain for instanceof across compilation targets.
    Object.setPrototypeOf(this, KrovaError.prototype);
  }
}

/**
 * Build a {@link KrovaError} from a failing response + parsed error body.
 *
 * `body` is `unknown` rather than {@link KrovaErrorBody} because not every
 * documented error response is the flat `{ error: string }` shape — DELETE
 * /cubes/{cubeId} publishes a 409 whose `error` is an object. This function
 * already coped with that at runtime; typing the parameter narrowly only meant
 * the call sites had to lie. Widening accepts strictly more, so no caller
 * breaks.
 *
 * `body` is carried onto the error only when it really is the flat shape, so
 * {@link KrovaError.body} never advertises a `string` that is not there. A
 * caller that needs the raw payload of some other shape has `response`.
 */
export function krovaErrorFrom(response: Response, body: unknown): KrovaError {
  const record =
    typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined;
  const error = record?.error;
  let flat: KrovaErrorBody | undefined;
  let message: string | undefined;
  let bodyCode: string | undefined;
  if (typeof error === "string") {
    // Flat: { error: "text", code?: "..." }.
    flat = record as KrovaErrorBody;
    message = error;
    bodyCode = typeof record?.code === "string" ? record.code : undefined;
  } else if (typeof error === "object" && error !== null) {
    // Nested: { error: { message, code } }.
    const nested = error as { message?: unknown; code?: unknown };
    message = typeof nested.message === "string" ? nested.message : undefined;
    bodyCode = typeof nested.code === "string" ? nested.code : undefined;
  }
  // The header wins when present; the API itself sends the code in the body.
  const code = response.headers.get("x-error-code") || bodyCode || undefined;
  const init = {
    status: response.status,
    code,
    requestId: response.headers.get("x-request-id") ?? undefined,
    body: flat,
    response,
  };
  const text = message || response.statusText || `Request failed with status ${response.status}`;
  // The billing refusals and the cube-scoped-key refusal get their own class, so a caller can
  // `instanceof` them. Both are still a KrovaError, and `code` is set the same way.
  if (response.status === 409 && isBillingRefusalCode(code)) {
    return new BillingRefusedError(text, { ...init, code, details: flatDetails(flat) });
  }
  if (response.status === 403 && code === CUBE_SCOPED_KEY_CODE) {
    return new CubeScopedKeyError(text, { ...init, code });
  }
  return new KrovaError(text, init);
}

/**
 * The `code` of a 409 the billing rails refuse a request with. The same codes come back from
 * creating, starting, resizing, converting and cancelling a Cube and from setting a pool.
 * Match on `code`, never on the message.
 *
 * - `no_plan`: the space has no paid plan, so nothing can be created, started or bought.
 * - `no_pool`: a paid plan and no Sandbox Pool, so a Sandbox cannot be created or started.
 * - `pool_full`: the pool has no room. Fields beside `code` name the short resource and what adding it costs.
 * - `capacity_full`: the fleet has no room to sell a pool or Cube this size.
 * - `stopped_limit`: a stop of a Sandbox while the space already holds the most stopped ones it may (`limit` and `current`).
 * - `insufficient_funds`: the first charge was refused after the balance check passed (`priceUsd` and `shortfallUsd`). Nothing was charged.
 * - `period_ended`: the pool's paid period has ended and is waiting to renew; an increase is refused until it does.
 * - `cycle_ended`: a monthly Cube's paid cycle has ended and is waiting to renew; a resize up, or an undo of a cancel, is refused until it does.
 * - `cancel_pending`: the monthly Cube is set to cancel, so the change is refused.
 * - `cube_in_error`: the Cube is in `error`, so a cancel can no longer be undone.
 *
 * Other 409 codes exist (`pool_in_use`, `not_cancelled`, `already_cancelled`, `cube_busy`, and so on). They are plain {@link KrovaError}s: read `error.code`.
 */
export const BILLING_REFUSAL_CODES = [
  "no_plan",
  "no_pool",
  "pool_full",
  "capacity_full",
  "stopped_limit",
  "insufficient_funds",
  "period_ended",
  "cycle_ended",
  "cancel_pending",
  "cube_in_error",
] as const;

/** One of {@link BILLING_REFUSAL_CODES}. */
export type BillingRefusalCode = (typeof BILLING_REFUSAL_CODES)[number];

/** True when `code` is one of {@link BILLING_REFUSAL_CODES}. */
export function isBillingRefusalCode(code: unknown): code is BillingRefusalCode {
  return typeof code === "string" && (BILLING_REFUSAL_CODES as readonly string[]).includes(code);
}

/** The `code` of the 403 an API key limited to one Cube gets on a route outside that Cube. */
export const CUBE_SCOPED_KEY_CODE = "forbidden_cube_scoped_key";

/** Every field of a flat error body except `error` and `code`: the fields the API sends beside the code. */
function flatDetails(body: KrovaErrorBody | undefined): Record<string, unknown> {
  if (!body) return {};
  const { error: _error, code: _code, ...rest } = body as Record<string, unknown>;
  return rest;
}

/**
 * A 409 from the billing rails: the space's plan or Sandbox Pool, or the Cube's own billing,
 * refuses the request. Thrown for every code in {@link BILLING_REFUSAL_CODES}, and still a
 * {@link KrovaError}, so existing `instanceof KrovaError` checks keep working.
 *
 * `code` says why. `details` holds the fields the API sends beside `code` in the same flat
 * body, for example `resource` (`vcpu`, `ram` or `disk`), `short`, `used` and `upsell` on `pool_full`,
 * `limit` and `current` on `stopped_limit`, or `priceUsd` and `shortfallUsd` on `insufficient_funds`.
 * The OpenAPI schema does not describe these fields, so read them defensively.
 */
export class BillingRefusedError extends KrovaError {
  /** Why the request was refused. */
  declare readonly code: BillingRefusalCode;

  /** The fields the API sent beside `code`. Empty when there were none. */
  readonly details: Record<string, unknown>;

  constructor(
    message: string,
    init: {
      status: number;
      code: BillingRefusalCode;
      requestId?: string;
      body?: KrovaErrorBody;
      response?: Response;
      details?: Record<string, unknown>;
    },
  ) {
    super(message, init);
    this.name = "BillingRefusedError";
    this.details = init.details ?? {};
    Object.setPrototypeOf(this, BillingRefusedError.prototype);
  }
}

/**
 * A 403 `forbidden_cube_scoped_key`: the API key is limited to one Cube and the request is for
 * something outside that Cube (the Pool, billing and space routes among them). Use a key that
 * is not limited to a Cube for it. Still a {@link KrovaError}.
 */
export class CubeScopedKeyError extends KrovaError {
  declare readonly code: typeof CUBE_SCOPED_KEY_CODE;

  constructor(
    message: string,
    init: {
      status: number;
      code: typeof CUBE_SCOPED_KEY_CODE;
      requestId?: string;
      body?: KrovaErrorBody;
      response?: Response;
    },
  ) {
    super(message, init);
    this.name = "CubeScopedKeyError";
    Object.setPrototypeOf(this, CubeScopedKeyError.prototype);
  }
}

/**
 * Thrown by `client.cubes.delete` when the server rejects a delete with
 * `409` and `error.code = "termination_protected"`.
 *
 * The customer-facing contract is: a Cube with `terminationProtection = true`
 * cannot be deleted until the flag is turned off. The CLI and MCP surface the
 * server's message verbatim, so callers can switch on `code` rather than
 * parsing prose. `cubeId` / `changedAt` / `changedBy` are best-effort — a
 * defensive server (or an older control plane) may omit the `cube` block, in
 * which case the SDK falls back to the id the call was made with and leaves
 * the two timestamps `null`.
 */
export class TerminationProtectedError extends KrovaError {
  /** The id of the Cube the customer tried to delete. */
  readonly cubeId: string;

  /**
   * When the flag was last changed (`terminationProtectionChangedAt` on the
   * Cube row). `null` when the server's 409 body omitted it.
   */
  readonly changedAt: string | null;

  /**
   * Who last changed the flag (`terminationProtectionChangedBy` on the Cube
   * row — typically `"user:<id>"`). `null` when the server's 409 body omitted
   * it.
   */
  readonly changedBy: string | null;

  constructor(
    message: string,
    init: {
      status: number;
      code: string;
      requestId?: string;
      body?: KrovaErrorBody;
      response?: Response;
      cubeId: string;
      changedAt: string | null;
      changedBy: string | null;
    },
  ) {
    super(message, {
      status: init.status,
      code: init.code,
      ...(init.requestId ? { requestId: init.requestId } : {}),
      ...(init.body ? { body: init.body } : {}),
      ...(init.response ? { response: init.response } : {}),
    });
    this.name = "TerminationProtectedError";
    this.cubeId = init.cubeId;
    this.changedAt = init.changedAt;
    this.changedBy = init.changedBy;
    Object.setPrototypeOf(this, TerminationProtectedError.prototype);
  }
}

/**
 * Try to interpret a failing DELETE response as the v1 API's
 * termination-protected 409. Returns a {@link TerminationProtectedError} when
 * the body shape matches, `null` otherwise (the caller then falls back to a
 * plain {@link KrovaError}).
 *
 * The 409 body is published as `{ error: { code, message, cube: { … } } }`,
 * but the bundled OpenAPI spec only declares `{ error: string }` for the
 * generic `Error` schema — so the cast is best-effort and we tolerate
 * missing optional fields.
 */
export function terminationProtectedFrom(
  response: Response,
  cubeId: string,
  body: unknown,
): TerminationProtectedError | null {
  if (response.status !== 409 || body === null || typeof body !== "object") return null;
  const errBlock = (body as TerminationProtectedErrorBody).error;
  if (!errBlock || typeof errBlock !== "object") return null;
  if (errBlock.code !== "termination_protected") return null;
  const cubeBlock = errBlock.cube;
  const message =
    (typeof errBlock.message === "string" && errBlock.message) ||
    `Cube ${cubeId} has termination protection on. Turn it off before deleting.`;
  return new TerminationProtectedError(message, {
    status: 409,
    code: "termination_protected",
    requestId: response.headers.get("x-request-id") ?? undefined,
    body: { error: message },
    response,
    cubeId: typeof cubeBlock?.id === "string" ? cubeBlock.id : cubeId,
    changedAt:
      typeof cubeBlock?.terminationProtectionChangedAt === "string"
        ? cubeBlock.terminationProtectionChangedAt
        : null,
    changedBy:
      typeof cubeBlock?.terminationProtectionChangedBy === "string"
        ? cubeBlock.terminationProtectionChangedBy
        : null,
  });
}

/** Why {@link ExtendRefusedError} was thrown. */
export type ExtendRefusal = "no-deadline" | "earlier";

/**
 * `cubes.extendDeleteAfter` refused, and sent no `PATCH`: the Cube has no delete
 * deadline (extending would create one), or the new deadline would be earlier
 * than the current one (extending would shorten it). `deleteAt` is the current
 * deadline the Cube reported, if any.
 */
export class ExtendRefusedError extends Error {
  readonly reason: ExtendRefusal;
  readonly deleteAt: string | null | undefined;

  constructor(reason: ExtendRefusal, message: string, deleteAt?: string | null) {
    super(message);
    this.name = "ExtendRefusedError";
    this.reason = reason;
    this.deleteAt = deleteAt;
  }
}
