import { GuestRunTimeoutError } from "@krovacloud/sdk";
import { z } from "zod";
import { cubeIdField, defineTool, pathField, spaceIdField, spaceOf, UNTRUSTED } from "./cube-tools.js";
import type { ToolDef } from "./tools.js";

/**
 * The tools that act inside a Cube through the exec and files API: `KrovaClient.guest()`, the
 * function `krova exec --api` uses. They need no SSH key. They are not part of `TOOLS`:
 * `createServer` adds them only when `KROVA_EXEC_API` is on, and the `cube_*` SSH tools are
 * unchanged.
 */

const MAX_COMMAND = 128 * 1024;
const OUTPUT_BYTES = 32 * 1024;
const MAX_WRITE_BYTES = 1024 * 1024;
const DEFAULT_READ_BYTES = 64 * 1024;
const MAX_READ_BYTES = 1024 * 1024;
const DEFAULT_LIST_ENTRIES = 200;
const MAX_LIST_ENTRIES = 1000;
const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 3600;

const NEEDS =
  "Uses the Krova exec and files API, not SSH: it works only for a running Cube on a host that serves the guest gateway, and when the server's API key was created with the Run commands and access files permission. If it says the API is not available, use SSH.";

export const GUEST_TOOLS: ToolDef[] = [
  defineTool({
    name: "api_run_command",
    title: "Run a Command on a Cube (API)",
    description: `Run a command on a Cube as its login user and return its exit code, stdout and stderr. \`command\` is a shell line; \`argv\` passes exact arguments with no shell parsing, the safe form for untrusted text. Send exactly one of the two. Each call is a fresh process, so pass cwd. Output keeps the first 32 KiB of each stream. A command past timeoutSeconds (default ${DEFAULT_TIMEOUT_SECONDS}) is killed. ${NEEDS} ${UNTRUSTED}`,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      ...spaceIdField,
      ...cubeIdField,
      command: z.string().min(1).max(MAX_COMMAND).optional().describe("A shell line. Send this or argv."),
      argv: z.array(z.string().max(MAX_COMMAND)).min(1).max(1024).optional().describe("The program and its arguments. Send this or command."),
      cwd: z.string().min(1).max(4096).optional().describe("Directory to run in. Default: the login directory."),
      env: z.record(z.string(), z.string().max(8192)).optional().describe("Environment variables for this command."),
      timeoutSeconds: z.number().int().min(1).max(MAX_TIMEOUT_SECONDS).optional().describe(`Kill the command after this many seconds. Default ${DEFAULT_TIMEOUT_SECONDS}.`),
    },
    handler: async (client, args, ctx) => {
      if ((args.command === undefined) === (args.argv === undefined)) {
        throw new Error("Send exactly one of command and argv.");
      }
      const guest = client.guest(spaceOf(args.spaceId, ctx), args.cubeId);
      try {
        const r = await guest.run((args.command ?? args.argv) as string | string[], {
          ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          ...(args.env === undefined ? {} : { env: args.env }),
          timeoutMs: (args.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
          keepOutputBytes: OUTPUT_BYTES,
        });
        return { ...r, timedOut: false };
      } catch (err) {
        if (!(err instanceof GuestRunTimeoutError)) throw err;
        return { id: err.processId, exitCode: null, stdout: err.stdout, stderr: err.stderr, timedOut: true };
      }
    },
  }),

  defineTool({
    name: "api_read_file",
    title: "Read a File on a Cube (API)",
    description: `Read a text file on a Cube as UTF-8, up to maxBytes (default ${DEFAULT_READ_BYTES}). A file with a NUL byte is reported as binary and not returned. ${NEEDS} ${UNTRUSTED}`,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      ...spaceIdField,
      ...cubeIdField,
      path: pathField,
      maxBytes: z.number().int().min(1).max(MAX_READ_BYTES).optional().describe(`Read at most this many bytes. Default ${DEFAULT_READ_BYTES}.`),
    },
    handler: async (client, args, ctx) => {
      const { files } = client.guest(spaceOf(args.spaceId, ctx), args.cubeId);
      const info = await files.stat(args.path);
      if (info.kind !== "file") throw new Error(`${args.path} is not a regular file.`);
      const data = await files.read(args.path, { maxBytes: args.maxBytes ?? DEFAULT_READ_BYTES });
      const binary = data.subarray(0, 8192).includes(0);
      return {
        path: args.path,
        sizeBytes: info.sizeBytes,
        binary,
        truncated: !binary && info.sizeBytes > data.length,
        ...(binary ? {} : { content: Buffer.from(data).toString("utf8") }),
      };
    },
  }),

  defineTool({
    name: "api_write_file",
    title: "Write a File on a Cube (API)",
    description: `Write a UTF-8 text file on a Cube (at most ${MAX_WRITE_BYTES} bytes), replacing it if it exists. Missing parent directories are created unless createParents is false. ${NEEDS}`,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      ...spaceIdField,
      ...cubeIdField,
      path: pathField,
      content: z.string().max(MAX_WRITE_BYTES).describe("The whole new content of the file."),
      createParents: z.boolean().optional().describe("Create missing parent directories. Default true."),
    },
    handler: async (client, args, ctx) => {
      const bytesWritten = Buffer.byteLength(args.content, "utf8");
      if (bytesWritten > MAX_WRITE_BYTES) throw new Error(`content is ${bytesWritten} bytes; the limit is ${MAX_WRITE_BYTES}.`);
      const { files } = client.guest(spaceOf(args.spaceId, ctx), args.cubeId);
      await files.write(args.path, args.content, { createParents: args.createParents ?? true });
      return { path: args.path, bytesWritten };
    },
  }),

  defineTool({
    name: "api_list_files",
    title: "List a Directory on a Cube (API)",
    description: `List a directory on a Cube: name, kind, size, modification time and permission bits, sorted by name, at most maxEntries (default ${DEFAULT_LIST_ENTRIES}). ${NEEDS} ${UNTRUSTED}`,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      ...spaceIdField,
      ...cubeIdField,
      path: pathField.optional().describe("The directory. Default: the login directory."),
      maxEntries: z.number().int().min(1).max(MAX_LIST_ENTRIES).optional().describe(`Default ${DEFAULT_LIST_ENTRIES}.`),
    },
    handler: async (client, args, ctx) => {
      const path = args.path ?? ".";
      const max = args.maxEntries ?? DEFAULT_LIST_ENTRIES;
      // One more than asked for says whether the list was cut.
      const all = await client.guest(spaceOf(args.spaceId, ctx), args.cubeId).files.list(path, { maxEntries: max + 1 });
      return { path, entries: all.slice(0, max), truncated: all.length > max };
    },
  }),

  defineTool({
    name: "api_remove_file",
    title: "Remove a File on a Cube (API)",
    description: `Delete one file or symlink on a Cube. A directory is refused. Deleting cannot be undone. ${NEEDS}`,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: { ...spaceIdField, ...cubeIdField, path: pathField },
    handler: async (client, args, ctx) => {
      await client.guest(spaceOf(args.spaceId, ctx), args.cubeId).files.remove(args.path);
      return { path: args.path, removed: true };
    },
  }),
];
