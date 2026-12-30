import { Command } from "commander";

import {
  appRefFrom,
  optionalProjectFilter,
  resolveApp,
  waitForDeployment,
} from "../lib/app-platform.js";
import { loadKrovaConfig } from "../lib/krova-config.js";
import { printJSON } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

function parsePositive(raw: unknown, flag: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const text = String(raw).trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive whole number (got "${raw}")`);
  }
  return n;
}

function parseNonNegative(raw: unknown, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative whole number (got "${raw}")`);
  }
  return n;
}

function parseSince(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const value = String(raw).trim();
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));
  if (!["15m", "1h", "6h", "24h"].includes(value) && !iso) {
    throw new Error("--since must be 15m, 1h, 6h, 24h or an ISO 8601 timestamp");
  }
  return value;
}

function parseUntil(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const value = String(raw).trim();
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));
  if (!iso) throw new Error("--until must be an ISO 8601 timestamp");
  return value;
}

export function logsCommand(): Command {
  return new Command("logs")
    .argument("[app]", "app name or ID (or use -a/--app or krova.toml app)")
    .description(
      "show a deployment's logs for an app (latest deployment by default); -f follows it until it finishes. For runtime logs of a running app use `krova apps logs`.",
    )
    .option("-a, --app <app>", "app name or ID")
    .option("--project <project>", "project the app belongs to")
    .option("--deployment <id>", "read this deployment instead of the latest one")
    .option("--tail <n>", "number of recent log lines to fetch (1 to 500, default 500)")
    .option("--after-line <n>", "return lines after this line number (poll cursor)")
    .option("--before-line <n>", "return lines before this line number (load older)")
    .option("--max-chars <n>", "character cap on the returned page (1 to 100000)")
    .option("--since <time>", "15m, 1h, 6h, 24h or an ISO 8601 timestamp")
    .option("--until <time>", "ISO 8601 timestamp")
    .option("-f, --follow", "follow the deployment's logs until it finishes")
    .option("--wait-timeout <seconds>", "stop following after this many seconds (default 900)")
    .action(async (arg: string | undefined, opts, cmd: Command) => {
      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const ref = appRefFrom(arg, opts.app, config);
      const app = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
      const tail = parsePositive(opts.tail, "--tail", 500);
      if (tail > 500) throw new Error("--tail must be at most 500");
      const afterLine = parseNonNegative(opts.afterLine, "--after-line");
      const beforeLineRaw = parseNonNegative(opts.beforeLine, "--before-line");
      const beforeLine = beforeLineRaw === undefined ? undefined : beforeLineRaw;
      if (beforeLine !== undefined && beforeLine < 1) {
        throw new Error("--before-line must be at least 1");
      }
      if ((afterLine ?? 0) > 0 && beforeLine !== undefined) {
        throw new Error("--after-line and --before-line cannot be combined");
      }
      const maxCharsRaw =
        opts.maxChars !== undefined ? parsePositive(opts.maxChars, "--max-chars", 1) : undefined;
      if (maxCharsRaw !== undefined && maxCharsRaw > 100_000) {
        throw new Error("--max-chars must be at most 100000");
      }
      const since = parseSince(opts.since);
      const until = parseUntil(opts.until);
      const baseQuery = {
        tail,
        ...(afterLine !== undefined ? { afterLine } : {}),
        ...(beforeLine !== undefined ? { beforeLine } : {}),
        ...(maxCharsRaw !== undefined ? { maxChars: maxCharsRaw } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(until !== undefined ? { until } : {}),
      };

      let deploymentId: string | undefined =
        typeof opts.deployment === "string" && opts.deployment.trim()
          ? opts.deployment.trim()
          : undefined;
      if (!deploymentId) {
        const page = await client.deployments.listForAppPage(space, app.id, { limit: 1 });
        deploymentId = page.items[0]?.id;
      }
      if (!deploymentId) {
        throw new Error(
          `no deployments for app ${app.name} yet — deploy it with \`krova deploy ${app.name}\``,
        );
      }

      if (!opts.follow) {
        const logs = await client.deployments.logs(space, deploymentId, baseQuery);
        if (rt.json) return printJSON({ appId: app.id, ...logs, deploymentId });
        for (const line of logs.lines) process.stdout.write(`${line.text}\n`);
        if (logs.truncated) {
          process.stderr.write(`(log truncated at ${tail} lines; pass --tail up to 500)\n`);
        }
        return;
      }

      const timeoutS = parsePositive(opts.waitTimeout, "--wait-timeout", 900);
      const lines: string[] = [];
      const { deployment } = await waitForDeployment(client, space, deploymentId, {
        timeoutMs: timeoutS * 1000,
        json: rt.json,
        onLog: (text) => {
          lines.push(text);
          (rt.json ? process.stderr : process.stdout).write(`${text}\n`);
        },
      });
      if (rt.json) {
        printJSON({ appId: app.id, deploymentId, deployment, lines });
        return;
      }
      process.stdout.write(`Deployment ${deploymentId} ${deployment.status}\n`);
    });
}
