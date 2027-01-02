import type { Deployment } from "@krovacloud/sdk";
import { Command } from "commander";

import { optionalProjectFilter, resolveApp } from "../lib/app-platform.js";
import { loadKrovaConfig } from "../lib/krova-config.js";
import { printJSON, printKeyValue, printTable } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { confirm, printAborted, shouldConfirm } from "../lib/safety.js";

function durationText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 1) return "<1s";
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}

function deploymentSourceText(d: Deployment): string {
  const detail = d.sourceDetail;
  if (detail) {
    if (detail.kind === "git" || detail.repository) {
      const repo = detail.repository ?? [detail.provider, detail.branch].filter(Boolean).join(":");
      const commit = detail.shortCommit ?? detail.commit;
      return ["git", repo, commit].filter(Boolean).join(" ");
    }
    if (detail.kind === "image" || detail.image) {
      return ["image", detail.image, detail.shortDigest ?? detail.digest].filter(Boolean).join(" ");
    }
    if (detail.kind === "rollback") return "rollback";
  }
  const source = d.source ?? {};
  if (source.type === "image") return ["image", source.image].filter(Boolean).join(" ");
  if (source.type === "git") {
    return [
      "git",
      source.repository ?? (source.owner && source.repo ? `${source.owner}/${source.repo}` : undefined),
      source.commit,
    ]
      .filter(Boolean)
      .join(" ");
  }
  return typeof source.type === "string" ? source.type : "—";
}

function printDeploymentError(d: Deployment): void {
  const error = d.error;
  if (error) {
    const code = error.code ?? d.errorCode ?? "";
    const title = error.title ?? error.message ?? d.errorMessage ?? "";
    process.stdout.write(`\nError: ${[code, title].filter(Boolean).join(" ")}\n`);
    if (error.body) process.stdout.write(`${error.body}\n`);
    if (error.nextStep) process.stdout.write(`Next step: ${error.nextStep.label}\n`);
    return;
  }
  if (d.errorCode || d.errorMessage) {
    process.stdout.write(`\nError: ${[d.errorCode, d.errorMessage].filter(Boolean).join(" ")}\n`);
  }
}

export function deploymentsCommand(): Command {
  const cmd = new Command("deployments").description(
    "list, inspect and cancel app-platform deployments",
  );

  cmd
    .command("list")
    .aliases(["ls"])
    .option("-a, --app <app>", "only deployments of this app")
    .option("--project <project>", "project the app belongs to")
    .option("--status <status>", "filter by status: queued, building, deploying, succeeded, failed, cancelled")
    .description("list deployments newest first (reads every page)")
    .action(async (opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      let list: Deployment[];
      if (typeof opts.app === "string" && opts.app.trim()) {
        const app = await resolveApp(client, space, opts.app.trim(), {
          ...(projectId ? { projectId } : {}),
        });
        list = await client.deployments.listForApp(space, app.id);
        if (typeof opts.status === "string" && opts.status.trim()) {
          list = list.filter((d) => d.status === opts.status.trim());
        }
      } else {
        list = await client.deployments.list(space, {
          ...(typeof opts.status === "string" && opts.status.trim()
            ? { status: opts.status.trim() }
            : {}),
        });
      }
      if (rt.json) return printJSON(list);
      if (list.length === 0) {
        process.stdout.write("No deployments found.\n");
        return;
      }
      printTable(
        ["ID", "APP", "STATUS", "PHASE", "RELEASE", "CREATED"],
        list.map((d) => [
          d.id,
          d.appName ?? d.appId,
          d.status,
          d.phase ?? "",
          d.releaseNumber !== undefined && d.releaseNumber !== null
            ? `#${d.releaseNumber}`
            : (d.release?.number !== undefined ? `#${d.release.number}` : ""),
          d.createdAt,
        ]),
      );
    });

  cmd
    .command("get")
    .argument("<deployment-id>", "the deployment ID (see `krova deployments list`)")
    .description("show one deployment: step timeline, duration, trigger, source, release and error")
    .action(async (deploymentId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const d = await client.deployments.get(space, deploymentId);
      if (rt.json) return printJSON(d);
      const pairs: Array<[string, string]> = [
        ["ID", d.id],
        ["App", `${d.appName ?? d.appId} (${d.appId})`],
        ["Status", d.status],
        ["Phase", d.phase ?? "—"],
        ["Duration", durationText(d.durationMs ?? d.timings?.durationMs)],
        ["Attempt", String(d.attempt ?? 1)],
      ];
      if (d.trigger) {
        pairs.push([
          "Trigger",
          [d.trigger.label, d.trigger.repository, d.trigger.branch, d.trigger.commit]
            .filter(Boolean)
            .join(" "),
        ]);
      }
      if (d.actor) pairs.push(["Actor", d.actor.label]);
      pairs.push(
        ["Source", deploymentSourceText(d)],
        [
          "Release",
          d.release
            ? `#${d.release.number}${d.release.shortDigest ? ` (${d.release.shortDigest})` : ""}`
            : d.releaseNumber !== undefined && d.releaseNumber !== null
              ? `#${d.releaseNumber}`
              : "—",
        ],
      );
      if (d.verify || d.verifyState) {
        const verify = d.verify && typeof d.verify === "object" ? (d.verify as Record<string, unknown>) : null;
        const state = d.verifyState ?? (verify && typeof verify.state === "string" ? verify.state : "—");
        pairs.push([
          "Verify",
          [state, d.verifyVia ?? (verify ? String(verify.via ?? "") : ""), d.verifyHostname ?? ""]
            .filter(Boolean)
            .join(" "),
        ]);
      }
      pairs.push(
        ["Created", d.createdAt],
        ["Started", d.timings?.startedAt ?? "—"],
        ["Finished", d.timings?.finishedAt ?? "—"],
      );
      if (d.rollbackOf) {
        pairs.push(["Rollback of", `${d.rollbackOf.deploymentId}${d.rollbackOf.releaseNumber !== null ? ` (#${d.rollbackOf.releaseNumber})` : ""}`]);
      }
      printKeyValue(pairs);
      if (d.steps?.length) {
        process.stdout.write("\nSteps\n");
        for (const step of d.steps) {
          process.stdout.write(`  ${step.state.padEnd(8)} ${step.label}\n`);
        }
      }
      printDeploymentError(d);
      if (d.status === "failed") process.exitCode = 1;
    });

  cmd
    .command("build-logs")
    .argument("<deployment-id>", "the deployment ID (see `krova deployments list`)")
    .option("--tail <n>", "number of recent build log lines, 1 to 500 (default 100)")
    .option("--after-line <n>", "return lines after this line number (poll cursor)")
    .description("show a deployment's build logs (numbered build output, newest last)")
    .action(async (deploymentId: string, opts, c: Command) => {
      const parse = (raw: unknown, flag: string, min: number, max: number): number => {
        const text = String(raw ?? "").trim();
        const n = Number(text);
        if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < min || n > max) {
          throw new Error(`${flag} must be a whole number from ${min} to ${max} (got "${String(raw)}")`);
        }
        return n;
      };
      const tail =
        opts.tail !== undefined ? parse(opts.tail, "--tail", 1, 500) : undefined;
      const afterLine =
        opts.afterLine !== undefined
          ? parse(opts.afterLine, "--after-line", 0, Number.MAX_SAFE_INTEGER)
          : undefined;
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const page = await client.deployments.buildLogs(space, deploymentId, {
        ...(tail !== undefined ? { tail } : {}),
        ...(afterLine !== undefined ? { afterLine } : {}),
      });
      if (rt.json) return printJSON(page);
      if (page.lines.length === 0) {
        process.stdout.write(`No build logs for deployment ${deploymentId}.\n`);
        return;
      }
      for (const line of page.lines) process.stdout.write(`${line.text}\n`);
      if (page.truncated) {
        process.stderr.write("(build log page truncated; lower --tail)\n");
      }
    });

  cmd
    .command("cancel")
    .argument("<deployment-id>", "the deployment ID (see `krova deployments list`)")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .option("-y, --yes", "skip the confirmation prompt")
    .description("cancel a queued, building or deploying deployment (the previous release keeps serving)")
    .action(async (deploymentId: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (shouldConfirm(opts)) {
        const ok = await confirm(
          `Cancel deployment ${deploymentId}? It stops and the previous release keeps serving. [y/N] `,
        );
        if (!ok) return printAborted(rt.json);
      }
      const result = await client.deployments.cancel(space, deploymentId, {
        ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
      });
      if (rt.json) return printJSON(result);
      process.stdout.write(`Deployment ${result.deploymentId} ${result.status}\n`);
    });

  return cmd;
}
