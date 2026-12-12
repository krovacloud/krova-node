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
  return new KrovaError(
    message || response.statusText || `Request failed with status ${response.status}`,
    {
      status: response.status,
      // The header wins when present; the API itself sends the code in the body.
      code: response.headers.get("x-error-code") || bodyCode || undefined,
      requestId: response.headers.get("x-request-id") ?? undefined,
      body: flat,
      response,
    },
  );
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
