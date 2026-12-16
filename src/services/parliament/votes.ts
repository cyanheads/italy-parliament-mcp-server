/** @fileoverview Search, look up and count electronic votes across Italy's Parliament. */

import { Buffer } from 'node:buffer';
import { McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { partialCoverageSchema, readChambers } from './federation.js';
import {
  type Legislature,
  legislatureSchema,
  type MemberId,
  matchBillKey,
  matchVoteKey,
  parseBillKey,
  parseMemberId,
  parseVoteKey,
  type UnreadBillLink,
  unreadBillLinkNotices,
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
import {
  type Chamber,
  chamberSchema,
  partialFailureReason,
  sourcesFor,
  type UpstreamPartialReason,
  upstreamPartialReason,
} from './sparql-client.js';
import {
  type BillPhase,
  cameraVoteMatch,
  combineCounts,
  compareVoteRoots,
  invalidVoteData,
  normalizedOutcome,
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
  RosterSelector,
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
    .regex(/^(?:camera:(?:pr)?\d+|senato:\d+)$/u)
    .optional(),
  termSourceMissing: chamberSchema.optional(),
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

/** Report a current-legislature check completed by only one chamber. */
export function partialCurrentTermNotice(term: Legislature, missing: Chamber): Notice {
  const foundSource = missing === 'senato' ? 'the Camera' : 'the Senate';
  const missingSource = missing === 'senato' ? 'The Senate' : 'The Camera';
  return {
    code: 'partial_current_term_coverage',
    message: `Current legislature ${term} was determined from ${foundSource} only. ${missingSource} could not confirm the current legislature. Restart without a cursor to check both sources, or supply an explicit legislature.`,
    reference_topic: 'legislatures',
  };
}

function parsePhase(key: string): BillPhase & { legislature: Legislature } {
  const phase = parseBillKey(key);
  if (
    !phase.key ||
    phase.key.toLowerCase() !== key.toLowerCase() ||
    phase.number === undefined ||
    phase.legislature === undefined
  )
    throw invalid('bill_key', 'Use a canonical bill key such as 19:C.3189.');
  return {
    key: phase.key,
    number: phase.number,
    chamber: phase.chamber,
    legislature: phase.legislature,
    ...(phase.uri ? { uri: phase.uri } : {}),
  };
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

/** What a chamber's vote roots or records wait for before they are requested. */
type VoteHold = (chamber: Chamber, read: 'roots' | 'records') => Promise<void> | undefined;

async function loadVotePage(
  plans: readonly SourcePlan[],
  filter: VoteFilters,
  limit: number,
  after: VoteRoot | undefined,
  memberRequested: boolean,
  allowPartial: boolean,
  signal: AbortSignal,
  hold?: VoteHold,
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
      await hold?.(chamber, 'roots');
      const [roots, summary] = await Promise.all([
        voteRoots(chamber, filter, limit + 1, after, plan.member, signal),
        plan.member ? summarizeVotes(chamber, filter, plan.member, signal) : undefined,
      ]);
      return { roots, summary };
    },
  );
  const notices = [...reads.notices];
  let contributors = reads.completed;
  const preferredBills = filter.phases?.length
    ? new Set(filter.phases.map(({ key }) => key))
    : undefined;
  for (;;) {
    const page = mergePages(
      contributors.map(({ value }) => value.roots),
      compareVoteRoots,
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
        await hold?.(chamber, 'records');
        const records = await hydrateVotes(
          chamber,
          keys,
          planByChamber.get(chamber)?.member,
          signal,
          preferredBills,
        );
        const byKey = new Map(records.map((record) => [record.row.key, record]));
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
    const records = page.items.map(({ key }) => {
      const chamber = parseVoteKey(key).chamber;
      const record = resolved.completed.find((entry) => entry.chamber === chamber)?.value.get(key);
      if (!record) throw invalidVoteData(chamber);
      return record;
    });
    return {
      items: records.map(({ row }) => row),
      // Kept apart from coverage notices, which a cursor replays on later pages.
      unreadBills: records.flatMap(({ unreadBills }) => unreadBills),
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
  const billTerm = bill?.legislature;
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
  let termSourceMissing = after?.termSourceMissing;
  if (termSourceMissing && (filters.legislature !== undefined || selected.length !== 2))
    throw invalid('cursor', 'The cursor contains invalid current legislature coverage.');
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
    if (current.notices.length)
      termSourceMissing = chambers.find(
        (chamber) => !current.completed.some((source) => source.chamber === chamber),
      );
  }
  if (termSourceMissing) {
    notices.push(partialCurrentTermNotice(term, termSourceMissing));
  }
  if (typeof term !== 'number' || term < 13) {
    return {
      items: [],
      limit_applied,
      next_cursor: null,
      legislature_applied: term,
      notices: [...notices, historicalCoverage],
      sources: [],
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
    ...(input.outcome ? { outcome: normalizedOutcome(input.outcome) } : {}),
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
  notices.push(...coverage, ...memberNotices, ...unreadBillLinkNotices(page.unreadBills));
  if (
    page.covered.includes('camera') &&
    filter.outcome &&
    !['approved', 'rejected', '1', '0', 'true', 'false'].includes(filter.outcome)
  ) {
    notices.push({
      code: 'camera_outcome',
      message:
        'Camera publishes approved or rejected outcomes. Use approved or rejected, or the exact published value (1 or 0).',
    });
  }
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
        termSourceMissing,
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

/** Retrieve a single vote with the requested member roster. */
export async function getVote(
  key: string,
  groupBreakdown: boolean,
  signal: AbortSignal,
  rosterSelector: RosterSelector = 'all',
): Promise<GetVoteResult> {
  const vote = parseVoteKey(key);
  const selector =
    typeof rosterSelector === 'object' && 'member_id' in rosterSelector
      ? { member_id: parseMemberId(rosterSelector.member_id).key }
      : rosterSelector;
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
    selector === 'none'
      ? undefined
      : readVoteRoster(vote, record.row, groupBreakdown, selector, signal),
    record.presiding ? presidingName(vote, record.presiding, signal) : undefined,
  ]);
  const notices = roster?.notices ?? [];
  if (vote.chamber === 'senato') notices.push(senateKindNotice());
  if (record.sittingGap)
    notices.push({
      code: 'sitting_publication_gap',
      message: 'The vote points to a sitting record that is not yet published.',
    });
  if (record.unreadablePresiding !== undefined)
    notices.push({
      code: 'unreadable_presiding_link',
      message: `Published presiding-member link "${record.unreadablePresiding}" on ${vote.key} is not a readable ${vote.chamber} member identifier and is omitted.`,
      reference_topic: 'identifiers',
    });
  notices.push(...unreadBillLinkNotices(record.unreadBills));
  return {
    found: true,
    ...record.row,
    ...roster,
    notices,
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

type BillVoteSelection = {
  all_votes?: boolean;
  limit?: number;
  cursor?: string;
  cameraDetailsOmitted?: PartialCoverage;
  termSourceMissing?: Chamber;
  hold?: VoteHold;
};
type BillVotes = {
  key_votes: VoteRow[];
  all_votes?: { items: VoteRow[]; limit_applied: number; next_cursor: string | null };
  notices: Notice[];
  /** Chambers whose votes were read, in chamber order. */
  covered: Chamber[];
};
export type PartialCoverage = z.infer<typeof partialCoverageSchema>;

/** Report the Camera votes a cursor-free read left out, on that page and every continuation. */
function cameraVotesOmitted({ reason }: PartialCoverage): Notice {
  return {
    code: 'partial_source_coverage',
    chamber: 'camera',
    reason,
    message:
      'Camera votes could not be read, so these bill votes come from the Senate only. Restart without a cursor to retry both chambers.',
  };
}

/** Report a bill read that left out both Camera phase details and Camera votes. */
function cameraBillOmitted({ reason }: PartialCoverage): Notice {
  return {
    code: 'partial_source_coverage',
    chamber: 'camera',
    reason,
    message:
      'The Camera source could not complete the bill request. Only Senate index records and votes are covered. Restart without a cursor to retry both chambers.',
  };
}

/** The upstream reason a Camera read failed for, when Camera may be left out. */
export function cameraFailureReason(error: unknown, signal: AbortSignal) {
  return error instanceof McpError && error.data?.chamber === 'camera'
    ? partialFailureReason(error, signal)
    : undefined;
}

/**
 * Resolve final, confidence, and optional paged votes against every phase of a bill. On a read
 * without a cursor, an upstream failure of the Camera vote read leaves Camera's votes out with a
 * partial_source_coverage notice, and the continuation cursor keeps them out.
 */
export async function findBillVotes(
  identity: {
    legislature: Legislature;
    phases: readonly { key: string }[];
    cameraFallback?: true;
    cameraFallbackReason?: UpstreamPartialReason;
  },
  options: BillVoteSelection,
  signal: AbortSignal,
): Promise<BillVotes> {
  const term = identity.legislature;
  const { limit_applied, notices } = applyLimit(options.limit, 100);
  const phases = identity.phases.map(({ key }) => parsePhase(key));
  const cursorFilter = { term, phases: phases.map(({ key }) => key), include: 'all_votes' };
  const { cameraFallback, cameraFallbackReason } = identity;
  const decoded = options.cursor !== undefined ? decodeBillVoteCursor(options.cursor) : undefined;
  if (decoded) verifyBillVoteCursor(decoded, identity);
  const after = decoded?.after;
  if (typeof term !== 'number' || term < 13)
    return {
      key_votes: [],
      notices: [...notices, historicalCoverage],
      covered: [],
      ...(options.all_votes ? { all_votes: { items: [], limit_applied, next_cursor: null } } : {}),
    };
  let omitted = options.cameraDetailsOmitted ?? decoded?.coverage;
  const detailsOmitted = Boolean(options.cameraDetailsOmitted || decoded?.cameraDetailsOmitted);
  const termSourceMissing = options.termSourceMissing ?? decoded?.termSourceMissing;
  const cameraCanMatch = Object.values(cameraVoteMatch(phases)).some((list) => list.length);
  /**
   * The Senate reads first, so a Senate failure surfaces as itself. A bill with no Camera phase
   * reads the Senate alone: no Camera vote can match it.
   */
  const readVotes = async (readFrom: readonly Chamber[]) => {
    const covered = new Set<Chamber>();
    const readPage = async (filter: VoteFilters, limit: number, from: VoteRoot | undefined) => {
      const page = await loadVotePage(
        readFrom.map((chamber) => ({ chamber, notices: [] })),
        filter,
        limit,
        from,
        false,
        false,
        signal,
        options.hold,
      );
      for (const chamber of page.covered) covered.add(chamber);
      return page;
    };
    const keys: VoteRow[] = [];
    const unreadBills: UnreadBillLink[] = [];
    let last: VoteRoot | undefined;
    do {
      const page = await readPage({ term, kinds: ['final', 'confidence'], phases }, 100, last);
      keys.push(...page.items);
      unreadBills.push(...page.unreadBills);
      last = page.last;
    } while (last);
    const page = options.all_votes
      ? await readPage({ term, phases }, limit_applied, after)
      : undefined;
    unreadBills.push(...(page?.unreadBills ?? []));
    return { keys, unreadBills, page, covered };
  };
  const readFrom: readonly Chamber[] = cameraFallback
    ? ['camera']
    : omitted || !cameraCanMatch
      ? ['senato']
      : ['senato', 'camera'];
  let read: Awaited<ReturnType<typeof readVotes>>;
  try {
    read = await readVotes(readFrom);
  } catch (error) {
    const reason =
      !options.cursor && readFrom.length === 2 ? cameraFailureReason(error, signal) : undefined;
    if (!reason) throw error;
    /**
     * A Camera read failed part-way, possibly after Camera key votes were read: reread every vote
     * from the Senate, so key_votes and all_votes cover the same chambers on this page and on
     * every continuation. Senate pages already read are served from the cache.
     */
    omitted = { code: 'partial_source_coverage', chamber: 'camera', reason };
    read = await readVotes(['senato']);
  }
  const { keys, unreadBills, page, covered } = read;
  if (!cameraFallback) notices.push(senateKindNotice());
  notices.push(...unreadBillLinkNotices(unreadBills));
  if (omitted)
    notices.push(detailsOmitted ? cameraBillOmitted(omitted) : cameraVotesOmitted(omitted));
  return {
    key_votes: keys,
    notices,
    covered: chambers.filter((chamber) => covered.has(chamber)),
    ...(page && {
      all_votes: {
        items: page.items,
        limit_applied,
        next_cursor: page.last
          ? encodeCursor(billTool, cursorFilter, {
              ...page.last,
              ...(cameraFallback && { cameraFallback }),
              ...(cameraFallbackReason && { cameraFallbackReason }),
              ...(omitted && { coverage: omitted }),
              ...(detailsOmitted && { cameraDetailsOmitted: true as const }),
              ...(termSourceMissing && { termSourceMissing }),
            })
          : null,
      },
    }),
  };
}

const billVoteCursorFilters = z.strictObject({
  include: z.literal('all_votes'),
  phases: z.array(z.string().min(1)).min(1),
  term: legislatureSchema,
});

/** A bill vote continuation; one whose first page left Camera out stays on the Senate. */
const billVoteCursor = rootSchema
  .extend({
    coverage: partialCoverageSchema.optional(),
    cameraDetailsOmitted: z.literal(true).optional(),
    termSourceMissing: chamberSchema.optional(),
  })
  .refine(
    ({ key, coverage, cameraDetailsOmitted }) =>
      (!coverage || (coverage.chamber === 'camera' && key.startsWith('senato:'))) &&
      (!cameraDetailsOmitted || coverage !== undefined),
  );

const billCameraVoteCursor = rootSchema
  .extend({
    cameraFallback: z.literal(true),
    cameraFallbackReason: upstreamPartialReason.optional(),
    termSourceMissing: chamberSchema.optional(),
  })
  .refine(({ key }) => key.startsWith('camera:'));

const billVoteCursorEnvelope = z.strictObject({
  version: z.literal(1),
  tool: z.literal(billTool),
  filters: billVoteCursorFilters,
  after: z.union([billCameraVoteCursor, billVoteCursor]),
});

export interface DecodedBillVoteCursor {
  after: z.infer<typeof billCameraVoteCursor> | z.infer<typeof billVoteCursor>;
  cameraDetailsOmitted: boolean;
  cameraFallback: boolean;
  cameraFallbackReason?: UpstreamPartialReason;
  coverage?: PartialCoverage;
  legislature: number;
  phases: string[];
  termSourceMissing?: Chamber;
}

/** Validate and decode an itparl_get_bill all_votes cursor before any upstream request. */
export function decodeBillVoteCursor(cursor: string): DecodedBillVoteCursor {
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.toString('base64url') !== cursor) throw invalid('cursor', 'Invalid bill vote cursor.');
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalid('cursor', 'Invalid bill vote cursor.');
  }
  const envelope = billVoteCursorEnvelope.safeParse(value);
  if (!envelope.success) throw invalid('cursor', 'Invalid bill vote cursor.');
  const {
    filters: { term, phases: phaseKeys },
    after,
  } = envelope.data;
  if (
    typeof term !== 'number' ||
    term < 13 ||
    !legislatures.some((entry) => entry.legislature === term)
  ) {
    throw invalid('cursor', 'The bill vote cursor has an invalid legislature.');
  }
  const vote = matchVoteKey(after.key);
  if (!vote || vote.legislature !== term)
    throw invalid('cursor', 'The bill vote cursor is for another legislature.');
  const phases: BillPhase[] = [];
  for (const phaseKey of phaseKeys) {
    const matched = matchBillKey(phaseKey);
    if (
      !matched?.key ||
      matched.key !== phaseKey ||
      matched.number === undefined ||
      matched.legislature !== term
    ) {
      throw invalid('cursor', 'The bill vote cursor contains an invalid bill phase.');
    }
    phases.push({
      key: matched.key,
      number: matched.number,
      chamber: matched.chamber,
      ...(matched.uri ? { uri: matched.uri } : {}),
    });
  }
  const cameraFallback = 'cameraFallback' in after;
  if (cameraFallback && phases.some((phase) => phase.chamber !== 'camera' || !phase.uri)) {
    throw invalid('cursor', 'The Camera continuation requires a Camera bill phase.');
  }
  const coverage = 'coverage' in after ? after.coverage : undefined;
  const cameraDetailsOmitted =
    'cameraDetailsOmitted' in after && after.cameraDetailsOmitted === true;
  if (cameraDetailsOmitted && !phases.some((phase) => phase.chamber === 'camera' && phase.uri)) {
    throw invalid('cursor', 'The bill vote cursor contains invalid Camera coverage.');
  }
  if (coverage && !Object.values(cameraVoteMatch(phases)).some((list) => list.length)) {
    throw invalid('cursor', 'The bill vote cursor contains invalid Camera vote coverage.');
  }
  return {
    after,
    legislature: term,
    phases: phaseKeys,
    cameraFallback,
    ...('cameraFallbackReason' in after && after.cameraFallbackReason
      ? { cameraFallbackReason: after.cameraFallbackReason }
      : {}),
    ...(coverage ? { coverage } : {}),
    cameraDetailsOmitted,
    ...(after.termSourceMissing ? { termSourceMissing: after.termSourceMissing } : {}),
  };
}

/** Assert that a decoded bill vote cursor matches the resolved bill identity. */
export function verifyBillVoteCursor(
  decoded: DecodedBillVoteCursor,
  identity: {
    legislature: Legislature;
    phases: readonly { key: string }[];
    cameraFallback?: true;
  },
): void {
  if (
    identity.legislature !== decoded.legislature ||
    Boolean(identity.cameraFallback) !== decoded.cameraFallback ||
    identity.phases.length !== decoded.phases.length ||
    identity.phases.some((phase, index) => phase.key !== decoded.phases[index])
  ) {
    throw invalid('cursor', 'The bill vote cursor does not match this bill.');
  }
}
