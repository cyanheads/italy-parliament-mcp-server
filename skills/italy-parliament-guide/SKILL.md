---
name: italy-parliament-guide
description: Trace an Italian bill across chambers, find who voted or spoke, or research a historical mandate with itparl_* tools. Use when connecting records or checking whether the published data supports a finding.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.4"
---

## Scope

Use the official Camera and Senate linked data to trace parliamentary records. Follow a returned text or proceedings link when the task requires quoting the underlying document. Check the `legislatures` topic in `itparl_list_reference` for coverage by chamber, term and record type, especially for historical research.

## Identifiers

| For | Take the identifier from |
| --- | --- |
| Bill lookup or bill-linked debate and vote searches | A phase key from `itparl_search_bills` or `itparl_get_bill`. On a Senate-indexed result, the iter URI identifies the legislative history. A Camera-only result uses the Camera act URI. |
| Roll-call lookup | A vote key from `itparl_search_votes` or an associated vote in `itparl_get_bill`. |
| Member profile or member-filtered research | A chamber-qualified member ID from `itparl_search_members` or a linked member in a bill, vote, question or debate record. `itparl_get_member` can supply a verified alternate ID. |
| Camera sitting filter | The sitting key in a Camera result from `itparl_search_debates`. |
| Group, bill status or oversight act type | The `groups`, `bill_statuses` or `question_types` topic in `itparl_list_reference`. Use a status accepted by the bill index for that term. Oversight act types match across differences in casing. |

## Gates

- Before reporting absence, check `sources`, coverage notices and the term’s published coverage. Follow each continuation through the last page. A partial first page pins its contributing sources for the rest of that search (and a one-chamber current-term check persists `partial_current_term_coverage`). Restart without its cursor to retry the missing source. The same holds for `itparl_get_bill`: on a Senate-indexed bill without a cursor, when Camera phase details or Camera votes could not be read, it falls back to Senate-indexed phases (when Camera details failed) and Senate votes with a `partial_source_coverage` notice for `camera`, so do not report Camera details or the bill’s votes as complete. `sources` lists only the chambers that contributed, and a bill with no Camera phase takes its votes from the Senate alone. A Camera fallback in a modern bill search covers Camera acts, so qualify any account of the full iter.
- Resolve historical mandates using the returned `legislature`. For example, Camera person `camera:pr4189` has a deputy URI ending `dr4189_13` for Kingdom legislature `k13`. Use the published term key in related calls. Use a returned alternate member ID to link chambers and keep unresolved same-name people separate.
- Align date windows with the event being researched. Bill search filters first-phase presentation, oversight search filters act presentation, debate search filters the sitting and vote search filters the roll-call date. Each range uses inclusive `YYYY-MM-DD` dates. Camera uses the debate start date when the sitting has no published date.

## Trace a bill to a roll call

Find a bill with `itparl_search_bills`, then pass a returned phase key to `itparl_get_bill`. Follow its ordered phases and the linked texts for each chamber. When `law` is present, use its number and date to identify the enacted law. Use `key_votes` for final and confidence votes. For amendment or other associated votes, pass `include: ["all_votes"]`. Send `all_votes.next_cursor` as `cursor` with the same key and `include` on the next lookup. Read a chosen roll call with `itparl_get_vote`.

When reporting a vote split, distinguish the whole-vote tally from counts and group breakdowns for the returned roster. A roster filter narrows those counts. Group membership is evaluated on the vote date. For a member’s voting record across many votes, `itparl_search_votes` summarizes positions across its full matching set, including when the response contains only the first page. Check its notices before using the summary as a cross-chamber count.

## Research oversight and debates

Start with a member ID, bill phase key, or exact published oversight act `number`. For oversight acts, confirm the published type and look up the signatory or act `number` (preserving punctuation and leading zeroes) through `itparl_search_questions`. Camera matches `2/00001` and the printed `2-00001`. A hyphenated number such as `4-03821` can match an act in each chamber, so set `chamber` when the citation names one. Recipient or completion filters restrict a both-chamber search to Camera. In `itparl_search_debates`, title and sitting-key filters have the same effect; `speaker_id` is not crosswalked, so match it to the searched chamber and do not pair a Senate `speaker_id` with `query` or `sitting_key`. Run Senate searches separately with filters Senate supports when the task needs both chambers.

A Camera debate hit is a discussion. To attribute interventions to one deputy, pass their Camera `speaker_id` with `speakers: "matched"`. The default returns all identified speakers. A Senate debate hit is one intervention. For attribution, follow the speaker’s transcript link when available or consult the published sitting documents. Keep the units separate when counting hits.

When the curated tools lack the needed RDF relationship, read the `query_constraints` and `prefixes` topics before using `itparl_query_sparql`. Query one chamber at a time with a local `SELECT` or `ASK`. Consult the Camera-specific syntax notes before adapting a query for Senate.
