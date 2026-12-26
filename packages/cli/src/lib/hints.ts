import {
  type BillingRefusalCode,
  BillingRefusedError,
  CubeScopedKeyError,
  KrovaError,
  TerminationProtectedError,
} from "@krovacloud/sdk";

import { ENV } from "./config.js";

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Hint for an API status, or undefined when a generic hint would not help (e.g. 400, 422). */
export function hintForStatus(status: number): string | undefined {
  if (status === 401) return "Your API key was rejected. Run krova login, or check krova whoami.";
  if (status === 403) {
    return "Your key's member lacks the permission for this action. Ask a space owner to grant it.";
  }
  if (status === 404) return "Not found. Check the name or ID with the matching list command.";
  if (status === 409) return "The resource is busy or in a conflicting state. Try again in a moment.";
  if (status === 429) return "Rate limited. Wait a moment and try again.";
  if (status >= 500 && status <= 599) {
    return "Krova had a server error. Try again; if it keeps happening, contact support.";
  }
  return undefined;
}

/**
 * One line for each billing refusal (a 409 with one of the SDK's `BILLING_REFUSAL_CODES`). The
 * generic 409 hint says "busy, try again", which is wrong for all of these: retrying changes
 * nothing until the space's plan, pool or balance does.
 */
export const BILLING_HINTS: Record<BillingRefusalCode, string> = {
  no_plan: "This space has no paid plan, so nothing can be created, started or bought. Choose a plan for the space, then try again.",
  no_pool:
    "This space has a paid plan and no Sandbox Pool. Buy one with `krova pool set --vcpu <n> --disk <gb>` (sizes: `krova pool menu`), or create a monthly Cube with `--billing monthly`.",
  pool_full:
    "The Sandbox Pool has no room for this. Stop or delete a Sandbox, or raise the pool with `krova pool set`. `krova pool usage` shows what is used.",
  capacity_full: "Krova has no room to sell that right now. Try a smaller size, or try again later.",
  stopped_limit:
    "The space already holds the most stopped Sandboxes it may. Delete or start one before stopping another. `krova pool usage` shows the count.",
  insufficient_funds: "The charge was refused and nothing was charged. Add credit or update the saved card, then try again.",
  period_ended:
    "The pool's paid period has ended and is waiting to renew. Wait for the renewal, then try again; if the last renewal payment failed, add credit or update the saved card first.",
  cycle_ended:
    "The Cube's paid month has ended and is waiting to renew. Wait for the renewal, then try again; if the last renewal payment failed, add credit or update the saved card first.",
  cancel_pending: "This Cube is set to cancel at the end of its paid month. Run `krova cubes undo-cancel <cube>` first if you want to keep it.",
  cube_in_error: "The Cube is in an error state, so this cannot be done. `krova cubes get <cube>` shows why.",
};

/**
 * A hint for a `409` that is not one of the billing refusals but where "try again in a moment" is wrong: waiting changes nothing until the customer acts.
 */
export const CONFLICT_HINTS: Record<string, string> = {
  monthly_cube_no_delete:
    "A monthly Cube cannot be deleted. Run `krova cubes cancel <cube>`: it keeps running to the end of its paid month and is deleted then.",
  monthly_cube_unpaid:
    "This monthly Cube was stopped because its renewal was not paid. It starts again when the missed month is paid: add credit or update the saved card.",
  pool_in_use:
    "The space's Sandboxes and kept backups use more than that size. Stop or delete some, then try again. `krova pool usage` shows what is used.",
};

/** True when `err` (or anything in its cause chain) is a connection failure. */
export function isNetworkError(err: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (e: unknown, depth: number): boolean => {
    if (!e || typeof e !== "object" || depth > 5 || seen.has(e)) return false;
    seen.add(e);
    const { code, message, cause, errors } = e as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (typeof code === "string" && NETWORK_CODES.has(code)) return true;
    if (typeof message === "string") {
      if (message === "fetch failed") return true;
      for (const c of NETWORK_CODES) if (message.includes(c)) return true;
    }
    if (walk(cause, depth + 1)) return true;
    return Array.isArray(errors) && errors.some((x) => walk(x, depth + 1));
  };
  return walk(err, 0);
}

/**
 * True when an `SshError` is in the cause chain: the failure was on the way to a Cube over its
 * own SSH, so a DNS or connection error in it says nothing about the API. Matched by name so the
 * CLI does not load the SSH code just to print a hint.
 */
function isCubeSshError(err: unknown): boolean {
  const seen = new Set<unknown>();
  for (let e = err, depth = 0; e && typeof e === "object" && depth < 6 && !seen.has(e); depth++) {
    seen.add(e);
    if ((e as { name?: unknown }).name === "SshError") return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The one extra line the top-level error handler prints under `Error: ...`.
 *
 * - An error that carries its own `hint` string wins: it is returned as-is, so
 *   a command that already explains itself is never given a second, generic one.
 * - A `KrovaError` (the API answered) gets a hint by status. A termination
 *   protection refusal gets none: retrying cannot help and its message is exact.
 * - A failure to reach a Cube over SSH (an `SshError` in the cause chain) gets a hint about the
 *   Cube, never the base URL: the API was fine.
 * - A connection failure gets a hint naming the base URL being used.
 * - Anything else (validation, local errors) gets none.
 */
export function errorHint(err: unknown, baseUrl: string): string | undefined {
  const own = (err as { hint?: unknown } | null)?.hint;
  if (typeof own === "string" && own) return own;
  if (err instanceof TerminationProtectedError) return undefined;
  // The exec and files API explains itself, and "try again" is wrong when it is not enabled.
  if (err instanceof KrovaError && (err.code === "outcome_unknown" || err.code === "exec_unavailable" || err.code === "exec_not_enabled_for_key" || err.name.startsWith("Guest"))) {
    return undefined;
  }
  if (err instanceof BillingRefusedError) return BILLING_HINTS[err.code];
  if (err instanceof CubeScopedKeyError) {
    return "This API key is limited to one Cube. Use a key that is not limited to a Cube for the pool, billing, creating Cubes and other Cubes.";
  }
  if (err instanceof KrovaError) {
    const meta = err.body?.errorMeta;
    if (meta?.needsOwnershipRecord) {
      return `Add a TXT record named ${meta.recordHost} with the value ${meta.recordValue}, then run the command again.`;
    }
    if (err.status === 409 && err.code && CONFLICT_HINTS[err.code]) return CONFLICT_HINTS[err.code];
    return hintForStatus(err.status);
  }
  if (isCubeSshError(err) && isNetworkError(err)) {
    return "Could not reach the Cube over SSH. Check that it is running; a new Cube's host name can take a moment to appear.";
  }
  if (isNetworkError(err)) {
    return `Could not reach ${baseUrl}. Check your connection or ${ENV.baseUrl}.`;
  }
  return undefined;
}
