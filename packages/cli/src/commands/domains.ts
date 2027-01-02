import { Command } from "commander";

import {
  buildDomainSettings,
  type DomainSettingsOptions,
  parseOriginScheme,
  parseProxyProtocol,
  readBasicAuthPasswordFromStdin,
} from "../lib/domain-settings.js";
import { appRefFrom, optionalProjectFilter, resolveApp } from "../lib/app-platform.js";
import { loadKrovaConfig } from "../lib/krova-config.js";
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
  const cmd = new Command("domains").description("manage a Cube's or an app-platform app's custom domains");

  cmd
    .command("list")
    .argument("[cube]", "legacy Cube name or ID (omit for an app-platform app with --app)")
    .option("-a, --app <app>", "app-platform: list this app's domains")
    .option("--project <project>", "app-platform: project the app belongs to")
    .description("list a Cube's custom domains (legacy) or an app's domains (--app)")
    .action(async (cubeRef: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const appMode =
        opts.app !== undefined ||
        opts.project !== undefined ||
        cubeRef === undefined;
      if (!appMode) {
        const id = await resolveCube(client, space, cubeRef);
        const domains = await client.domains.list(space, id);
        if (rt.json) return printJSON(domains);
        printTable(
          ["ID", "DOMAIN", "PORT", "STATUS"],
          domains.map((d) => [d.id, d.domain, String(d.port ?? ""), d.status]),
        );
        return;
      }
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const ref = appRefFrom(undefined, opts.app, config);
      const app = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
      const domains = await client.appPlatform.domains.list(space, app.id);
      if (rt.json) return printJSON(domains);
      printTable(
        ["ID", "HOSTNAME", "KIND", "PRIMARY", "STATUS", "URL"],
        domains.map((d) => [
          d.id,
          d.hostname,
          d.kind,
          d.isPrimary ? "yes" : "",
          d.status,
          d.url,
        ]),
      );
    });

  addSettingsOptions(
    cmd
      .command("add")
      .argument("[cube-or-hostname]", "legacy: Cube name or ID; app-platform: hostname to attach")
      .option("--domain <domain>", "legacy: the domain name to attach (or app-platform hostname)")
      .option("--port <n>", "legacy: the in-Cube port to route to; app-platform: optional app port")
      .option("-a, --app <app>", "app-platform: attach the hostname to this app")
      .option("--project <project>", "app-platform: project the app belongs to"),
  )
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description(
      "attach a custom domain: legacy `add <cube> --domain <host> --port <n>`, or app-platform `add <hostname> --app <app>` (a single CNAME record is printed)",
    )
    .action(async (cubeOrHostname: string | undefined, opts, c: Command) => {
      const appMode =
        opts.app !== undefined || opts.project !== undefined || opts.domain === undefined;
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      if (!appMode) {
        if (!cubeOrHostname) throw new Error("legacy domains add needs <cube> (or use --app for an app-platform app)");
        if (!opts.domain) throw new Error("--domain is required for a legacy Cube domain");
        // Every value is checked before the first request.
        const port = Number(opts.port);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) {
          throw new Error(`--port must be a valid port (got "${opts.port}").`);
        }
        const settings = await settingsFromFlags(opts);
        const id = await resolveCube(client, space, cubeOrHostname);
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
          `\nAfter publishing them: krova domains records ${cubeOrHostname} ${domain.id}\n`,
        );
        return;
      }

      const hostname = (cubeOrHostname ?? opts.domain ?? "").trim();
      if (!hostname) {
        throw new Error("pass the hostname to attach: `krova domains add <hostname> --app <app>`");
      }
      const port =
        opts.port !== undefined && opts.port !== null ? Number(opts.port) : undefined;
      if (port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
        throw new Error(`--port must be a valid port (got "${opts.port}").`);
      }
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const ref = appRefFrom(undefined, opts.app, config);
      const app = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
      const result = await client.appPlatform.domains.add(
        space,
        app.id,
        { hostname, ...(port !== undefined ? { port } : {}) },
        opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : undefined,
      );
      if (rt.json) return printJSON(result);
      process.stdout.write(
        `Attached ${result.domain.hostname} (${result.domain.id}) to ${app.name} — status ${result.domain.status}\n`,
      );
      const records = result.records ?? result.domain.records;
      process.stdout.write("\nDNS record to publish:\n");
      if (records && records.length > 0) {
        for (const record of records) {
          process.stdout.write(`  ${record.type.padEnd(5)} ${record.name}  ->  ${record.value}\n`);
        }
      } else {
        process.stdout.write(
          `  CNAME ${result.domain.hostname}  ->  cube.krova.cloud\n`,
        );
      }
      process.stdout.write(
        `\nOne routing CNAME is enough — no TXT record is needed. Check status with: krova domains list --app ${app.name}\n`,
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
    .argument("[cube-or-domain]", "legacy: Cube name or ID; app-platform: the domain hostname or ID")
    .argument("[domain-id]", "legacy: the domain mapping ID (see `krova domains list`)")
    .option("-a, --app <app>", "app-platform: the app the domain belongs to")
    .option("--project <project>", "app-platform: project the app belongs to")
    .description("show the DNS records a domain needs, and whether they resolve yet (legacy `records <cube> <domain-id>` or `records <hostname> --app <app>`)")
    .action(async (cubeOrDomain: string | undefined, mappingId: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const appMode = opts.app !== undefined || opts.project !== undefined;
      if (appMode) {
        const wanted = (cubeOrDomain ?? "").trim();
        if (!wanted) {
          throw new Error("pass the domain hostname or ID: `krova domains records <domain> --app <app>`");
        }
        const config = loadKrovaConfig()?.config ?? {};
        const projectId = await optionalProjectFilter(client, space, opts.project, config);
        const ref = appRefFrom(undefined, opts.app, config);
        const app = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
        const domains = await client.appPlatform.domains.list(space, app.id);
        const domain = domains.find(
          (d) => d.id === wanted || d.hostname.toLowerCase() === wanted.toLowerCase(),
        );
        if (!domain) {
          throw new Error(`no domain "${wanted}" on app ${app.name} (see \`krova domains list --app ${app.name}\`)`);
        }
        const active = domain.status === "active";
        const records = [
          {
            id: "routing",
            type: "CNAME",
            name: domain.hostname,
            value: "cube.krova.cloud",
            purpose: "routing",
            satisfied: active,
            state: active ? "found" : "unknown",
            detail: domain.status,
          },
        ];
        const out = {
          domainId: domain.id,
          hostname: domain.hostname,
          records,
          verified: active,
          lastCheckedAt: null,
          tls: { state: active ? "active" : "pending", expiresAt: null },
        };
        if (rt.json) return printJSON(out);
        process.stdout.write(`${domain.hostname} — status ${domain.status}\n`);
        printRecords(
          records.map((r) => ({ ...r, host: r.name, mustBeGrey: false, detail: r.state === "found" ? undefined : r.detail })),
          true,
        );
        if (!active) {
          process.stdout.write(
            `\nAfter publishing it, re-check with: krova domains verify ${domain.hostname} --app ${app.name}\n`,
          );
        }
        return;
      }
      if (!cubeOrDomain || !mappingId) {
        throw new Error("legacy domains records needs <cube> and <domain-id> (or use --app for an app-platform app)");
      }
      const id = await resolveCube(client, space, cubeOrDomain);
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
    .command("verify")
    .argument("<domain>", "domain hostname or ID (see `krova domains list --app <app>`)")
    .option("-a, --app <app>", "app-platform: the app the domain belongs to")
    .option("--project <project>", "app-platform: project the app belongs to")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("app-platform: re-check a custom domain's DNS and route")
    .action(async (wanted: string, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const ref = appRefFrom(undefined, opts.app, config);
      const app = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
      const domains = await client.appPlatform.domains.list(space, app.id);
      const domain = domains.find(
        (d) =>
          d.id === wanted.trim() || d.hostname.toLowerCase() === wanted.trim().toLowerCase(),
      );
      if (!domain) {
        throw new Error(`no domain "${wanted}" on app ${app.name} (see \`krova domains list --app ${app.name}\`)`);
      }
      if (domain.kind === "default") {
        throw new Error(`the default domain ${domain.hostname} does not need verification`);
      }
      const result = await client.appPlatform.domains.verify(space, app.id, domain.id, {
        ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
      });
      if (rt.json) return printJSON(result);
      process.stdout.write(`Verification queued for ${domain.hostname} (status ${result.status})\n`);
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
    .aliases(["remove"])
    .argument("[cube-or-domain]", "legacy: Cube name or ID; app-platform: domain hostname or ID")
    .argument("[domain-id]", "legacy: the domain mapping ID; app-platform: domain ID (optional)")
    .option("-a, --app <app>", "app-platform: the app the domain belongs to")
    .option("--project <project>", "app-platform: project the app belongs to")
    .option("--idempotency-key <key>", "idempotency key (24h dedupe)")
    .description("detach a custom domain from a Cube (legacy) or from an app (--app)")
    .action(async (cubeOrDomain: string | undefined, domainId: string | undefined, opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const appMode =
        opts.app !== undefined || opts.project !== undefined || domainId === undefined;
      if (!appMode) {
        if (!cubeOrDomain || !domainId) throw new Error("legacy domains rm needs <cube> <domain-id>");
        const id = await resolveCube(client, space, cubeOrDomain);
        await client.domains.delete(space, id, domainId);
        if (rt.json) return printJSON({ id: domainId, result: "detached" });
        process.stdout.write(`Detached domain ${domainId}\n`);
        return;
      }
      const wanted = (cubeOrDomain ?? "").trim();
      if (!wanted) {
        throw new Error("pass the domain hostname or ID: `krova domains rm <hostname> --app <app>`");
      }
      const config = loadKrovaConfig()?.config ?? {};
      const projectId = await optionalProjectFilter(client, space, opts.project, config);
      const ref = appRefFrom(undefined, opts.app, config);
      const app = await resolveApp(client, space, ref, { ...(projectId ? { projectId } : {}) });
      const domains = await client.appPlatform.domains.list(space, app.id);
      const domain = domains.find(
        (d) => d.id === wanted || d.hostname.toLowerCase() === wanted.toLowerCase(),
      );
      if (!domain) {
        throw new Error(`no domain "${wanted}" on app ${app.name} (see \`krova domains list --app ${app.name}\`)`);
      }
      if (domain.kind === "default") {
        throw new Error(`the default URL ${domain.hostname} cannot be detached — it belongs to the app`);
      }
      const result = await client.appPlatform.domains.delete(space, app.id, domain.id, {
        ...(opts.idempotencyKey ? { idempotencyKey: String(opts.idempotencyKey) } : {}),
      });
      if (rt.json) return printJSON(result);
      process.stdout.write(`Detached ${domain.hostname} from ${app.name}\n`);
    });

  return cmd;
}
