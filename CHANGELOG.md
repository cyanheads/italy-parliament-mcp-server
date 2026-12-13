# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.2.5](changelog/0.2.x/0.2.5.md) — 2026-12-13

Add exact act-number filtering to itparl_search_questions, degrade itparl_get_bill on Camera outages, pre-validate bill vote cursors, surface partial current-term notices, and harden presiding links, debate speaker filters, and upstream URI parsing.

## [0.2.4](changelog/0.2.x/0.2.4.md) — 2026-12-10 · 🛡️ Security

Fix itparl_get_bill Senate hydration, send curated Camera queries in forms the Camera gateway accepts, accept bill keys with a slash part or spaced ordinal, and correct member memberships, rapporteurs, and bill counts.

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-12-06

Bound curated Senate GET queries under the gateway URL limit, fix case-insensitive bill matching and multi-iter/multi-bill handling, and restore missing referral, sitting, role, and group fields.

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-12-05

Expand bill initiative filtering to all five constitutional categories and return votes linked to multiple bills.

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-12-03

Trace enacted laws and search across both chambers with corrected dates, joins, and filters.

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-12-02

Trace Camera bills during Senate outages, inspect selected roll-call positions, and follow the Italian Parliament research guide.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-12-02

Query bills, roll calls, members, and debates from both chambers of Italy’s Parliament.
