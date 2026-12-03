# Developer Protocol

**Server:** @cyanheads/italy-parliament-mcp-server
**Version:** 0.2.0
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.26`
**Engines:** Bun ≥1.4.4, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.4.0
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

[`docs/design.md`](docs/design.md) holds the Parliament data contracts (sources, coverage, wire conventions, failure reasons) and [`docs/tree.md`](docs/tree.md) the file layout. `CLAUDE.md` and `AGENTS.md` are identical copies: edit both.

---

## What's Next?

When the user asks what's next or needs direction, suggest options based on the current project state. Common next steps:

1. **Re-run the `setup` skill** — ensures CLAUDE.md, skills, structure, and metadata are populated and up to date with the current codebase
2. **Run the `design-mcp-server` skill** — if the tool/resource surface hasn't been mapped yet, work through domain design
3. **Add tools/resources/prompts** — scaffold new definitions using the `add-tool`, `add-app-tool`, `add-resource`, `add-prompt` skills
4. **Add services** — scaffold domain service integrations using the `add-service` skill
5. **Add tests** — scaffold tests for existing definitions using the `add-test` skill
6. **Field-test definitions** — exercise tools/resources/prompts with real inputs using the `field-test` skill, get a report of issues and pain points
7. **Run `devcheck`** — lint, format, typecheck, and security audit
8. **Run the `security-pass` skill** — audit handlers for MCP-specific security gaps: output injection, scope blast radius, input sinks, tenant isolation
9. **Run the `polish-docs-meta` skill** — finalize README, CHANGELOG, metadata, and agent protocol for shipping
10. **Run the `maintenance` skill** — investigate changelogs, adopt upstream changes, and sync skills after `bun update --latest`

Tailor suggestions to what's actually missing or stale — don't recite the full list every time.

---

## Core Rules

- **Logic throws, framework catches.** Tool handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters, and a typed `reason` callers can branch on.
- **Thin handlers, `ctx.signal` everywhere.** A handler validates through its Zod schemas, calls `src/services/parliament/` with `ctx.signal`, and returns the typed result. Domain mapping, query construction, upstream access, and cursor handling belong in the service layer.
- **Use `ctx.log`** for request-scoped logging. No `console` calls. Keep publisher bodies and raw SPARQL out of logs.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **`formatResult` for output parity.** Every tool's `format` is `formatResult` (`src/services/parliament/result-format.ts`): text and structured content carry the same values, including empty results, sources, notices, and continuations.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

### Parliament data

- Keep the chamber endpoints fixed. A recognized official URL is an identifier, never a fetch destination. Build curated query literals with `sparql-literal.ts`; raw SELECT and ASK go through the validator in `raw-query.ts`.
- Preserve the original chamber, key, labels, and associated links. Bill and question documents and debate transcripts are linked by the official records; their contents stay with the publisher.
- Reuse the published term and identifier rules in `identifiers.ts` and the reference services. Derive a cross-chamber member identity only from verified links; a matching name alone is insufficient.
- In a two-chamber search, a partial first page names the failed chamber in a `partial_source_coverage` notice, and its cursor keeps the original contributor set and filters. Distinguish a missing record from an upstream error.
- Test against representative Camera and Senate fixtures, including sparse records and transport failures. `tests/integration/` exercises the MCP contracts.

---

## Patterns

### Tool

```ts
import { tool } from '@cyanheads/mcp-ts-core';
import { searchBills } from '../../../services/parliament/bill-index.js';
import { searchBillsInput, searchBillsOutput } from '../../../services/parliament/bill-schema.js';
import { formatResult } from '../../../services/parliament/result-format.js';

/** Look up legislative iters using title terms and structured bill filters. */
export const searchBillsTool = tool('itparl_search_bills', {
  title: 'Search Italian Parliament bills',
  description:
    'Find bills by Italian title terms, legislature, origin, nature, latest published status, first-phase presentation date, initiative, or signatory. ...',
  annotations: { readOnlyHint: true },
  input: searchBillsInput,
  output: searchBillsOutput,
  handler(input, ctx) {
    return searchBills(input, ctx.signal);
  },
  format: formatResult,
});
```

The wire schemas live beside their service (`bill-schema.ts`, `vote-schema.ts`, …) so the service returns the exact output type. `get-bill.tool.ts` shows a handler that composes two services and declares its own error contract.

### Server identity and instructions

```ts
await createApp({
  name: 'italy-parliament-mcp-server',
  title: 'italy-parliament-mcp-server', // must match the unscoped package name — enforced by lint:packaging
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  instructions: 'Search the Camera dei deputati and Senato della Repubblica with Italian terms. ...',
  tools: [searchBillsTool, getBillTool /* … */, listReferenceTool],
});
```

`instructions` is server-level orientation, sent on every `initialize` as session-level context. Keep it in step with the tool descriptions: it names the Italian-terms rule, chamber-qualified keys, cursor continuation, the legislature-13 vote floor, and `itparl_list_reference`. `usageReporting` names the receiver for opt-in usage reports; a user turns them on with `MCP_USAGE_REPORTING=true`. `description` is never set here — the framework serves the `package.json` description.

### Session posture and shutdown

```ts
await createApp({
  sessionMode: 'stateless',          // or { default: 'stateful', require: 'stateful' }
  setup(core) { startMyWatcher(core.config); },
  async teardown() { await stopMyWatcher(); },
});
```

`sessionMode` declares the HTTP session posture in `src/` instead of leaving it to a deployment's `MCP_SESSION_MODE`, which still wins whenever it carries a meaningful value. No tool calls `ctx.requestInput`, so `src/index.ts` declares `sessionMode: 'stateless'` and no `setup` or `teardown`. `.env.example`, the `Dockerfile`, and the README env table say the same; keep all four in agreement. Add `require: 'stateful'` if a tool ever asks the caller for input mid-handler. `teardown(core)` is the `setup()` counterpart — release a watcher, socket, or non-`unref()`'d timer there.

---

## Context

Handlers receive a unified `ctx` object. The properties this server uses:

| Property | Description |
|:---------|:------------|
| `ctx.signal` | `AbortSignal` for cancellation. Pass it to every service call; the SPARQL transport forwards it to fetch, queueing, and body reads. |
| `ctx.fail` | Throw a declared error-contract `reason` — see Errors. |
| `ctx.enrich` | Success-path agent context — `.total()` reports `totalCount` on `itparl_query_sparql`. Lands only when the definition declares an `enrichment` block. |
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |

The full `ctx` surface (`state`, `requestInput`, `inputs`, `content`, …) is in the framework CLAUDE.md and the `api-context` skill.

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` to receive `ctx.fail(reason, …)` typed against the reason union. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint, as `data.recovery.hint`, mirrored into `content[]` text. Every error envelope also carries `data.requestId`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

```ts
errors: [
  { reason: 'invalid_selector', code: JsonRpcErrorCode.ValidationError,
    when: 'A bill selector is invalid or vote pagination is supplied without all_votes.',
    recovery: 'Use a phase key from itparl_search_bills. Pass include: ["all_votes"] or omit limit and cursor.' },
  { reason: 'invalid_cursor', code: JsonRpcErrorCode.ValidationError,
    when: 'The vote cursor is malformed or belongs to another bill.',
    recovery: 'Pass all_votes.next_cursor as cursor with the same bill selector and include: ["all_votes"], or omit cursor to restart.',
    thrownBy: 'service' },
],
async handler(input, ctx) {
  if (!all_votes && (input.limit !== undefined || input.cursor !== undefined))
    throw ctx.fail('invalid_selector', 'Vote pagination requires include: ["all_votes"].');
  // ...
}
```

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant.

**Service-layer:** services don't have `ctx.fail`. They throw a factory with `data: { reason }` — `pagination.ts` throws `invalid_cursor` and `identifiers.ts` throws `invalid_selector` this way, and the SPARQL transport throws the `upstream_*` reasons — and the tool that lets the failure propagate declares the reason with `thrownBy: 'service'`. The transport's ServiceUnavailable and Timeout reasons ride baseline codes, so only `itparl_query_sparql` lists them; `upstream_rate_limited` (RateLimited) is declared on every tool.

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                              # createApp() entry point, server instructions
  mcp-server/
    tools/definitions/                  # 10 tool definitions (*.tool.ts)
  services/
    parliament/                         # SPARQL transport and cache, federation, identifiers,
                                        # pagination, raw-query validation, result formatting,
                                        # and per-domain queries and wire schemas (bills, votes,
                                        # members, questions, debates, reference)
tests/
  integration/                          # MCP contract tests per tool family, with fixtures
  services/parliament/                  # Service tests
docs/
  design.md                             # Parliament data contracts
```

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `search-bills.tool.ts` |
| Tool names | `itparl_` prefix, snake_case | `itparl_search_bills` |
| Directories | kebab-case | `src/services/parliament/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Read one electronic roll call by key or official vote URL.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill. Absent here; none is published |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

**Agent skill directory:** Copy `framework-skills/` into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + packaging alignment + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `server.json` npm launch shape, `.mcpbignore` coverage and the built bundle's content, plugin manifests (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Regenerate `docs/tree.md` |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run test:coverage` | Run tests with coverage |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |
| `bun run release:github` | Create the GitHub Release from an annotated tag and attach the `.mcpb` bundle |
| `bun run publish-mcp` | Log in to and publish `server.json` to the MCP Registry |

**CI is one file.** `.github/workflows/codeql.yml` is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces `dist/italy-parliament-mcp-server.mcpb` for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship — source, tests, docs, caches, logs, agent docs, plugin manifests, gitignored local files — needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. The pack step is followed by `scripts/clean-mcpb.ts`, which prunes dev dependencies and strips the `node_modules/**` content root-anchored patterns cannot reach: dependency-shipped agent docs, platform-specific native bindings, node-gyp build output, build-only package files, and dependency tests. Dependency test directories are stripped at package roots and test or spec scripts anywhere. MCPB is stdio-only — HTTP and Docker deployments are unaffected. The `release-and-publish` skill attaches the bundle to the GitHub Release at a stable `releases/latest/download/italy-parliament-mcp-server.mcpb` URL that powers the README install badge.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`. A user-supplied variable also goes into the plugin manifests — `.claude-plugin/plugin.json` `userConfig` + `env`, `.codex-plugin/mcp.json` `env_vars` (see Checklist). The server reads no variables of its own today.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.1.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `bun run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `bun run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`).

`agent-notes` is an optional free-form field consumed by agents running the `maintenance` skill downstream — adoption instructions that don't fit the human-facing sections. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

Every release goes through a release PR — `git-wrapup`'s "Release PR mode", mode `straight-through`: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR; `release-and-publish` then fast-forwards `main`, tags its tip, pushes, and publishes to npm, the MCP Registry, and GHCR, with the `.mcpb` bundle attached to the GitHub Release.

Keep these identities aligned:

| Surface | Identifier |
|:--------|:-----------|
| npm package and plugin install arguments | `@cyanheads/italy-parliament-mcp-server` |
| `server.json` name and package `mcpName` | `io.github.cyanheads/italy-parliament-mcp-server` |
| Runtime name and title, plugin and bundle name, Docker image | `italy-parliament-mcp-server` |

`package.json` `description` is the source for the README tagline, the plugin manifests, `manifest.json`, the Docker image label, and the GitHub repo description; `server.json` carries a condensed form of at most 100 characters.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — relative ESM paths with .js extensions, from the defining module
import { searchBills } from '../../../services/parliament/bill-index.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Inputs are strict objects; dates are `YYYY-MM-DD` with inclusive `date_from` / `date_to`
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] Handlers throw on failure — error contract, factories, or plain `Error`, no try/catch
- [ ] `format: formatResult` — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] Parliament wrapping: raw/domain/output schemas reviewed against real Camera and Senate sparsity before finalizing required vs optional fields
- [ ] Parliament wrapping: normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] Parliament wrapping: tests use representative Camera and Senate fixtures, including sparse records and transport failures
- [ ] Registered in the `createApp()` `tools` array in `src/index.ts`
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = the unscoped repo name; `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by the unscoped name, `npx -y @cyanheads/italy-parliament-mcp-server`, and the same fixed `env` as `.codex-plugin/mcp.json`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name; `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; any user-supplied variable is listed in `env_vars`, never written as `"KEY": ""` into `env`
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name; any user-supplied variable declared under `userConfig` and referenced from `env` as `"KEY": "${user_config.<option>}"`
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] `bun run devcheck` passes
