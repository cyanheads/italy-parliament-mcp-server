/** @fileoverview Search, look up and count electronic votes across Italy's Parliament. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { readChambers } from './federation.js';
import {
  type Legislature,
  legislatureSchema,
  type MemberId,
  parseBillKey,
  parseMemberId,
  parseVoteKey,
} from './identifiers.js';
import { type MemberIds, resolveMemberIds } from './member-crosswalk.js';
import {
  applyLimit,
  decodeCursor,
  encodeCursor,
  mergePages,
  type Notice,
  noticeSchema,
} from './pagination.js';
import { currentLegislature } from './reference.js';
import { legislatures } from './reference-data.js';
import { type Chamber, chamberSchema, sourcesFor } from './sparql-client.js';
import {
  type BillPhase,
  combineCounts,
  invalidVoteData,
  summarizeVotes,
  type VoteFilters,
  type VoteRoot,
  voteRoots,
} from './vote-queries.js';
import { hydrateVotes, senateKindNotice } from './vote-records.js';
import { presidingName, readVoteRoster } from './vote-roster.js';
import type {
  GetVoteResult,
  PositionCount,
  SearchVotesInput,
  SearchVotesResult,
  VoteRow,
} from './vote-schema.js';

const chambers = ['camera', 'senato'] as const;
const searchTool = 'itparl_search_votes';
const billTool = 'itparl_get_bill';
const rootSchema = z.strictObject({
  key: z
    .string()
    .regex(/^(?:camera:vs[1-9][0-9]*_[0-9]+_[0-9]+|senato:[1-9][0-9]*-[0-9]+-[0-9]+)$/u),
  date: z.union([z.literal(''), z.iso.date()]),
});
const searchCursorSchema = z.strictObject({
  term: legislatureSchema,
  root: rootSchema,
  coverage: z.array(noticeSchema).max(1),
  covered: z.array(chamberSchema).min(1).max(2),
  member: z
    .string()
    .regex(/^(?:camera|senato):\d+$/u)
    .optional(),
  memberOmitted: chamberSchema.optional(),
  memberNotices: z.array(noticeSchema),
});

type SearchCursor = z.infer<typeof searchCursorSchema>;
type SourcePlan = { chamber: Chamber; member?: MemberId; notices: Notice[] };
const historicalCoverage = {
  code: 'legislature_coverage',
  message: 'Electronic roll calls are available from Republic legislature 13 onward.',
  reference_topic: 'legislatures',
};

function invalid(field: string, message: string) {
  return validationError(message, {
    reason: field === 'cursor' ? 'invalid_cursor' : 'invalid_selector',
    field,
  });
}

function parsePhase(key: string): BillPhase {
  const phase = parseBillKey(key);
  if (!phase.key || !phase.number || phase.key !== key)
    throw invalid('bill_key', 'Use a canonical bill key such as 19:C.3189.');
  return {
    key,
    number: phase.number,
    chamber: phase.chamber,
    ...(phase.uri ? { uri: phase.uri } : {}),
  };
}

function compareRoots(left: VoteRoot, right: VoteRoot) {
  if (left.date !== right.date) return left.date > right.date ? -1 : 1;
  return left.key === right.key ? 0 : left.key > right.key ? -1 : 1;
}

function validateTerm(term: Legislature) {
  if (!legislatures.some((entry) => entry.legislature === term))
    throw invalid('legislature', 'Use a term published by the legislatures reference topic.');
}

function validateCoverage(
  after: SearchCursor,
  selected: readonly Chamber[],
  requested: MemberId | undefined,
) {
  const root = parseVoteKey(after.root.key);
  const missing = selected.filter((chamber) => !after.covered.includes(chamber));
  const alternate = after.member && parseMemberId(after.member);
  const memberOmitted = after.memberOmitted;
  if (
    root.legislature !== after.term ||
    !after.covered.includes(root.chamber) ||
    new Set(after.covered).size !== after.covered.length ||
    after.covered.some((chamber) => !selected.includes(chamber)) ||
    (memberOmitted !== undefined &&
      (!requested || memberOmitted === requested.chamber || !missing.includes(memberOmitted))) ||
    after.coverage.length !== missing.length - Number(memberOmitted !== undefined) ||
    after.coverage.some(
      (notice) =>
        notice.code !== 'partial_source_coverage' ||
        !('chamber' in notice) ||
        !missing.includes(notice.chamber) ||
        notice.chamber === memberOmitted,
    ) ||
    (alternate &&
      (!requested ||
        alternate.chamber === requested.chamber ||
        !after.covered.includes(alternate.chamber))) ||
    (requested && !alternate && after.covered.some((chamber) => chamber !== requested.chamber))
  ) {
    throw invalid('cursor', 'The cursor contains invalid vote coverage or ordering.');
  }
}

function noMemberCoverage(chamber: Chamber, member: MemberId): Notice {
  return {
    code: 'incomplete_member_coverage',
    message: `No verified ${chamber} identifier was found for ${member.key}. Vote coverage for that member omits ${chamber}.`,
    reference_topic: 'identifiers',
  };
}

async function planSource(
  chamber: Chamber,
  requested: MemberId | undefined,
  pinned: SearchCursor | undefined,
  signal: AbortSignal,
): Promise<SourcePlan> {
  if (!requested || requested.chamber === chamber) {
    return { chamber, ...(requested ? { member: requested } : {}), notices: [] };
  }
  if (pinned) {
    return {
      chamber,
      ...(pinned.member ? { member: parseMemberId(pinned.member) } : {}),
      notices: pinned.memberNotices,
    };
  }
  const ids = await resolveMemberIds(requested, signal);
  const member = ids[chamber];
  return {
    chamber,
    ...(member ? { member } : {}),
    notices: member ? ids.notices : [...ids.notices, noMemberCoverage(chamber, requested)],
  };
}

async function loadVotePage(
  plans: readonly SourcePlan[],
  filter: VoteFilters,
  limit: number,
  after: VoteRoot | undefined,
  memberRequested: boolean,
  allowPartial: boolean,
  signal: AbortSignal,
) {
  const planByChamber = new Map(plans.map((plan) => [plan.chamber, plan]));
  const reads = await readChambers(
    plans.map(({ chamber }) => chamber),
    allowPartial,
    signal,
    async (chamber) => {
      const plan = planByChamber.get(chamber);
      if (!plan || (memberRequested && !plan.member))
        throw new Error('Vote source requires an eligible member identity.');
      const [roots, summary] = await Promise.all([
        voteRoots(chamber, filter, limit + 1, after, plan.member, signal),
        plan.member ? summarizeVotes(chamber, filter, plan.member, signal) : undefined,
      ]);
      return { roots, summary };
    },
  );
  const notices = [...reads.notices];
  let contributors = reads.completed;
  for (;;) {
    const page = mergePages(
      contributors.map(({ value }) => value.roots),
      compareRoots,
      limit,
    );
    const resolved = await readChambers(
      contributors.map(({ chamber }) => chamber),
      allowPartial && contributors.length > 1,
      signal,
      async (chamber) => {
        const keys = page.items
          .filter(({ key }) => key.startsWith(`${chamber}:`))
          .map(({ key }) => parseVoteKey(key));
        const records = await hydrateVotes(
          chamber,
          keys,
          planByChamber.get(chamber)?.member,
          signal,
        );
        const byKey = new Map(records.map(({ row }) => [row.key, row]));
        if (
          byKey.size !== keys.length ||
          (memberRequested && records.some(({ row }) => row.position === undefined))
        )
          throw invalidVoteData(chamber);
        return byKey;
      },
    );
    if (resolved.notices.length) {
      notices.push(...resolved.notices);
      contributors = contributors.filter(({ chamber }) =>
        resolved.completed.some((entry) => entry.chamber === chamber),
      );
      continue;
    }
    const covered = contributors.map(({ chamber }) => chamber);
    const items = page.items.map(({ key }) => {
      const chamber = parseVoteKey(key).chamber;
      const row = resolved.completed.find((entry) => entry.chamber === chamber)?.value.get(key);
      if (!row) throw invalidVoteData(chamber);
      return row;
    });
    return {
      items,
      covered,
      notices,
      last: page.hasMore ? page.items.at(-1) : undefined,
      summary: combineCounts(
        contributors.flatMap(({ value }) => (value.summary ? [value.summary] : [])),
      ),
    };
  }
}

/** Search distinct votes with an aggregate member summary when requested. */
export async function searchVotes(
  input: SearchVotesInput,
  signal: AbortSignal,
): Promise<SearchVotesResult> {
  const { limit_applied, notices } = applyLimit(input.limit, 500);
  const bill = input.bill_key ? parsePhase(input.bill_key) : undefined;
  const billTerm = bill && parseBillKey(bill.key).legislature;
  if (input.legislature !== undefined && billTerm !== undefined && input.legislature !== billTerm)
    throw invalid(
      'bill_key',
      'The bill key and requested legislature must refer to the same term.',
    );
  const selected = input.chamber === 'both' ? chambers : [input.chamber];
  const requested = input.member_id ? parseMemberId(input.member_id) : undefined;
  const filters = {
    chamber: input.chamber,
    legislature: input.legislature ?? billTerm,
    bill_key: bill?.key,
    date_from: input.date_from || undefined,
    date_to: input.date_to || undefined,
    kind: input.kind,
    outcome: input.outcome || undefined,
    member_id: requested?.key,
  };
  const after = input.cursor
    ? decodeCursor(input.cursor, searchTool, filters, searchCursorSchema)
    : undefined;
  if (after) validateCoverage(after, selected, requested);
  let term = filters.legislature ?? after?.term;
  if (term !== undefined) validateTerm(term);
  if (after && after.term !== term)
    throw invalid('cursor', 'The vote cursor is for another legislature.');
  const partial = !after && selected.length === 2;
  if (term === undefined) {
    const current = await readChambers(selected, partial, signal, (chamber) =>
      currentLegislature(chamber, signal),
    );
    const terms = [...new Set(current.completed.map(({ value }) => value))];
    if (terms.length !== 1 || terms[0] === undefined)
      throw invalid(
        'legislature',
        'The sources disagree about the current legislature. Supply an explicit legislature.',
      );
    term = terms[0];
  }
  if (typeof term !== 'number' || term < 13) {
    return {
      items: [],
      limit_applied,
      next_cursor: null,
      legislature_applied: term,
      notices: [...notices, historicalCoverage],
      sources: sourcesFor(selected),
      ...(requested ? { summary: combineCounts([]) } : {}),
    };
  }
  const plan = await readChambers(after?.covered ?? selected, partial, signal, (chamber) =>
    planSource(chamber, requested, after, signal),
  );
  const planned = plan.completed.map(({ value }) => value);
  const plans = requested ? planned.filter(({ member }) => member !== undefined) : planned;
  const memberOmitted =
    after?.memberOmitted ??
    (requested ? planned.find(({ member }) => member === undefined)?.chamber : undefined);
  const filter: VoteFilters = {
    term,
    ...(bill ? { phases: [bill] } : {}),
    ...(input.date_from ? { date_from: input.date_from } : {}),
    ...(input.date_to ? { date_to: input.date_to } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    ...(input.kind !== 'any' ? { kinds: [input.kind] } : {}),
  };
  const page = await loadVotePage(
    plans,
    filter,
    limit_applied,
    after?.root,
    !!requested,
    partial && plans.length > 1,
    signal,
  );
  const coverage = after?.coverage ?? [...plan.notices, ...page.notices];
  const members = plans.find(
    ({ chamber }) => requested && chamber !== requested.chamber && page.covered.includes(chamber),
  );
  const memberNotices =
    after?.memberNotices ??
    planned.find(({ chamber }) => requested && chamber !== requested.chamber)?.notices ??
    [];
  notices.push(...coverage, ...memberNotices);
  if (page.covered.includes('senato')) notices.push(senateKindNotice());
  if (!page.items.length)
    notices.push({
      code: 'empty_results',
      message:
        'No published electronic votes match these filters. Check the legislature, member coverage and date range.',
      reference_topic: 'legislatures',
    });
  const next_cursor = page.last
    ? encodeCursor(searchTool, filters, {
        term,
        root: page.last,
        coverage,
        covered: page.covered,
        member: members?.member?.key,
        memberOmitted,
        memberNotices,
      })
    : null;
  return {
    items: page.items,
    next_cursor,
    limit_applied,
    legislature_applied: term,
    notices,
    sources: sourcesFor(page.covered),
    ...(requested ? { summary: page.summary } : {}),
  };
}

/** Retrieve a single vote and the complete published member roster. */
export async function getVote(
  key: string,
  groupBreakdown: boolean,
  signal: AbortSignal,
): Promise<GetVoteResult> {
  const vote = parseVoteKey(key);
  validateTerm(vote.legislature);
  const sources = sourcesFor([vote.chamber]);
  const [record] =
    vote.legislature >= 13 ? await hydrateVotes(vote.chamber, [vote], undefined, signal) : [];
  if (!record)
    return {
      found: false,
      key: vote.key,
      sources,
      notices: [
        ...(vote.legislature < 13 ? [historicalCoverage] : []),
        {
          code: 'vote_not_found',
          message: 'No published vote has this key. Use itparl_search_votes to find a vote key.',
          reference_topic: 'identifiers',
        },
      ],
    };
  const [roster, presidentName] = await Promise.all([
    readVoteRoster(vote, record.row, groupBreakdown, signal),
    record.presiding ? presidingName(vote, record.presiding.id, signal) : undefined,
  ]);
  if (vote.chamber === 'senato') roster.notices.push(senateKindNotice());
  if (record.sittingGap)
    roster.notices.push({
      code: 'sitting_publication_gap',
      message: 'The vote points to a sitting record that is not yet published.',
    });
  return {
    found: true,
    ...record.row,
    ...roster,
    sources,
    ...(record.presiding
      ? {
          presiding_member: {
            member_id: record.presiding.key,
            ...(presidentName === undefined ? {} : { name: presidentName }),
          },
        }
      : {}),
  };
}

/** Count distinct published votes per position for a member profile. */
export async function countMemberVotes(
  ids: MemberIds,
  term: Legislature,
  signal: AbortSignal,
): Promise<PositionCount[]> {
  if (typeof term !== 'number' || term < 13) return combineCounts([]);
  return combineCounts(
    await Promise.all(
      chambers.flatMap((chamber) => {
        const member = ids[chamber];
        return member ? [summarizeVotes(chamber, { term }, member, signal)] : [];
      }),
    ),
  );
}

type BillVoteSelection = { all_votes?: boolean; limit?: number; cursor?: string };
type BillVotes = {
  key_votes: VoteRow[];
  all_votes?: { items: VoteRow[]; limit_applied: number; next_cursor: string | null };
  notices: Notice[];
};

/** Resolve final, confidence, and optional paged votes against every phase of a bill. */
export async function findBillVotes(
  identity: { legislature: Legislature; phases: readonly { key: string }[] },
  options: BillVoteSelection,
  signal: AbortSignal,
): Promise<BillVotes> {
  const term = identity.legislature;
  const { limit_applied, notices } = applyLimit(options.limit, 100);
  const phases = identity.phases.map(({ key }) => parsePhase(key));
  const cursorFilter = { term, phases: phases.map(({ key }) => key), include: 'all_votes' };
  const after = options.cursor
    ? decodeCursor(options.cursor, billTool, cursorFilter, rootSchema)
    : undefined;
  if (after && parseVoteKey(after.key).legislature !== term)
    throw invalid('cursor', 'The bill vote cursor is for another legislature.');
  if (typeof term !== 'number' || term < 13)
    return {
      key_votes: [],
      notices: [...notices, historicalCoverage],
      ...(options.all_votes ? { all_votes: { items: [], limit_applied, next_cursor: null } } : {}),
    };
  const plans = chambers.map((chamber) => ({ chamber, notices: [] }));
  const keys: VoteRow[] = [];
  let last: VoteRoot | undefined;
  do {
    const page = await loadVotePage(
      plans,
      { term, kinds: ['final', 'confidence'], phases },
      100,
      last,
      false,
      false,
      signal,
    );
    keys.push(...page.items);
    last = page.last;
  } while (last);
  notices.push(senateKindNotice());
  if (!options.all_votes) return { key_votes: keys, notices };
  const page = await loadVotePage(
    plans,
    { term, phases },
    limit_applied,
    after,
    false,
    false,
    signal,
  );
  return {
    key_votes: keys,
    all_votes: {
      items: page.items,
      limit_applied,
      next_cursor: page.last ? encodeCursor(billTool, cursorFilter, page.last) : null,
    },
    notices,
  };
}
