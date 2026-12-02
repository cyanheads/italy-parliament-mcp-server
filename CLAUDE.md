# Developer Protocol

**Server:** italy-parliament-mcp-server
**Version:** 0.1.0
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.25`
**Engines:** Bun ≥1.4.4, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.4.0
**Zod:** ^4.6.7

Read `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` for the framework API. See [design notes](docs/design.md) for the Parliament contracts and [project tree](docs/tree.md) for file locations. Run `bun run list-skills` to discover the project’s framework skills. Keep `CLAUDE.md` and `AGENTS.md` in sync.

## Core Rules

- Handlers validate through their Zod schemas and throw on failure. The framework classifies and renders errors. Use typed reason codes that callers can branch on.
- Use `ctx.log` for request logging and pass `ctx.signal` to service operations. Keep publisher bodies and raw SPARQL out of logs.
- Register tools in `src/index.ts`. Tool names use the `itparl_` prefix and snake_case. Files use kebab-case and the `.tool.ts` suffix.
- Keep handlers focused on MCP contracts. Domain mapping, query construction, upstream access, and cursor handling belong in `src/services/parliament/`. Use ESM imports with `.js` extensions and import from the defining module.
- Use strict input objects and JSON-Schema-serializable output schemas. Describe tool fields in terms of the values callers send or receive.
- Use `formatResult` for output parity. Text and structured content carry the same values, including empty results, source attribution, notices, and continuations.

## Parliament data

- `search-bills.tool.ts` shows the schema, service, cancellation, and formatting pattern. `get-bill.tool.ts` composes a bill’s phases and votes and declares distinct reasons for invalid selectors and cursors.
- Keep the Chamber endpoints fixed. Recognized official URLs are identifiers. Build curated query literals with `sparql-literal.ts`. Raw SELECT and ASK go through the syntax validator in `raw-query.ts`.
- Preserve the original chamber, key, labels, and associated links. Bill and question documents and debate transcripts are linked by the official records. Document contents stay with the publisher.
- Reuse the published term and identifier rules in the relevant services. Derive cross-chamber member identities from verified links. A member name alone is insufficient.
- For both-chamber searches, a partial page names the failed chamber in `notices`. Preserve the original contributor set and filters on continuation. Distinguish missing records from upstream errors.
- Test against representative Camera and Senate fixtures, including sparse records and transport failures. `tests/integration/` exercises the MCP contracts.

## Commands

| Command | Purpose |
| --- | --- |
| `bun install` | Install development dependencies |
| `bun run devcheck` | Run formatting, type, lint, packaging, security, and changelog checks |
| `bun run test` | Run Vitest contract and service tests |
| `bun run rebuild` | Clean and compile the server |
| `bun run start:stdio` / `bun run start:http` | Run a built server over the selected transport |
| `bun run tree` | Regenerate `docs/tree.md` |
| `bun run bundle` | Build the Claude Desktop MCPB bundle |
| `bun run changelog:build` | Update the changelog index from per-version entries |

Security analysis runs through the project’s CodeQL workflow. Run the build, tests, and other release gates locally.

## Publishing

Use `git-wrapup`'s "Release PR mode", mode `straight-through`, to prepare and push `release/<version>` and open the PR. Then run `release-and-publish` to fast-forward `main`, tag, and publish to npm, the MCP Registry, and GHCR. Attach the `.mcpb` bundle to the GitHub Release.

Keep these identities aligned:

| Surface | Identifier |
| --- | --- |
| npm package and plugin install arguments | `@cyanheads/italy-parliament-mcp-server` |
| `server.json` name and package `mcpName` | `io.github.cyanheads/italy-parliament-mcp-server` |
| Runtime title, plugin and bundle name, Docker image | `italy-parliament-mcp-server` |

`package.json` supplies the description for the README, plugin manifests, MCPB, Docker image, and GitHub. The registry uses the short form. The bundle uses `.mcpbignore`; add root-anchored entries for any new private or development paths. Use the packaging linter to check the manifests.

Write each release entry under `changelog/<major.minor>.x/<version>.md` with a concrete date. Follow `changelog/template.md` and regenerate `CHANGELOG.md`.
