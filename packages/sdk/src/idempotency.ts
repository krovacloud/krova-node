/** The longest `Idempotency-Key` the API honors. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/**
 * The request `params` that carry an `idempotencyKey` as the `Idempotency-Key` header, or nothing
 * when no key was given.
 *
 * The API ignores a key that is empty or longer than 255 characters (after trimming) without an
 * error: the action then runs with no dedupe, and a retry would run it twice. So a key outside
 * 1 to 255 characters throws a `TypeError` here, before any request is made.
 */
export function idempotencyParams(opts?: {
  idempotencyKey?: string;
}): { header: { "Idempotency-Key": string } } | Record<string, never> {
  const key = opts?.idempotencyKey;
  if (key === undefined) return {};
  if (typeof key !== "string") {
    throw new TypeError("idempotencyKey must be a string of 1 to 255 characters.");
  }
  const length = key.trim().length;
  if (length < 1 || length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new TypeError(
      `idempotencyKey must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters (got ${length}): the API ignores any other key and the action would run with no dedupe.`,
    );
  }
  return { header: { "Idempotency-Key": key } };
}
