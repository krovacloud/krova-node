import {
  verifyKrovaWebhook,
  type VerifyFailure,
  type WebhookPayload,
} from "./verify.js";

/** Header carrying the signature: `t=<timestamp>,v1=<hex>`. */
export const SIGNATURE_HEADER = "x-krova-signature";
/**
 * Header carrying the event name. Informational metadata only: it is NOT
 * covered by the signature and is NOT returned as verified. Use the signed
 * `event` field of the verified raw JSON body for routing instead.
 */
export const EVENT_HEADER = "x-krova-event";
/**
 * Header carrying the delivery id. Informational metadata only: it is NOT
 * covered by the signature and is NOT returned as verified. Use the signed
 * `id` field of the verified raw JSON body for deduplication instead.
 */
export const DELIVERY_HEADER = "x-krova-delivery";

/** Common options for the framework helpers. */
export interface FrameworkOptions {
  /** The webhook signing secret configured in Krova Cloud. */
  secret: string;
  /**
   * Replay-tolerance window in seconds.
   * @default 300
   */
  toleranceSeconds?: number;
}

/**
 * A verified Krova Cloud webhook, attached to the request by the framework
 * helpers once the signature checks pass. Contains only the signed timestamp:
 * the `X-Krova-Event` and `X-Krova-Delivery` headers are not covered by the
 * signature, so they are never returned as verified. Read the signed `event`
 * and `id` fields of the verified raw JSON body instead.
 */
export interface KrovaWebhookContext {
  /** The signed timestamp (UNIX seconds). */
  timestamp: number;
}

type HeaderValue = string | string[] | undefined;

/**
 * Framework-agnostic core. Verifies a raw body against the provided headers
 * and returns a discriminated result you can act on from any HTTP framework
 * (Next.js Route Handlers, Fastify, plain `http`, etc.).
 *
 * `headers` may be a plain object, a `Headers` instance, or anything with a
 * `.get()` method — header names are matched case-insensitively.
 */
export function verifyKrovaRequest(args: {
  payload: WebhookPayload;
  headers: Headers | Record<string, HeaderValue> | { get(name: string): string | null };
  secret: string;
  toleranceSeconds?: number;
}): ({ valid: true } & KrovaWebhookContext) | VerifyFailure {
  const getHeader = makeHeaderGetter(args.headers);
  const signature = getHeader(SIGNATURE_HEADER);

  const result = verifyKrovaWebhook({
    payload: args.payload,
    signature: signature ?? "",
    secret: args.secret,
    ...(args.toleranceSeconds !== undefined
      ? { toleranceSeconds: args.toleranceSeconds }
      : {}),
  });

  if (!result.valid) {
    return result;
  }

  return {
    valid: true,
    timestamp: result.timestamp,
  };
}

function makeHeaderGetter(
  headers: Headers | Record<string, HeaderValue> | { get(name: string): string | null },
): (name: string) => string | undefined {
  if (typeof (headers as { get?: unknown }).get === "function") {
    const h = headers as { get(name: string): string | null };
    return (name) => h.get(name) ?? undefined;
  }
  // Plain object: build a lowercased lookup once.
  const record = headers as Record<string, HeaderValue>;
  const lower = new Map<string, HeaderValue>();
  for (const key of Object.keys(record)) {
    lower.set(key.toLowerCase(), record[key]);
  }
  return (name) => {
    const value = lower.get(name.toLowerCase());
    if (Array.isArray(value)) return value[0];
    return value ?? undefined;
  };
}

// --- Express ---------------------------------------------------------------
// Structural types so we never take a runtime dependency on `express`.

interface ExpressLikeRequest {
  body: unknown;
  headers: Record<string, HeaderValue>;
  krovaWebhook?: KrovaWebhookContext;
}

interface ExpressLikeResponse {
  status(code: number): ExpressLikeResponse;
  json(body: unknown): unknown;
}

type ExpressNext = (err?: unknown) => void;

/**
 * Express middleware that verifies the incoming Krova Cloud webhook signature.
 *
 * IMPORTANT: the raw request body is required. Mount
 * `express.raw({ type: "application/json" })` on the webhook route BEFORE this
 * middleware so `req.body` is a `Buffer` — a body already parsed by
 * `express.json()` has been re-serialized and will NOT match the signature.
 *
 * On success it attaches a {@link KrovaWebhookContext} to `req.krovaWebhook`
 * with only the signed timestamp and calls `next()`. The verified raw body is
 * then safe to parse; use its signed `event` and `id` fields for routing and
 * deduplication. On failure it responds `401` with `{ error: <reason> }` and
 * does not call `next()`.
 *
 * @example
 * import express from "express";
 * import { krovaWebhook } from "@krovacloud/webhook";
 *
 * const app = express();
 * app.post(
 *   "/webhooks/krova",
 *   express.raw({ type: "application/json" }),
 *   krovaWebhook({ secret: process.env.KROVA_WEBHOOK_SECRET! }),
 *   (req, res) => {
 *     const payload = JSON.parse(req.body.toString("utf8"));
 *     // Only req.krovaWebhook.timestamp (and the signed body) are trustworthy.
 *     // Use payload.event and payload.id, NOT the unsigned X-Krova-Event /
 *     // X-Krova-Delivery headers, for routing and deduplication.
 *     res.status(200).json({ received: true });
 *   },
 * );
 */
export function krovaWebhook(options: FrameworkOptions) {
  return function krovaWebhookMiddleware(
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next: ExpressNext,
  ): void {
    const body = req.body;
    const isRaw =
      typeof body === "string" || Buffer.isBuffer(body) || body instanceof Uint8Array;

    // A parsed object body means the route used a JSON body parser (e.g.
    // `express.json()`) instead of `express.raw()`. The signature is over the
    // exact raw bytes, so verification is impossible — fail closed, but with a
    // reason that points at the real fix rather than a misleading
    // "invalid_signature".
    if (!isRaw && typeof body === "object" && body !== null) {
      res.status(401).json({
        error: "raw_body_required",
        message:
          "The webhook route received a parsed body. Mount `express.raw({ type: \"application/json\" })` on this route (before this middleware) so the signature can be verified against the raw request bytes.",
      });
      return;
    }

    const payload: WebhookPayload = isRaw ? (body as WebhookPayload) : "";

    const result = verifyKrovaRequest({
      payload,
      headers: req.headers,
      secret: options.secret,
      ...(options.toleranceSeconds !== undefined
        ? { toleranceSeconds: options.toleranceSeconds }
        : {}),
    });

    if (!result.valid) {
      res.status(401).json({ error: result.reason });
      return;
    }

    req.krovaWebhook = {
      timestamp: result.timestamp,
    };
    next();
  };
}
