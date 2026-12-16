# italy-parliament-mcp-server - Directory Structure

Generated on: 2026-12-16 07:28:42

```text
italy-parliament-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   └── template.md
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── prune-musl-packages.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── italy-parliament-guide/
│       └── SKILL.md
├── src/
│   ├── mcp-server/
│   │   └── tools/
│   │       └── definitions/
│   │           ├── get-bill.tool.ts
│   │           ├── get-member.tool.ts
│   │           ├── get-vote.tool.ts
│   │           ├── list-reference.tool.ts
│   │           ├── query-sparql.tool.ts
│   │           ├── search-bills.tool.ts
│   │           ├── search-debates.tool.ts
│   │           ├── search-members.tool.ts
│   │           ├── search-questions.tool.ts
│   │           └── search-votes.tool.ts
│   ├── services/
│   │   └── parliament/
│   │       ├── bill-index.ts
│   │       ├── bill-query.ts
│   │       ├── bill-schema.ts
│   │       ├── blank-filters.ts
│   │       ├── camera-bills.ts
│   │       ├── camera-sparql.ts
│   │       ├── camera-text.ts
│   │       ├── deadline.ts
│   │       ├── debate-queries.ts
│   │       ├── debate-records.ts
│   │       ├── debate-schema.ts
│   │       ├── debates.ts
│   │       ├── federation.ts
│   │       ├── identifiers.ts
│   │       ├── member-activity.ts
│   │       ├── member-crosswalk.ts
│   │       ├── member-profile.ts
│   │       ├── members.ts
│   │       ├── pagination.ts
│   │       ├── question-schema.ts
│   │       ├── questions.ts
│   │       ├── raw-query.ts
│   │       ├── reference-data.ts
│   │       ├── reference-schema.ts
│   │       ├── reference.ts
│   │       ├── result-format.ts
│   │       ├── senate-bills.ts
│   │       ├── signatories.ts
│   │       ├── sparql-client.ts
│   │       ├── sparql-literal.ts
│   │       ├── upstream-fetch.ts
│   │       ├── vote-queries.ts
│   │       ├── vote-records.ts
│   │       ├── vote-roster.ts
│   │       ├── vote-schema.ts
│   │       └── votes.ts
│   └── index.ts
├── tests/
│   ├── helpers/
│   │   └── upstream-protocol.mjs
│   ├── integration/
│   │   ├── bill-contract.int.test.ts
│   │   ├── blank-search-filters.int.test.ts
│   │   ├── camera-gateway-guard.int.test.ts
│   │   ├── camera-gateway-guard.ts
│   │   ├── camera-gateway-probes.json
│   │   ├── camera-history-contract.int.test.ts
│   │   ├── camera-text.int.test.ts
│   │   ├── debate-contract.int.test.ts
│   │   ├── member-contract.int.test.ts
│   │   ├── parliament-contract-fixture.ts
│   │   ├── published-forms.int.test.ts
│   │   ├── query-sparql-contract.int.test.ts
│   │   ├── question-contract.int.test.ts
│   │   ├── reference-contract.int.test.ts
│   │   ├── senate-bill-collections.int.test.ts
│   │   ├── senate-iter-membership.int.test.ts
│   │   ├── upstream-protocol.int.test.ts
│   │   ├── vote-contract.int.test.ts
│   │   ├── vote-cursor.int.test.ts
│   │   └── vote-selection.int.test.ts
│   └── services/
│       └── parliament/
│           ├── foundation.test.ts
│           └── published-values.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
