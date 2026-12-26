import { createRequire } from "node:module";

import { KrovaClient } from "@krovacloud/sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpConfig } from "./config.js";
import { SSH_KEY_TOOL_NAMES, SYNC_TOOL_NAME } from "./cube-tools.js";
import { GUEST_TOOLS } from "./guest-tools.js";
import { SANDBOX_SSH_TOOL_NAMES } from "./sandbox-tools.js";
import { runTool, TOOLS, type ToolContext } from "./tools.js";

const pkg = createRequire(import.meta.url)("../package.json") as { version: string };

/** Package identity advertised to MCP clients (version read from package.json,
 *  so it stays in lockstep with releases). */
export const SERVER_INFO = {
  name: "krova-mcp",
  version: pkg.version,
  title: "Krova Cloud",
  // MCP spec 2025-11-25 `Implementation.icons` and `websiteUrl` let clients show the logo.
  websiteUrl: "https://krova.cloud",
  icons: [
    { src: "https://krova.cloud/icon-192.png", mimeType: "image/png", sizes: ["192x192"] },
    { src: "https://krova.cloud/icon-512.png", mimeType: "image/png", sizes: ["512x512"] },
  ],
};

/**
 * Build an {@link McpServer} with every Krova Cloud tool registered against the
 * given client + config. Kept transport-agnostic so it can be wired to stdio in
 * `index.ts` (or any other transport, or a test).
 */
export function createServer(client: KrovaClient, config: McpConfig): McpServer {
  const server = new McpServer(SERVER_INFO);
  const ctx: ToolContext = {
    defaultSpaceId: config.defaultSpaceId,
    ssh: { keyFile: config.sshKeyFile, passphrase: config.sshKeyPassphrase },
    syncRoot: config.syncRoot,
    sandboxSecretEnv: config.sandboxSecretEnv,
  };

  // The exec and files API tools are opt-in, so a server built without the setting never lists them.
  for (const tool of config.execApi ? [...TOOLS, ...GUEST_TOOLS] : TOOLS) {
    // No SSH key configured: do not advertise the tools that would only answer "not set up".
    if ((SSH_KEY_TOOL_NAMES.has(tool.name) || SANDBOX_SSH_TOOL_NAMES.has(tool.name)) && !config.sshKeyFile) continue;
    // cube_sync also needs the one local folder it may use.
    if (tool.name === SYNC_TOOL_NAME && !config.syncRoot) continue;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        // Advertise behavioral hints (read-only vs. destructive) so MCP clients
        // can gate destructive calls (create_cube / delete_cube) behind human
        // confirmation — the primary guard against a prompt-injected model.
        annotations: tool.annotations,
      },
      async (args: Record<string, unknown>) => runTool(tool, client, args ?? {}, ctx),
    );
  }

  return server;
}
