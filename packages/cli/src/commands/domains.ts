import { Command } from "commander";

import {
  buildDomainSettings,
  type DomainSettingsOptions,
  parseOriginScheme,
  parseProxyProtocol,
  readBasicAuthPasswordFromStdin,
} from "../lib/domain-settings.js";
import { printJSON, printTable } from "../lib/output.js";
import { resolveCube } from "../lib/resolve.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";

// Moved to lib/domain-settings.ts with the rest of the settings; re-exported so
// the names that were exported from here keep working.
export { parseOriginScheme, parseProxyProtocol };

/** Collects a repeatable option's raw values, in the order given. */
function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/** Add every per-domain setting flag to `add` and `update`, so the two cannot drift apart. */
function addSettingsOptions(cmd: Command): Command {
  return cmd
    .option("--origin-scheme <scheme>", "transport the edge uses to reach the Cube: http (default) or https when the Cube terminates TLS itself")
    .option("--proxy-protocol <version>", "send a PROXY protocol header (v1 or v2) naming the visitor on each connection to the Cube; your app must accept it on this port. v1, v2 or off (off by default)")
    .option("--confirm-mixed-proxy-protocol", "save even though other domains on the same Cube port use a different PROXY protocol setting")
    .option("--security-headers <mode>", "enforced (default): the edge sets the platform security headers; app_managed: your app's own headers pass through")
    .option("--response-header-timeout <seconds>", "how long the app may take to send response headers, 10 to 3600 (default 300)")
    .option("--max-body-mb <n|off>", "largest request body in MB, 1 to 10240, or off for no limit (default off)")
    .option("--compression", "compress responses at the edge (gzip or zstd)")
    .option("--no-compression", "do not compress responses at the edge (the default)")
    .option("--allow-ip <ip-or-cidr>", "only these visitor IPs or CIDRs may reach the app, repeatable (up to 50). Replaces the list", collect)
    .option("--deny-ip <ip-or-cidr>", "block these visitor IPs or CIDRs with a 403, repeatable (up to 50). Replaces the list", collect)
    .option("--clear-allow-ips", "remove the allow list, so every visitor may reach the app")
    .option("--clear-deny-ips", "remove the deny list")
    .option("--basic-auth-user <user|off>", "protect the domain with HTTP Basic Auth as this user (needs --basic-auth-password-stdin), or off to remove it")
    .option("--basic-auth-password-stdin", "read the Basic Auth password from stdin (never taken as an argument)")
    .option("--cors <json|@file|off>", 'CORS policy as JSON like {"allowedOrigins":["https://app.example.com"]}, a @file holding it, or off')
    .option("--response-headers <json|@file|off>", 'rewrite response headers: JSON like {"set":{"X-Env":"prod"},"remove":["Server"]}, a @file, or off')
    .option("--request-headers <json|@file|off>", 'rewrite request headers sent to the Cube: JSON like {"set":{"X-Env":"prod"},"remove":["Cookie"]}, a @file, or off');
}

/** The settings given on the command line, with the Basic Auth password read from stdin when asked for. */
async function settingsFromFlags(opts: Record<string, unknown>): Promise<Record<string, unknown>> {
  const given: DomainSettingsOptions = { ...(opts as DomainSettingsOptions) };
  if (opts.basicAuthPasswordStdin) given.basicAuthPassword = await readBasicAuthPasswordFromStdin();
  return buildDomainSettings(given);
}

type PrintableRecord = {
  type: string;
  host: string;
  value: string;
  note?: string | null;
  mustBeGrey?: boolean;
  state?: string;
  detail?: string;
};

/** How each live state reads on a terminal. */
const STATE_LABEL: Record<string, string> = {
  found: "found",
  // ⛔ NOT "failed". Before you publish a record, absent is the expected state.
  missing: "not added yet",
  mismatch: "needs a change",
  // ⛔ OUR lookup failed. Never phrased as the user's mistake.
  unknown: "couldn't check",
};

/**
 * Print the DNS records a domain needs.
 *
 * Both the host AND the value, because a record cannot be created from the
 * value alone — which is what made the old guidance impossible to act on.
 */
function printRecords(records: PrintableRecord[], withState = false): void {
  if (records.length === 0) return;
  process.stdout.write("\nDNS records to publish:\n");
  for (const r of records) {
    const state = withState && r.state ? `  [${STATE_LABEL[r.state] ?? r.state}]` : "";
    process.stdout.write(`\n  ${r.type.padEnd(5)} ${r.host}${state}\n`);
    process.stdout.write(`        -> ${r.value}\n`);
    if (r.mustBeGrey) {
      // The single most common wildcard failure: proxied, so the CA sees
      // Cloudflare's addresses instead of the record.
      process.stdout.write("        On Cloudflare: DNS only (grey cloud)\n");
    }
    if (withState && r.detail && r.state !== "found") {
      process.stdout.write(`        ${r.detail}\n`);
    }
  }
}

/** `krova domains` — manage a Cube's custom domains. */
export function domainsCommand(): Command {
  const cmd = new Command("domains").description("manage a Cube's custom domains");

  cmd
    .command("list")
    .argument("<cube>", "cube name or ID")
    .description("list the custom domains attached to a Cube")
    .action(async (cubeRef: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const domains = await client.domains.list(space, id);
      if (rt.json) return printJSON(domains);
      printTable(
        ["ID", "DOMAIN", "PORT", "STATUS"],
        domains.map((d) => [d.id, d.domain, String(d.port ?? ""), d.status]),
      );
    });

  addSettingsOptions(
    cmd
      .command("add")
      .argument("<cube>", "cube name or ID")
      .requiredOption("--domain <domain>", "the domain name to attach")
      .requiredOption("--port <n>", "the in-Cube port to route to"),
  )
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("attach a custom domain to a Cube, with any of its settings (the same ones `domains update` takes)")
    .action(async (cubeRef: string, opts, c: Command) => {
      // Every value is checked before the first request.
      const port = Number(opts.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new Error(`--port must be a valid port (got "${opts.port}").`);
      }
      const settings = await settingsFromFlags(opts);
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const { domain, records } = await client.domains.create(
        space,
        id,
        { domain: opts.domain, port, ...settings },
        opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey as string } : undefined,
      );
      if (rt.json) return printJSON({ domain, records });
      process.stdout.write(`Attached ${domain.domain} (${domain.id}) — status ${domain.status}\n`);
      // ⛔ Print the records. Attaching a domain does nothing until they exist,
      // and before this the CLI sent people away to find out what to publish —
      // for a wildcard, two of the three records were not discoverable from
      // anything the CLI printed.
      printRecords(records);
      process.stdout.write(
        `\nAfter publishing them: krova domains records ${cubeRef} ${domain.id}\n`,
      );
    });

  addSettingsOptions(
    cmd
      .command("update")
      .argument("<cube>", "cube name or ID")
      .argument("<domain-id>", "the domain mapping ID (see `krova domains list`)"),
  )
    .description("change a domain's settings in one request; only the flags you pass change, the rest stay as they are")
    .action(async (cubeRef: string, mappingId: string, opts, c: Command) => {
      const settings = await settingsFromFlags(opts);
      if (Object.keys(settings).length === 0) {
        throw new Error("nothing to update: pass at least one setting flag (see `krova domains update --help`)");
      }
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const domain = await client.domains.update(space, id, mappingId, settings);
      if (rt.json) return printJSON(domain);
      process.stdout.write(`Updated ${domain.domain} (${domain.id})\n`);
    });

  cmd
    .command("records")
    .argument("<cube>", "cube name or ID")
    .argument("<domain-id>", "the domain mapping ID (see `krova domains list`)")
    .description("show the DNS records a domain needs, and whether they resolve yet")
    .action(async (cubeRef: string, mappingId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const out = await client.domains.records(space, id, mappingId);
      if (rt.json) return printJSON(out);
      process.stdout.write(
        `${out.domain} — ${out.summary.found} of ${out.summary.total} records found\n`,
      );
      printRecords(out.records, true);
      if (!out.summary.complete) {
        process.stdout.write("\nDNS changes can take a few minutes to spread.\n");
      }
    });

  cmd
    .command("set-origin")
    .argument("<cube>", "cube name or ID")
    .argument("<domain-id>", "the domain mapping ID (see `krova domains list`)")
    .argument("<scheme>", "http or https")
    .description("set the transport the edge uses to reach the Cube")
    .action(async (cubeRef: string, mappingId: string, scheme: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const originScheme = parseOriginScheme(scheme);
      if (!originScheme) {
        throw new Error(`scheme must be "http" or "https" (got "${scheme}").`);
      }
      const domain = await client.domains.update(space, id, mappingId, { originScheme });
      if (rt.json) return printJSON(domain);
      process.stdout.write(`${domain.domain} now reached over ${originScheme}\n`);
    });

  cmd
    .command("set-proxy-protocol")
    .argument("<cube>", "cube name or ID")
    .argument("<domain-id>", "the domain mapping ID (see `krova domains list`)")
    .argument("<version>", "v1, v2 or off")
    .option("--confirm-mixed-proxy-protocol", "save even though other domains on the same Cube port use a different setting")
    .description("send a PROXY protocol header naming the visitor on each connection to the Cube, or stop")
    .action(async (cubeRef: string, mappingId: string, version: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      const proxyProtocol = parseProxyProtocol(version);
      if (proxyProtocol === undefined) {
        throw new Error(`version must be "v1", "v2" or "off" (got "${version}").`);
      }
      const domain = await client.domains.update(space, id, mappingId, {
        proxyProtocol,
        ...(opts.confirmMixedProxyProtocol ? { confirmMixedProxyProtocol: true } : {}),
      });
      if (rt.json) return printJSON(domain);
      process.stdout.write(
        proxyProtocol
          ? `${domain.domain} now sends a PROXY protocol ${proxyProtocol} header to the Cube\n`
          : `${domain.domain} no longer sends a PROXY protocol header\n`,
      );
    });

  cmd
    .command("rm")
    .argument("<cube>", "cube name or ID")
    .argument("<domain-id>", "the domain mapping ID (see `krova domains list`)")
    .description("detach a custom domain from a Cube")
    .action(async (cubeRef: string, mappingId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const id = await resolveCube(client, space, cubeRef);
      await client.domains.delete(space, id, mappingId);
      if (rt.json) return printJSON({ id: mappingId, result: "detached" });
      process.stdout.write(`Detached domain ${mappingId}\n`);
    });

  return cmd;
}
