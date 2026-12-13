import { statSync } from "node:fs";

import { KrovaError } from "@krovacloud/sdk";
import { Command } from "commander";

import {
  assertHardwareImportable,
  DEFAULT_IMPORT_WAIT_TIMEOUT_S,
  type ImportState,
  imageNotListedWarning,
  printable,
  readCubeManifest,
  resolveFinishOutcome,
  retryComplete,
  uploadParts,
  waitForImport,
} from "../lib/cube-archive.js";
import { parseCubeName, parseSize } from "../lib/cube-input.js";
import { printJSON, printKeyValue } from "../lib/output.js";
import { getRuntime, makeClient, resolveSpace } from "../lib/runtime.js";
import { spinnerEnabled } from "../lib/spinner.js";
import { DEFAULT_WAIT_TIMEOUT_S, parseWaitSeconds, startWaitProgress, waitForCubeState } from "../lib/wait.js";

const MIB = 1024 * 1024;

/** A progress line on stderr for a terminal; nothing when piped or with --json. */
function startUploadProgress(json: boolean): { update: (sent: number, total: number) => void; stop: () => void } {
  if (!spinnerEnabled(json)) return { update() {}, stop() {} };
  const CLEAR = "\r\x1b[K";
  let drawn = false;
  let stopped = false;
  const clear = () => {
    if (drawn) process.stderr.write(CLEAR);
    drawn = false;
  };
  process.once("exit", clear);
  return {
    update(sent, total) {
      // A part that finishes after stop() (Ctrl-C, a failure) must not redraw over the message that followed.
      if (stopped) return;
      drawn = true;
      const pct = Math.floor((sent / total) * 100);
      process.stderr.write(`${CLEAR}Uploading: ${pct}% (${Math.floor(sent / MIB)} of ${Math.floor(total / MIB)} MB)`);
    },
    stop() {
      stopped = true;
      clear();
      process.removeListener("exit", clear);
    },
  };
}

/** `krova cubes import <file>`: turn a `.cube` backup archive into a new Cube. */
export function importCubeCmd(): Command {
  return new Command("import")
    .argument("<file>", "a .cube archive, from `krova backups download` or a backup's download link")
    .option("--name <name>", "name for the new Cube (default: the name in the archive)")
    .option("--ssh-key <key>", "SSH public key written to the new Cube's authorized_keys")
    .option("--keep-ssh-keys", "leave the image's own SSH keys alone instead of writing --ssh-key; you must already hold a key the image accepts")
    .option("--region <slug>", "region slug (see `krova regions`); 'auto' picks any region with capacity")
    .option("--vcpu <n>", "vCPUs for the new Cube (default: the archive's)")
    .option("--ram <gb>", "RAM in GB (default: the archive's)")
    .option("--disk <gb>", "disk in GB; it can only be as large as the archive's disk or larger (default: the archive's)")
    .option("--image <slug>", "OS image slug the Cube is recorded as (default: the archive's)")
    .option("--user-data <script>", "cloud-init script (default: the archive's)")
    .option("--wait", "wait until the import is finished and the Cube is running before returning")
    .option("--wait-timeout <seconds>", `with --wait, give up after this many seconds (default ${DEFAULT_IMPORT_WAIT_TIMEOUT_S})`)
    .description(
      "create a Cube from a .cube archive: reads the archive's configuration, uploads it in parts, and starts provisioning",
    )
    .action(async (file: string, opts, cmd: Command) => {
      // Everything is checked before the first request, so a typo never starts an upload.
      const manifest = readCubeManifest(file);
      let fileSize: number;
      try {
        fileSize = statSync(file).size;
      } catch (err) {
        throw new Error(`cannot read ${file} (${err instanceof Error ? err.message : String(err)})`);
      }

      let name: string;
      if (opts.name !== undefined) {
        name = parseCubeName(opts.name as string);
      } else {
        try {
          name = parseCubeName(manifest.source.cubeName);
        } catch {
          throw new Error(`the Cube name in the archive (${printable(manifest.source.cubeName)}) cannot be used as a name; pass --name <name>`);
        }
      }

      if (opts.sshKey !== undefined && opts.keepSshKeys) {
        throw new Error("--ssh-key and --keep-ssh-keys cannot be used together");
      }
      if (opts.sshKey === undefined && !opts.keepSshKeys) {
        throw new Error("pass --ssh-key <public key>, or --keep-ssh-keys to leave the image's own SSH keys alone");
      }
      const sshKey = opts.sshKey === undefined ? undefined : String(opts.sshKey).trim();
      if (sshKey !== undefined && sshKey === "") throw new Error("--ssh-key must not be empty");

      const vcpus = opts.vcpu === undefined ? manifest.config.vcpus : parseSize("--vcpu", opts.vcpu, true);
      const ramMb = opts.ram === undefined ? manifest.config.ramMb : Math.round(parseSize("--ram", opts.ram, false) * 1024);
      const diskLimitGb = opts.disk === undefined ? manifest.config.diskLimitGb : parseSize("--disk", opts.disk, true);
      if (diskLimitGb < manifest.config.diskLimitGb) {
        throw new Error(`--disk cannot be smaller than the archive's disk size (${manifest.config.diskLimitGb} GB)`);
      }
      // What `complete` would refuse after the whole upload, refused now instead.
      assertHardwareImportable(
        { vcpus, ramMb, diskLimitGb },
        { vcpu: opts.vcpu !== undefined, ram: opts.ram !== undefined, disk: opts.disk !== undefined },
      );
      const imageId = opts.image === undefined ? manifest.config.imageId : String(opts.image);
      const userData = opts.userData === undefined ? manifest.config.userData : String(opts.userData).trim() || null;
      const timeoutS =
        opts.waitTimeout === undefined ? DEFAULT_IMPORT_WAIT_TIMEOUT_S : parseWaitSeconds(opts.waitTimeout as string, "--wait-timeout");

      const rt = getRuntime(cmd);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);

      // A hint only: the list holds the built images, `complete` accepts any image the platform knows, and the
      // import brings its own root filesystem. If the list cannot be read, the hint is skipped.
      try {
        const catalog = await client.catalog.images();
        const warning = imageNotListedWarning(imageId, (catalog.images ?? []).map((i) => i.id), opts.image !== undefined);
        if (warning) process.stderr.write(`${warning}\n`);
      } catch {
        // No hint without the list.
      }

      // 1. Start the import: the API checks the plan, the credit and the storage, and answers with a presigned URL per part.
      const init = await client.imports.create(space, {
        name,
        fileSizeBytes: fileSize,
        sshKeyMode: sshKey === undefined ? "keep" : "replace",
        ...(sshKey !== undefined ? { sshPublicKey: sshKey } : {}),
        ...(opts.region ? { region: opts.region as string } : {}),
        // An override is sent only where it differs from the archive, like the dashboard.
        ...(vcpus !== manifest.config.vcpus ? { vcpusOverride: vcpus } : {}),
        ...(ramMb !== manifest.config.ramMb ? { ramMbOverride: ramMb } : {}),
        ...(diskLimitGb !== manifest.config.diskLimitGb ? { diskGbOverride: diskLimitGb } : {}),
        ...(userData ? { userData } : {}),
        expectedConfig: { vcpus: manifest.config.vcpus, ramMb: manifest.config.ramMb, diskLimitGb: manifest.config.diskLimitGb },
      });
      if (!init?.importId || !init.parts || !init.chunkSizeBytes) {
        throw new Error("the API's answer to the import request had no upload parts");
      }
      const importId = init.importId;

      // 2. Upload every part straight to the storage. If that fails, cancel the import so no half upload is left behind.
      const progress = startUploadProgress(rt.json);
      // Ctrl-C during the upload cancels the import before the CLI exits, so no half upload is left behind. It also
      // aborts the upload, so a part that finishes while the cancel is under way can never lead to `complete`.
      let interrupted = false;
      const abort = new AbortController();
      const onSigint = () => {
        interrupted = true;
        abort.abort();
        progress.stop();
        process.stderr.write(`\nInterrupted: canceling import ${importId}\n`);
        const giveUp = new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref());
        void Promise.race([client.imports.cancel(space, importId).catch(() => {}), giveUp]).finally(() => process.exit(130));
      };
      process.once("SIGINT", onSigint);
      // After Ctrl-C the handler above exits the process (code 130) once the cancel is answered; nothing else may run.
      const parkUntilExit = () => new Promise<never>(() => {});
      let parts: Awaited<ReturnType<typeof uploadParts>>;
      try {
        parts = await uploadParts({
          file,
          fileSize,
          parts: init.parts.flatMap((p) => (p.partNumber !== undefined && p.url ? [{ partNumber: p.partNumber, url: p.url }] : [])),
          chunkSizeBytes: init.chunkSizeBytes,
          onProgress: progress.update,
          signal: abort.signal,
        });
      } catch (err) {
        progress.stop();
        if (interrupted) return parkUntilExit();
        await client.imports.cancel(space, importId).catch(() => {});
        throw err;
      } finally {
        process.removeListener("SIGINT", onSigint);
      }
      progress.stop();
      if (interrupted) return parkUntilExit();

      // One look at the import, for the 409 check after `complete` and for the --wait polling.
      const readImport = async (): Promise<ImportState> => {
        const res = await client.imports.get(space, importId);
        const imp = res?.import;
        if (!imp?.id) throw new Error("the API's answer for the import had no `import`");
        return { id: imp.id, status: imp.status ?? "unknown", cubeId: imp.cubeId ?? null, error: imp.error ?? null };
      };

      // 3. Finish: the API assembles the parts, creates the Cube and queues the provisioning. When it refuses before
      // claiming the import (a 400 for the body, the size or the image, a 403 for verification or an abuse notice, a 429
      // for the mutation rate limit), the import stays `uploading`; a refusal after the claim (a 400 for a size or
      // diskGbOverride mismatch, a 403 for the plan, a 429 for the create rate, a 422 for the credit, a 502 or 503 for
      // the storage) already marks it failed. The CLI cannot tell the two apart from the answer and never runs complete
      // again by hand, and a cancel would only answer 409 for a failed import, so none is sent. A 429 or 5xx is tried
      // again, three tries in all (the client's own retries are off, so these are the only ones), and the server clears
      // the imports that are never completed.
      const completeClient = makeClient(rt.res, { maxRetries: 0 });
      let done: { cubeId?: string | null; status?: string | null } | undefined;
      try {
        done = await retryComplete(() =>
          completeClient.imports.complete(space, importId, {
            parts,
            config: { vcpus, ramMb, diskLimitGb, imageId, userData },
          }),
        );
      } catch (err) {
        // The finish step can have worked even though it did not end well: an edge timeout (502, 524) cuts off the
        // answer after the API did the work, and the retry then meets 409 because the import is no longer `uploading`.
        // So when it ends in a 409, in 429 or 5xx on every try, or in a connection error, ask the import what really
        // happened before saying anything about starting over. Any other answer (a 400, 403, 422) is a plain refusal.
        const unsure = !(err instanceof KrovaError) || err.status === 409 || err.status === 429 || err.status >= 500;
        if (unsure) {
          const ended =
            err instanceof KrovaError
              ? err.status === 409
                ? "409 (the import is no longer uploading)"
                : `HTTP ${err.status}`
              : `a connection error (${err instanceof Error ? err.message : String(err)})`;
          const outcome = await resolveFinishOutcome(importId, ended, readImport);
          if (outcome.kind === "stop") {
            if (err instanceof Error) {
              err.message += `\n${outcome.message}`;
              throw err;
            }
            throw new Error(outcome.message);
          }
          process.stderr.write(`The finish step of import ${importId} ended with ${ended}, but the import is ${outcome.status}: going on with it.\n`);
          done = { cubeId: outcome.cubeId, status: outcome.status };
        } else {
          if (err instanceof Error) {
            err.message += `\nImport ${importId} was not finished, and the CLI will not run the finish step again. To import the file, start a new \`krova cubes import\`. The CLI did not cancel import ${importId}; the server clears an import that is never completed.`;
          }
          throw err;
        }
      }
      const cubeId = done?.cubeId;
      if (!cubeId) throw new Error("the API's answer to the import had no cubeId");

      if (!opts.wait) {
        if (rt.json) return printJSON({ importId, cubeId, status: done?.status ?? "provisioning" });
        process.stdout.write(`Import ${importId} started: cube ${cubeId} is provisioning\n`);
        process.stdout.write(`Follow it with: krova imports get ${importId}  (or: krova cubes wait ${cubeId})\n`);
        return;
      }

      // 4. --wait: the import finishes first, then the Cube has to boot.
      const importProgress = startWaitProgress(importId, "complete", rt.json);
      try {
        await waitForImport({
          get: readImport,
          timeoutS,
          onPoll: importProgress.update,
        });
      } finally {
        importProgress.stop();
      }
      const cubeProgress = startWaitProgress(cubeId, "running", rt.json);
      let cube: Awaited<ReturnType<typeof client.cubes.get>>;
      try {
        cube = await waitForCubeState({
          cubeRef: cubeId,
          target: "running",
          timeoutS: DEFAULT_WAIT_TIMEOUT_S,
          get: () => client.cubes.get(space, cubeId),
          onPoll: cubeProgress.update,
        });
      } finally {
        cubeProgress.stop();
      }
      if (rt.json) return printJSON({ importId, cubeId, status: "complete", cube });
      process.stdout.write(`Cube ${cube.id} is ${cube.state} (imported as ${cube.name})\n`);
    });
}

/** `krova imports`: look at and cancel a Cube import. */
export function importsCommand(): Command {
  const cmd = new Command("imports").description("look at and cancel Cube imports (start one with `krova cubes import`)");

  cmd
    .command("get")
    .argument("<import-id>", "the import ID `krova cubes import` printed")
    .description("show an import: its status, the Cube it creates, and why it failed if it did")
    .action(async (importId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      const res = await client.imports.get(space, importId);
      const imp = res?.import;
      if (!imp) throw new Error("the API's answer for the import had no `import`");
      if (rt.json) return printJSON(imp);
      printKeyValue([
        ["ID", imp.id ?? importId],
        ["Name", imp.name ?? "-"],
        ["Status", imp.status ?? "-"],
        ["Cube", imp.cubeId ?? "-"],
        ["Error", imp.error ?? "-"],
        ["Created", imp.createdAt ?? "-"],
        ["Updated", imp.updatedAt ?? "-"],
        ["Completed", imp.completedAt ?? "-"],
      ]);
    });

  cmd
    .command("cancel")
    .argument("<import-id>", "the import ID `krova cubes import` printed")
    .description("cancel an import that is still uploading (an import that is finishing or provisioning cannot be canceled)")
    .action(async (importId: string, _opts, c: Command) => {
      const rt = getRuntime(c);
      const client = makeClient(rt.res);
      const space = await resolveSpace(rt);
      await client.imports.cancel(space, importId);
      if (rt.json) return printJSON({ id: importId, result: "canceled" });
      process.stdout.write(`Canceled import ${importId}\n`);
    });

  return cmd;
}
