<div align="center">
  <h1>@cyanheads/italy-parliament-mcp-server</h1>
  <p><b>Trace bills through both chambers of Italy’s Parliament, read roll calls, and search members, questions, and debates via MCP. STDIO or Streamable HTTP.</b>
  <div>10 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.2.5-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/italy-parliament-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/italy-parliament-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/italy-parliament-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.0.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/italy-parliament-mcp-server/releases/latest/download/italy-parliament-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22italy-parliament-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fitaly-parliament-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://italy-parliament.caseyjhand.com/mcp](https://italy-parliament.caseyjhand.com/mcp)

</div>

---

## Overview

Linked open data from Italy’s two parliamentary chambers, the Camera dei deputati and the Senato della Repubblica. Follow a bill from one chamber to the other, read a roll call down to each member’s position and group, look up deputies and senators, find oversight acts and debate records, or send a read-only SPARQL query to either chamber. Runs as a stdio process, a local Streamable HTTP server, or the public hosted endpoint above, and needs no API key.

### Tools

| Tool | Description |
|:---|:---|
| `itparl_search_bills` | Find bills by Italian title terms, legislature, origin, nature, status, presentation date, initiative, or signatory |
| `itparl_get_bill` | Trace a bill’s phases in both chambers, with texts, signatories, rapporteurs, committee referrals, and key votes |
| `itparl_search_votes` | Find electronic roll calls by chamber, date, bill, kind, outcome, or member |
| `itparl_get_vote` | Read one roll call: the published tally, each member’s position, and counts by parliamentary group |
| `itparl_search_members` | Find deputies and senators by name, chamber, legislature, or parliamentary group |
| `itparl_get_member` | Read a member’s mandates, group and committee history, government posts, and activity in one legislature |
| `itparl_search_questions` | Find oversight acts such as questions and interpellations by act number, type, signatory, addressee, or date |
| `itparl_search_debates` | Find Camera discussions and Senate interventions by sitting date, bill, or speaker |
| `itparl_query_sparql` | Run a read-only SPARQL SELECT or ASK against one chamber’s endpoint |
| `itparl_list_reference` | List identifier formats, legislatures, groups, committees, vocabularies, and SPARQL constraints |

## Capability reference

### `itparl_search_bills` <sub>tool</sub>

- Italian title terms (`query`), `origin`, `nature`, latest-phase `status` (Senate vocabulary from legislature 13), first-phase presentation dates, `initiative`, and signatory `member_id`; defaults to the current legislature; up to 100 per page
- From legislature 13 onward, the Senate index returns one legislative history with `phase_keys` across both chambers. Earlier terms and eligible searches during a Senate outage return Camera acts. Check the coverage notice before treating a result as a complete history. Pass a phase key to `itparl_get_bill`

---

### `itparl_get_bill` <sub>tool</sub>

- `key` takes a phase key (`19:C.3189`), a bill number (`C.3189`, `A.C. 3189`, `AC 3189`, `A.S. 2053`, `DDL S.2053`), or an official phase URI; an unqualified number resolves in `legislature`, or the current one
- Returns `phases` in iter order with text URLs and URNs, signatories, rapporteurs, committee referrals, and Camera status history, plus `key_votes` (final and confidence votes) and the enacted law’s number and date when published; `found: false` when no phase matches
- `include: ["all_votes"]` adds every associated vote, amendment votes included, up to 100 per page; `limit` and `cursor` apply only with it

---

### `itparl_search_votes` <sub>tool</sub>

- Electronic roll calls from legislature 13 onward, filtered by `chamber`, `legislature`, dates, `bill_key`, `kind` (`final`, `confidence`, `secret`), `outcome`, or `member_id`; up to 500 per page
- With `member_id`, each row carries that member’s `position`, and `summary` counts positions across every matching vote
- `kind_basis` records whether a kind comes from Camera vote flags or a match on the Senate’s published label

---

### `itparl_get_vote` <sub>tool</sub>

- `key` takes a vote key (`senato:19-469-6`, `camera:vs19_753_001`) or an official vote URL
- Returns the `tally`, each member’s normalized `position` beside the `published_position`, `position_counts`, and `group_breakdown` by group membership on the vote date (`group_breakdown: false` skips it); `found: false` when the vote isn’t published
- Use `roster: "none"` for the published tally alone, or filter positions with `roster: {"member_id":"camera:301558"}` or `roster: {"position":"for"}`. Filtered counts cover the returned roster. The published tally covers the whole vote
- Camera records `Ha votato` as `voted_direction_withheld` on secret ballots. Senate rosters omit senators absent without leave. Notices identify missing groups and discrepancies between complete rosters and published tallies

---

### `itparl_search_members` <sub>tool</sub>

- Case-insensitive name terms (`query`), `chamber`, `legislature`, `group_id` (from the `groups` reference topic), or `current`; with no filters, lists sitting members; up to 100 per page
- One row per person, with the other chamber’s ID in `alternate_member_id` when a verified link joins the Camera and Senate records; `member_id` feeds `itparl_get_member` and the member filters of the search tools

---

### `itparl_get_member` <sub>tool</sub>

- `member_id` (including historical Camera IDs such as `camera:pr4189`) or an official member URI. Returns biography, `mandates`, `group_adhesions`, `committee_memberships`, and Camera `government_posts`, or `found: false`
- `legislature` adds `activity`: distinct bills signed as first signatory or co-signatory (merged bills joined through a phase the member signed count once), oversight acts signed, and vote counts by position

---

### `itparl_search_questions` <sub>tool</sub>

- `chamber`, `legislature`, exact published act `number` (preserving punctuation and leading zeroes; Camera also accepts the printed hyphen form, `2-00001` for `2/00001`), `type` (from the `question_types` reference topic), signatory `member_id`, and presentation dates; `addressee` and `concluded` search the Camera only; up to 100 per page
- Camera acts start with legislature 7 and Senate acts with 13. The coverage notice names any filter or term that excludes a chamber. Each row links to its published text

---

### `itparl_search_debates` <sub>tool</sub>

- `legislature`, sitting dates, `bill_key`, or chamber-specific `speaker_id` (not crosswalked; incompatible chamber or Camera-only filter combinations fail validation); title terms (`query`) and `sitting_key` search the Camera only; up to 100 per page
- Camera discussions list all identified speakers by default. With a Camera `speaker_id`, use `speakers: "matched"` for that deputy’s interventions or `"none"` for an empty speaker list. `speaker_count` counts distinct published identities before selection. Senate rows are single interventions with the senator and agenda item. Sittings link to their published PDF, stenographic record, or bulletin
- Camera records are sparse for legislatures 11–12 and absent for 13, and recent ones can trail published votes by about two weeks

---

### `itparl_query_sparql` <sub>tool</sub>

- `chamber` (`camera` or `senato`) and a SELECT or ASK `query`; the `prefixes` reference topic lists the predeclared namespaces and `query_constraints` the supported syntax
- SELECT without an explicit LIMIT returns up to 100 rows by default. Set `limit` up to 1,000. A full server-added window carries a continuation notice. An explicit LIMIT can reach 10,000, where `possibly_truncated` signals the publisher’s ceiling
- Returns typed RDF bindings or the ASK `boolean`, with the `executed_query` sent to the endpoint

---

### `itparl_list_reference` <sub>tool</sub>

- Topics: `chambers`, `vote_positions`, `identifiers`, `query_constraints`, `prefixes`, `search_syntax`, `legislatures`, `groups`, `committees`, `bill_statuses`, `question_types`
- `groups`, `committees`, `bill_statuses`, and `question_types` come from the chambers’ data, accept `chamber` and `legislature` filters, and page up to 100 rows; the other topics return complete tables

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Parliament-specific:

- Queries the official SPARQL endpoints of the Camera ([dati.camera.it](https://dati.camera.it/ocd-rappresentazione-semantica-e-documentazione)) and the Senate ([dati.senato.it](https://dati.senato.it/sito/21))
- Search titles in Italian. Use the bill status listed for the applicable index in `itparl_list_reference`. Oversight act types match the full published label case-insensitively
- Legislatures are Republic numbers, `costituente`, `consulta_nazionale`, or Kingdom terms `k1`–`k30`; the `legislatures` reference topic lists each chamber’s collections by term
- A member appears once across both chambers only when a verified identifier links the Camera and Senate records
- Bill texts, oversight documents, and transcripts come back as links and URNs to the publisher’s copy. Every result names its `sources` with their data license: Camera data is [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), Senate data [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) ([Senate license terms](https://dati.senato.it/sito/19?testo_generico=24))

Agent-friendly output:

- Coverage in the response: `notices` carry machine-readable codes for coverage gaps, ignored blank filters, clamped limits, and empty results, often with the `itparl_list_reference` topic to read next; `legislature_applied` and `limit_applied` echo what the server used
- Graceful partial failure: when one chamber fails during a two-chamber search, the first page returns the other chamber’s results with a `partial_source_coverage` notice naming the missing chamber and the reason. Restart without a cursor to retry both. `itparl_get_bill` degrades the same way on a Senate-indexed bill without a cursor: when Camera phase hydration or the Camera vote read fails, the bill returns with Senate-indexed phases (when Camera details failed) and Senate votes plus a `partial_source_coverage` notice for `camera`, and `sources` lists only the chambers that contributed. When a two-chamber current-legislature check degrades to one chamber, `partial_current_term_coverage` names the missing source across continuations
- Filter-bound pagination: searches return 25 rows by default, and `next_cursor` carries the filters and contributing chambers, so a cursor sent with different filters fails as `invalid_cursor`
- Discriminated results: `found: true | false` on bill, vote, and member lookups, and typed error reasons (`invalid_selector`, `invalid_cursor`, `upstream_timeout`, `upstream_rate_limited`, …) to branch on

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http italy-parliament-mcp-server https://italy-parliament.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add italy-parliament-mcp-server -- npx -y @cyanheads/italy-parliament-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "italy-parliament-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/italy-parliament-mcp-server"]
    }
  }
}
```

For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

The server reads no settings of its own. These framework settings control transport, auth, logging, and telemetry:

| Variable | Description | Default |
|:---|:---|:---|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_HOST` | HTTP server host. | `127.0.0.1` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<app-root>/logs` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server’s author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install**:

  ```sh
  git clone https://github.com/cyanheads/italy-parliament-mcp-server.git
  cd italy-parliament-mcp-server && bun install
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Docker

```sh
docker run --rm -p 127.0.0.1:3010:3010 ghcr.io/cyanheads/italy-parliament-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/italy-parliament-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/italy-parliament-mcp-server:latest"]`. To build locally, `docker build -t italy-parliament-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: registers the ten tools and sets the server instructions. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). |
| `src/services/parliament` | SPARQL client and cache, query builders and wire schemas per domain, chamber federation, identifier parsing, and cursor pagination. |
| `tests/` | Tool contract tests against Camera and Senate fixtures (`tests/integration/`) and service tests (`tests/services/`). |
| `docs/design.md` | Parliament data contracts: sources and coverage, wire conventions, tool contracts, and failure reasons. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Pass `ctx.signal` to every service call; use `ctx.log` for logging
- Register new tools in the `createApp()` arrays in `src/index.ts`
- Build query literals with `sparql-literal.ts`, so caller strings never become SPARQL syntax
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.
