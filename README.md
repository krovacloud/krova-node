# krova-node

[![krova-node MCP server](https://glama.ai/mcp/servers/krovacloud/krova-node/badges/card.svg)](https://glama.ai/mcp/servers/krovacloud/krova-node)

The single home for the [Krova Cloud](https://krova.cloud) **JavaScript / TypeScript** packages — SDK,
CLI, MCP server, webhook verifier, and the n8n node. A pnpm-workspace monorepo:
the CLI/MCP consume the SDK via `workspace:*`, so everything stays in sync and a
cross-package change is one PR.

| Package | npm | What it is |
| --- | --- | --- |
| [`packages/sdk`](packages/sdk) | [`@krovacloud/sdk`](https://www.npmjs.com/package/@krovacloud/sdk) | Typed TypeScript SDK for the Krova Cloud API |
| [`packages/cli`](packages/cli) | [`@krovacloud/cli`](https://www.npmjs.com/package/@krovacloud/cli) | The `krova` CLI (pure Node — built on the SDK) |
| [`packages/mcp`](packages/mcp) | [`@krovacloud/mcp`](https://www.npmjs.com/package/@krovacloud/mcp) | MCP server for Claude/Cursor/etc. |
| [`packages/webhook`](packages/webhook) | [`@krovacloud/webhook`](https://www.npmjs.com/package/@krovacloud/webhook) | Outbound-webhook signature verification |
| [`packages/ai-sdk`](packages/ai-sdk) | [`@krovacloud/ai-sdk`](https://www.npmjs.com/package/@krovacloud/ai-sdk) | Vercel AI SDK tools that give an agent a Krova Cube as its sandbox |
| [`packages/n8n-node`](packages/n8n-node) | [`n8n-nodes-krova`](https://www.npmjs.com/package/n8n-nodes-krova) | n8n community node |

## Agent skill

[`skills/krova`](skills/krova/SKILL.md) is an [Agent Skill](https://agentskills.io/specification) that teaches an agent to use Krova Cubes as sandboxes through the MCP server: launching a Cube for a task, running commands over SSH, snapshotting before a risky change, cleaning up, and keeping an eye on cost. Install it with `npx skills add krovacloud/krova-node`, or copy the folder into `.claude/skills/`.

## Develop

```sh
pnpm install
pnpm -r build             # topological — the SDK builds before its consumers
pnpm -r typecheck
pnpm lint
pnpm check:openapi-drift  # compare the SDK's OpenAPI snapshot with the live API
pnpm check:krova-spec-drift  # compare the packaged krova.yaml schema with the published one
```

## Releasing (automatic, no manual version bumps)

Every push to `main` runs [`scripts/release.mjs`](scripts/release.mjs): for each
package that **changed since its last release tag**, it patch-increments the
latest version on npm, publishes it (with provenance), and records a
`<name>@<version>` git tag + GitHub release. Unchanged packages are skipped.
An explicit higher version in a package's `package.json` is honored as-is.

Publishing uses npm **trusted publishing (OIDC)** — the release workflow has
`id-token: write` and runs `pnpm publish --provenance`, so **no `NPM_TOKEN`** (or
any long-lived npm token) is required. See "How releases work" in
[CONTRIBUTING.md](./CONTRIBUTING.md).
