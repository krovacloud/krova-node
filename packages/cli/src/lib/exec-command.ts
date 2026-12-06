// The remote command line for `krova exec --cwd/--env`, and the `--command-timeout` duration.

/**
 * The words that go to ssh after `--`. With neither `cwd` nor `env` they are returned as they
 * came, so `krova exec` behaves exactly as before. With either, the line is built by the SDK's
 * `buildCommand`, the function the MCP server uses too: `cwd` and each env value are
 * single-quoted, names are checked, and the command words (joined with spaces, as ssh does)
 * run in a group so the `cd` and `export` cover all of them.
 */
export async function buildExecRemoteCommand(
  command: string[],
  opts: { cwd?: string | undefined; env?: string[] | undefined }
): Promise<string[]> {
  const entries = opts.env ?? [];
  if (opts.cwd === undefined && entries.length === 0) return command;
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq < 1) throw new Error(`--env needs NAME=value, got ${JSON.stringify(entry)}`);
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  const { buildCommand } = await import("@krovacloud/sdk/ssh");
  try {
    return [
      buildCommand(command.join(" "), {
        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
        env,
      }),
    ];
  } catch (err) {
    if (err instanceof TypeError) throw new Error(err.message.replace(/^cwd /, "--cwd "));
    throw err;
  }
}

/**
 * `--command-timeout`: `90`, `30s`, `2m`, `1h30m`, `500ms`. Seconds when there is no unit.
 * Anything else, and zero, is an error: the global `--timeout` quietly falls back to 30 seconds,
 * and a command that is meant to stop must not silently get another limit.
 */
export function parseCommandTimeout(input: string | undefined): number | undefined {
  if (input === undefined) return undefined;
  const s = input.trim();
  const fail = (): never => {
    throw new Error(`--command-timeout must be a duration such as 90, 30s, 2m or 1h30m, got ${JSON.stringify(input)}`);
  };
  let ms = 0;
  if (/^\d+(\.\d+)?$/.test(s)) {
    ms = Number(s) * 1000;
  } else if (/^(\d+(\.\d+)?(ms|s|m|h))+$/.test(s)) {
    for (const m of s.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
      const n = Number(m[1]);
      ms += m[2] === "ms" ? n : m[2] === "s" ? n * 1000 : m[2] === "m" ? n * 60_000 : n * 3_600_000;
    }
  } else {
    fail();
  }
  if (!(ms > 0) || !Number.isFinite(ms)) fail();
  return Math.round(ms);
}
