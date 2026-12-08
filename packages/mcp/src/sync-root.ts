import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, parse, relative, sep } from "node:path";

/**
 * Which local folder a `cube_sync` call may copy from and into.
 *
 * The operator names one folder, `KROVA_SYNC_ROOT`. A model gives a path relative to it. The
 * answer is the real path of that folder, and only if it is the root itself or lies inside it
 * once every symlink has been resolved, so a link that points out of the root is refused too.
 * The model can never name a local path of its own.
 *
 * Errors name the path the caller gave, never the operator's absolute paths.
 */
export function resolveSyncDir(root: string | undefined, localPath: string): string {
  const realRoot = loadRoot(root);

  if (typeof localPath !== "string") throw new Error("localPath must be a string.");
  if (localPath.includes("\0")) throw new Error("localPath cannot contain a NUL byte.");
  // A POSIX path, a drive letter and a UNC path are all "absolute"; none is allowed.
  if (isAbsolute(localPath) || /^[A-Za-z]:/.test(localPath) || localPath.startsWith("\\")) {
    throw new Error(
      `localPath must be relative to the sync root, not an absolute path: ${JSON.stringify(localPath)}.`,
    );
  }
  // Either separator, so a `..` cannot hide behind the other one.
  const segments = localPath.split(/[\\/]/).filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) {
    throw new Error(`localPath cannot contain .. : ${JSON.stringify(localPath)}.`);
  }

  const wanted = join(realRoot, ...segments);
  let real: string;
  try {
    real = realpathSync(wanted);
  } catch {
    throw new Error(`The folder ${JSON.stringify(localPath)} does not exist under the sync root.`);
  }
  const rel = relative(realRoot, real);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `The folder ${JSON.stringify(localPath)} resolves outside the sync root (a symbolic link points out of it).`,
    );
  }
  if (!statSync(real).isDirectory()) {
    throw new Error(`${JSON.stringify(localPath)} is not a folder.`);
  }
  return real;
}

/** The real path of the root, or an error that says how to set it up. */
function loadRoot(root: string | undefined): string {
  if (!root) {
    throw new Error(
      "File sync is not set up for this MCP server. Set KROVA_SYNC_ROOT in the server's environment to the one local folder it may copy from and into, then restart the server. The folder is never a tool input.",
    );
  }
  if (!isAbsolute(root)) throw new Error("KROVA_SYNC_ROOT must be an absolute path.");
  let real: string;
  try {
    real = realpathSync(root);
    if (!statSync(real).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new Error("KROVA_SYNC_ROOT must name a folder that exists.");
  }
  if (real === parse(real).root) {
    throw new Error("KROVA_SYNC_ROOT cannot be the root of the file system. Name a project folder.");
  }
  return real;
}
