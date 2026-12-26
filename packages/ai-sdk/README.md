# @krovacloud/ai-sdk

Tools for the [Vercel AI SDK](https://ai-sdk.dev) that let an agent use a [Krova Cube](https://krova.cloud) as its sandbox: run a command, read, write and list files, and delete a file, over SSH. Built on `connectCube` from [`@krovacloud/sdk/ssh`](../sdk).

## Install

```sh
npm install @krovacloud/ai-sdk @krovacloud/sdk ai zod
```

Needs Node 22 or newer, `ai` 7 and `zod` 3.25.76 or 4.1.8 or newer. The Cube must already be running, and the public half of `privateKey` must be in its `authorized_keys`.

## Use

```ts
import { KrovaClient } from "@krovacloud/sdk";
import { createKrovaSandbox } from "@krovacloud/ai-sdk";
import { generateText, isStepCount } from "ai";

const krova = new KrovaClient({ apiKey: process.env.KROVA_API_KEY! });
const sandbox = await createKrovaSandbox({ krova, spaceId, cubeId, privateKey: process.env.CUBE_SSH_KEY! });
try {
  const { text } = await generateText({
    model, // any model from your AI SDK provider
    tools: sandbox.tools,
    stopWhen: isStepCount(10),
    prompt: "Write a script that prints the first 10 primes, run it, and show the output.",
  });
  console.log(text);
} finally {
  await sandbox.close();
}
```

## Tools

| Tool | What it does |
| --- | --- |
| `krova_run` | Run a shell command. Input: `command`, optional `cwd` and `timeoutSeconds`. Returns `stdout`, `stderr`, `exitCode`, and `signal` if the command was killed. |
| `krova_read_file` | Read a text file. Binary files are reported by size, not returned. |
| `krova_write_file` | Write a text file, replacing it. Creates missing parent directories unless `createParents` is false. |
| `krova_list_files` | List a directory: name, kind, size, modified time (UTC) and mode, sorted by name. Input: optional `path` (default the home directory) and `maxEntries` (default 200, at most 1000); the result has `totalEntries` and `truncated`. |
| `krova_remove_file` | Delete one file or symlink. A directory is refused. |

Each `krova_run` call is a fresh shell, so `cd` and exported variables do not carry over. Paths are literal: `~` and `$VAR` are not expanded.

Output is capped at 32 KB each for `stdout`, `stderr` and file content. When it is cut, the text ends with `[truncated: N more bytes omitted]` and the result has `truncated: true`. Change the cap with `maxOutputBytes` (the default is exported as `DEFAULT_MAX_OUTPUT_BYTES`). Commands default to a 120 second timeout; change it with `defaultTimeoutMs`.

If you already hold a connection, skip `createKrovaSandbox`:

```ts
import { connectCube } from "@krovacloud/sdk/ssh";
import { krovaTools } from "@krovacloud/ai-sdk";

const shell = await connectCube(krova, spaceId, cubeId, { privateKey });
const tools = krovaTools({ shell, maxOutputBytes: 8192 });
```

## Without SSH

**The exec and files API is not generally available yet: it is off on krova.cloud, and no API key can be given the permission it needs. Until then these calls report that it is not available; SSH works as before.**

`createKrovaApiSandbox` returns the same tools over the exec and files API. It needs no SSH key and has nothing to close. The API must be enabled for the Cube and your API key created with permission to run commands and access files.

```ts
import { createKrovaApiSandbox } from "@krovacloud/ai-sdk";

const { tools } = createKrovaApiSandbox({ krova, spaceId, cubeId });
```

## Project sync and one-shot jobs

Two more tools, made separately because they read and write a folder on the machine that runs your code. You pick the folders; the model cannot.

```ts
import { krovaRunJobTool, krovaSyncTool } from "@krovacloud/ai-sdk";

// Copy ./my-app to /srv/app on a Cube you hold a connection to, or copy results back.
const krova_sync = krovaSyncTool({ shell, localDir: "./my-app", remotePath: "/srv/app" });

// Run a command on a new throwaway Cube: copy ./my-app, run, copy results back, delete the Cube.
const krova_run_job = krovaRunJobTool({ krova, spaceId, localDir: "./my-app", image: "ubuntu-24.04" });
```

- `krova_sync` takes `delete`, `exclude` and `pull`. It sends only files whose content changed (git-tracked and untracked files that are not ignored, never `.git` or `node_modules`), and returns exact counts with the first 100 paths. `delete` never touches `.git`, `node_modules`, excluded or git-ignored files and refuses `/` and home directories. `pull` copies the named Cube paths back (only files inside them; never anything under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc`, and what it leaves out is listed under `skipped` with a reason) and cannot be combined with `delete`.
- `krova_run_job` takes `command`, `pull`, `env` and `timeoutSeconds`, and returns `exitCode`, `stdout`, `stderr` (capped like `krova_run`), `pulled`, `cubeId`, `deleted` and `kept`, plus `pullError`, `deleteError` or `connectionLost` when something went wrong. Everything about the Cube (`image` or `snapshotId`, `vcpu`, `ramGb`, `diskGb`, `region`, `deleteAfterMinutes`, which is 120 by default and deletes the Cube even if your process dies) is an option you set. The Cube is deleted after every call; set `keep: true` to leave it. When `deleted` is false the Cube still bills until its deadline, so show that to the user. Each call makes and bills a new Cube. With a `cubeId` in the options, a paused Cube is resumed; it stays running and keeps billing after the job, because it is not paused again.

## Not covered

- Creating, starting, stopping or deleting Cubes. Use the [Krova MCP server](../mcp) or the SDK for that.
- Streaming output while a command runs. `krova_run` returns once the command exits.
- Binary files, and files larger than memory. Use `krova_run` with `tar` or `base64` for those.
- Approval prompts. The agent can run any command as the Cube's user, so give it a Cube that holds nothing you care about.
- Cubes have CPUs only. There is no GPU.

## License

MIT
