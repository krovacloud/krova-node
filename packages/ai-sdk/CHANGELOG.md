# Changelog

All notable changes to `@krovacloud/ai-sdk` are documented here. This project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) and the
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

## 0.3.0

### Added

The exec and files API is available on krova.cloud. It needs an API key created with the Run commands and access files permission (`exec_access`), OAuth tokens cannot use it, and the Cube must be running on a host that serves the guest gateway. Where it is not available, these calls reject with a `KrovaError` that says why; SSH works as before.

- `createKrovaApiSandbox`: the same tools as `createKrovaSandbox`, over the exec and files API instead of SSH, with an API key that has the Run commands and access files permission.

## 0.2.10

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.2.

### Fixed

- `krovaRunJobTool` with a `cubeId` resumes a paused Cube (through `runJob` in the next SDK patch) instead of waiting until it times out. The Cube stays running and keeps billing after the job: it is not paused again. A custom client needs `cubes.resume`.

## 0.2.4

Every merge to `main` publishes a patch, so this entry ships in the next patch of 0.2. No change to the tools. It is republished against the next SDK patch, which stops a `503` from repeating a call that creates a Cube or moves money, and `krovaRunJobTool` and `runJob` now send an idempotency key with their one create, so a repeat cannot make a second Cube.

## 0.2.0 to 0.2.3 (2026-12-08 to 2026-12-19)

Every merge to `main` publishes a patch, so these entries span 0.2.0 (2026-12-08) to 0.2.3 (2026-12-19).

### Security

- `krovaSyncTool` refuses a `pull` path that is absolute, goes up, or lies under `.git`, `node_modules`, `.husky`, `.vscode` or `.envrc`, before it touches the shell (it had no such check), and its schema caps `exclude` at 64 globs of 256 characters, 4096 characters in all and 8 `**` in one pattern, and `pull` at 64 paths. A pull keeps only files that are equal to or inside a path the model asked for, and the result lists the files it left out under `skipped` with a reason (`skippedCount` is the total). The tool does not offer the delete limit: the SDK default of 200 files applies, and `delete` is refused when the local folder has nothing to send.

### Added

- `krovaSyncTool({ shell, localDir, remotePath })` makes a `krova_sync` tool that copies one fixed local folder to one fixed folder on the Cube, sending only changed files, or copies result files back (`pull`). The model picks `delete`, `exclude` and `pull`; it cannot name a folder. `krovaRunJobTool({ krova, spaceId, localDir, image, ... })` makes a `krova_run_job` tool that runs a command on a new throwaway Cube with `runJob` from `@krovacloud/sdk/ssh`: it takes `command`, `pull`, `env` and `timeoutSeconds`, and returns the exit code, the output (capped like `krova_run`), the pulled paths and whether the Cube was deleted. Both need the `@krovacloud/sdk` that has `files.sync` and `runJob`.

- `krova_list_files` (`path?`, `maxEntries?`) and `krova_remove_file` (`path`). The list returns the entries with their kind, size, modification time (UTC) and mode, at most `maxEntries` (default 200, at most 1000) with `totalEntries` and `truncated`. The remove deletes one file or symlink and refuses a directory.

### Changed

- `KrovaShell.files` now has `list` and `remove`, which a `CubeShell` from `@krovacloud/sdk/ssh` already has. A hand-written object that stands in for a shell needs the two methods.

## 0.1.1

### Fixed

- 0.1.1: depends on `@krovacloud/sdk` with the `./ssh` entry; 0.1.0 pinned an sdk without it, so `import "@krovacloud/sdk/ssh"` failed on install. Use 0.1.1 or later.

## 0.1.0

### Added

- First release: Vercel AI SDK tools that let an agent run commands and read and write files in a Krova Cube over SSH.
