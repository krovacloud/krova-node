import type { Cube } from "./client.js";
import { KrovaError } from "./error.js";

/**
 * Queue the resume of a paused Cube. A resume that is already under way, or done, is not a failure:
 * the caller goes on to wait for `running`. Another caller's resume can also make this one's
 * refusal carry no code, or say the pool is full, so the Cube is read once before giving up. Any
 * other refusal (no room on the server, the Sandbox Pool, the plan, the balance) is thrown with its
 * code, and the Cube stays paused.
 */
export async function resumePaused(resume: () => Promise<unknown>, read: () => Promise<Cube>, cubeId: string): Promise<void> {
  try {
    await resume();
  } catch (err) {
    if (err instanceof KrovaError && (err.code === "resume_in_progress" || err.code === "not_paused")) return;
    // A failed read leaves the refusal as the error to report.
    const now = await read().catch(() => undefined);
    if (now?.state === "running" || (now?.state === "booting" && now.operation === "resuming")) return;
    // The same error object, so `code` and `instanceof BillingRefusedError` still work for the caller.
    if (err instanceof Error) {
      const code = err instanceof KrovaError && err.code !== undefined ? ` (${err.code})` : "";
      err.message = `The Cube ${cubeId} is paused and could not be resumed: ${err.message}${code}`;
    }
    throw err;
  }
}

/**
 * Why a Cube that was asked to resume will not run, or undefined while it still may. The API claims
 * the Cube (`booting`) before it answers a resume, so `paused` or `stopped` after that is final.
 */
export function resumeFailure(cubeId: string, state: string): string | undefined {
  if (state === "paused") return `The resume did not happen: the Cube ${cubeId} is paused again (its memory is kept). Try again.`;
  if (state === "stopped") {
    return `The Cube ${cubeId} ended stopped instead of resuming: its memory could not be loaded, or it was powered off. Its disk is kept.`;
  }
  return undefined;
}
