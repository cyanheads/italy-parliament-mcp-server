/** @fileoverview Search and page verified parliamentary member identities. */

import { Buffer } from 'node:buffer';
import { McpError, serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { readChambers } from './federation.js';
import {
  type Legislature,
  legislatureSchema,
  type MemberId,
  parseMemberId,
} from './identifiers.js';
import {
  cameraCounterparts,
  cameraDeputy,
  cameraGraph,
  memberBatches,
  memberRows,
  memberValues,
  senateCounterparts,
  senateMandate,
} from './member-crosswalk.js';
import {
  type MemberProfile,
  memberIdentitySchema,
  memberNamePattern,
  memberProfiles,
  membershipSchema,
  termSelector,
} from './member-profile.js';
import {
  applyLimit,
  decodeCursor,
  encodeCursor,
  noticeSchema,
  pageInputShape,
} from './pagination.js';
import { currentLegislature } from './reference.js';
import { legislatures } from './reference-data.js';
import { type Chamber, chamberSchema, sourceSchema, sourcesFor } from './sparql-client.js';
import { rdfLiteral, searchTerms } from './sparql-literal.js';

export { type MemberIds, resolveMemberIds } from './member-crosswalk.js';
export { getMemberProfile } from './member-profile.js';

const toolName = 'itparl_search_members';
const allChambers = ['camera', 'senato'] as const;
const batchSize = 25;
const searchTtlMs = 60 * 60 * 1000;
const groupKey = /^(camera|senato):([a-zA-Z0-9][a-zA-Z0-9_.-]*)$/u;
const optionalText = z
  .string()
  .transform((value) => value.trim() || undefined)
  .optional();
export const memberSearchInputSchema = z.strictObject({
  query: optionalText.describe('Case-insensitive name terms. All terms must appear.'),
  chamber: z.enum(['camera', 'senato', 'both']).default('both').describe('Chamber to search.'),
  legislature: legislatureSchema.optional().describe('Published legislature.'),
  group_id: optionalText.describe('Group key from the groups reference topic.'),
  current: z
    .boolean()
    .optional()
    .describe('Restrict to active mandates in the current legislature.'),
  ...pageInputShape,
  cursor: optionalText.describe('Continue from next_cursor with the same filters.'),
});
const memberSummarySchema = memberIdentitySchema.extend({
  chambers: z.array(chamberSchema).describe('Chambers with published mandates.'),
  legislatures: z
    .array(legislatureSchema.describe('A legislature served.'))
    .describe('Legislatures with published mandates.'),
  current_chamber: chamberSchema.optional().describe('Chamber with an active current mandate.'),
  current_group: membershipSchema
    .pick({ key: true, name: true })
    .optional()
    .describe('Current parliamentary group.'),
});
export const memberSearchOutputSchema = z.strictObject({
  items: z
    .array(memberSummarySchema.describe('A member matching the requested filters.'))
    .describe('Matching member identities.'),
  legislature_applied: legislatureSchema.optional().describe('Legislature used by the search.'),
  limit_applied: z.int().describe('Effective page size.'),
  next_cursor: z.string().nullable().describe('Pass this value to continue the current search.'),
  notices: z.array(noticeSchema).describe('Coverage and recovery information.'),
  sources: z.array(sourceSchema).describe('Contributing Parliament publishers.'),
});

type SearchInput = z.infer<typeof memberSearchInputSchema>;
type Summary = z.infer<typeof memberSummarySchema>;
const sortSchema = z.tuple([z.string(), z.string(), z.string().regex(/^(?:camera|senato):\d+$/u)]);
const coverageSchema = z.strictObject({
  code: z.literal('partial_source_coverage'),
  chamber: chamberSchema,
  reason: z.enum([
    'upstream_rate_limited',
    'upstream_unavailable',
    'upstream_timeout',
    'upstream_invalid_response',
    'upstream_response_too_large',
  ]),
});
const cursorSchema = z.strictObject({
  term: legislatureSchema.optional(),
  currentTerm: z.int().positive().optional(),
  today: z.iso.date(),
  camera: sortSchema.optional(),
  senato: sortSchema.optional(),
  coverage: coverageSchema.optional(),
});
type Sort = z.infer<typeof sortSchema>;
type State = z.infer<typeof cursorSchema>;
type Candidate = { id: MemberId; sort: Sort; suppressed?: boolean };
type Predicate = {
  query: readonly string[];
  term?: Legislature | undefined;
  group?: string | undefined;
  active: boolean;
  today: string;
};

function invalidSelector(field: string, message: string) {
  return validationError(message, { field, reason: 'invalid_selector' });
}

function invalidCursor() {
  return validationError('Invalid cursor for these member search filters.', {
    reason: 'invalid_cursor',
    field: 'cursor',
    recovery: {
      hint: 'Pass the previous next_cursor with the same search filters or omit cursor to restart.',
    },
  });
}

function invalidResponse(chamber: Chamber) {
  return serviceUnavailable(`The ${chamber} endpoint returned an invalid member record.`, {
    chamber,
    reason: 'upstream_invalid_response',
  });
}

function upstreamFailure(error: unknown) {
  if (!(error instanceof McpError)) return;
  return coverageSchema.safeParse({
    code: 'partial_source_coverage',
    chamber: error.data?.chamber,
    reason: error.data?.reason,
  }).data;
}

/** Check requested terms against the published legislature reference. */
export function validateMemberTerm(term: Legislature | undefined) {
  if (term !== undefined && !legislatures.some(({ legislature }) => legislature === term)) {
    throw invalidSelector(
      'legislature',
      'Use a published legislature from the legislatures reference topic.',
    );
  }
}

function supports(chamber: Chamber, term: Legislature | undefined) {
  if (term === undefined || typeof term === 'number' || term === 'costituente') return true;
  return chamber === 'camera' ? term.startsWith('k') : term === 'consulta_nazionale';
}

function graph(chamber: Chamber) {
  return chamber === 'camera' ? `FROM <${cameraGraph}>` : '';
}

async function findGroup(chamber: Chamber, key: string, signal: AbortSignal) {
  const rows = await memberRows(
    chamber,
    `SELECT DISTINCT ?org ${graph(chamber)} WHERE {
    ?org a ocd:gruppoParlamentare . FILTER(STRENDS(STR(?org), ${rdfLiteral(`/${key}`)}))
  } LIMIT 2`,
    signal,
    searchTtlMs,
  );
  const org = rows[0]?.org;
  if (rows.length !== 1 || org?.type !== 'uri') {
    throw invalidSelector('group_id', 'Use a published group key from the groups reference topic.');
  }
  return org.value;
}

function activeInterval(chamber: Chamber, entity: string, today: string, prefix: string): string {
  const [start, end, day] =
    chamber === 'camera'
      ? ['ocd:startDate', 'ocd:endDate', today.replaceAll('-', '')]
      : ['osr:inizio', 'osr:fine', today];
  return `OPTIONAL { ${entity} ${start} ?${prefix}Start }
    OPTIONAL { ${entity} ${end} ?${prefix}End }
    FILTER(BOUND(?${prefix}Start) && STR(?${prefix}Start) <= ${rdfLiteral(day)}
      && (!BOUND(?${prefix}End) || STR(?${prefix}End) = "" || STR(?${prefix}End) >= ${rdfLiteral(day)}))`;
}

function membershipPredicate(
  chamber: Chamber,
  { query, term, group, active, today }: Predicate,
): string {
  const terms = query.map(
    (word) =>
      `FILTER(CONTAINS(CONCAT(LCASE(STR(?given)), " ", LCASE(STR(?surname))), ${rdfLiteral(word)}))`,
  );
  const groupFilter =
    group &&
    (chamber === 'camera'
      ? `?deputy ocd:aderisce ?adhesion . ?adhesion ocd:rif_gruppoParlamentare <${group}> .`
      : `?person ocd:aderisce ?adhesion . ?adhesion osr:gruppo <${group}> .
      OPTIONAL { ?adhesion osr:legislatura ?groupTerm } OPTIONAL { ?adhesion osr:inizio ?groupFrom }
      OPTIONAL { ?adhesion osr:fine ?groupTo } OPTIONAL { ?mandate osr:inizio ?mandateFrom } OPTIONAL { ?mandate osr:fine ?mandateTo }
      FILTER((BOUND(?groupTerm) && ?groupTerm = ?term) ||
        (!BOUND(?groupTerm) && (!BOUND(?groupFrom) || !BOUND(?mandateTo) || STR(?groupFrom) <= STR(?mandateTo))
          && (!BOUND(?groupTo) || !BOUND(?mandateFrom) || STR(?groupTo) >= STR(?mandateFrom))))`);
  return `${memberNamePattern(chamber)} ${chamber === 'camera' ? cameraDeputy : senateMandate}
    ${term === undefined ? '' : `FILTER(?term = ${termSelector(chamber, term)})`}
    ${active ? activeInterval(chamber, '?mandate', today, 'mandateActive') : ''}
    ${groupFilter ?? ''} ${group && active ? activeInterval(chamber, '?adhesion', today, 'groupActive') : ''}
    ${terms.join('\n')}`;
}

async function candidates(
  chamber: Chamber,
  predicate: Predicate,
  after: Sort | undefined,
  signal: AbortSignal,
): Promise<Candidate[]> {
  const order = ['?last', '?first', '?uri'];
  const continuation = after
    ? order.reduceRight((remaining, key, index) => {
        const entry = after[index];
        if (entry === undefined) return remaining;
        const value = rdfLiteral(index === 2 ? parseMemberId(entry).uri : entry);
        return `${key} > ${value}${remaining ? ` || (${key} = ${value} && (${remaining}))` : ''}`;
      }, '')
    : '';
  const rows = await memberRows(
    chamber,
    `SELECT DISTINCT ?person ${order.join(' ')} ${graph(chamber)} WHERE {
    { SELECT DISTINCT ?person (MIN(LCASE(STR(?surname))) AS ?last) (MIN(LCASE(STR(?given))) AS ?first)
        (STR(?person) AS ?uri) WHERE { ${membershipPredicate(chamber, predicate)} }
      GROUP BY ?person }
    ${continuation ? `FILTER(${continuation})` : ''}
  } ORDER BY ${order.join(' ')} LIMIT ${batchSize}`,
    signal,
    searchTtlMs,
  );
  return rows.map((row) => {
    const key = row.person?.value;
    if (!key) throw invalidResponse(chamber);
    const id = parseMemberId(key);
    const sort = sortSchema.safeParse([row.last?.value, row.first?.value, id.key]);
    if (id.chamber !== chamber || !sort.success) throw invalidResponse(chamber);
    return { id, sort: sort.data };
  });
}

async function cameraMatches(ids: readonly MemberId[], predicate: Predicate, signal: AbortSignal) {
  if (!ids.length) return new Set<string>();
  const rows = await memberRows(
    'camera',
    `SELECT DISTINCT ?person FROM <${cameraGraph}> WHERE {
    VALUES ?person { ${memberValues(ids)} } ${membershipPredicate('camera', predicate)} }`,
    signal,
    searchTtlMs,
  );
  return new Set(rows.flatMap((row) => (row.person ? [row.person.value] : [])));
}

function compare(left: Candidate, right: Candidate): number {
  for (const [index, value] of left.sort.entries()) {
    const other = right.sort[index];
    if (other !== undefined && value !== other)
      return Buffer.compare(Buffer.from(value), Buffer.from(other));
  }
  return 0;
}

async function hydrate(
  items: Candidate[],
  chambers: readonly Chamber[],
  currentTerm: number | undefined,
  today: string,
  signal: AbortSignal,
) {
  const camera = items.filter(({ id }) => id.chamber === 'camera').map(({ id }) => id);
  const senate = items.filter(({ id }) => id.chamber === 'senato').map(({ id }) => id);
  const allSources = chambers.length === 2;
  const [senateLinks, cameraLinks] = allSources
    ? await Promise.all([
        Promise.all(memberBatches(camera).map((ids) => senateCounterparts(ids, signal))),
        cameraCounterparts(senate, signal),
      ])
    : [[], undefined];
  const links = new Map([...senateLinks.flatMap((result) => [...result]), ...(cameraLinks ?? [])]);
  const alternates = [...links.values()].flatMap(({ alternate }) => (alternate ? [alternate] : []));
  const profiles = new Map<string, MemberProfile>(
    (
      await Promise.all([
        ...memberBatches([...camera, ...alternates.filter((id) => id.chamber === 'camera')]).map(
          (ids) => memberProfiles('camera', ids, false, signal),
        ),
        ...memberBatches([...senate, ...alternates.filter((id) => id.chamber === 'senato')]).map(
          (ids) => memberProfiles('senato', ids, false, signal),
        ),
      ])
    ).flatMap((result) => [...result]),
  );
  const notices = [...links.values()].flatMap((link) => link.notices);
  const active = ({
    start_on,
    end_on,
  }: {
    start_on?: string | undefined;
    end_on?: string | undefined;
  }) => !!start_on && start_on <= today && (!end_on || today <= end_on);
  const results = items.map(({ id }): Summary => {
    const profile = profiles.get(id.key);
    if (!profile) throw invalidResponse(id.chamber);
    const alternate = links.get(id.key)?.alternate;
    const other = alternate && profiles.get(alternate.key);
    const mandates = [...profile.mandates, ...(other?.mandates ?? [])];
    const groups = [...profile.group_adhesions, ...(other?.group_adhesions ?? [])];
    const activeChambers = new Set(
      mandates
        .filter((mandate) => mandate.legislature === currentTerm && active(mandate))
        .map(({ chamber }) => chamber),
    );
    const current_chamber =
      activeChambers.size === 1 ? activeChambers.values().next().value : undefined;
    const activeGroups = new Map(
      groups
        .filter(
          (group) =>
            group.chamber === current_chamber && group.legislature === currentTerm && active(group),
        )
        .map(({ key, name }) => [JSON.stringify([key, name]), { key, name }]),
    );
    const current_group = activeGroups.size === 1 ? activeGroups.values().next().value : undefined;
    const photo_url = profile.photo_url ?? other?.photo_url;
    return {
      member_id: id.key,
      ...(alternate && { alternate_member_id: alternate.key }),
      name: profile.name,
      chambers: allChambers.filter((chamber) =>
        mandates.some((mandate) => mandate.chamber === chamber),
      ),
      legislatures: [...new Set(mandates.map(({ legislature }) => legislature))],
      ...(current_chamber && { current_chamber }),
      ...(current_group && { current_group }),
      ...(photo_url && { photo_url }),
    };
  });
  return { results, notices };
}

async function scan(
  requested: readonly Chamber[],
  predicate: Predicate,
  limit: number,
  state: State,
  allowPartial: boolean,
  signal: AbortSignal,
) {
  const initial = await readChambers(requested, allowPartial, signal, (chamber) =>
    candidates(chamber, predicate, state[chamber], signal),
  );
  const sources = initial.completed.map(({ chamber }) => chamber);
  const consumed = { camera: state.camera, senato: state.senato };
  const streams = new Map(
    initial.completed.map(({ chamber, value }) => [
      chamber,
      { rows: value, exhausted: value.length < batchSize },
    ]),
  );
  const both = sources.length === 2;
  async function markDuplicates(rows: Candidate[]) {
    if (!both || !rows.length) return;
    const links = await cameraCounterparts(
      rows.map(({ id }) => id),
      signal,
    );
    const targets = [
      ...new Map(
        [...links.values()].flatMap(({ alternate }) =>
          alternate ? [[alternate.key, alternate] as const] : [],
        ),
      ).values(),
    ];
    const matched = await cameraMatches(targets, predicate, signal);
    for (const row of rows) {
      const alternate = links.get(row.id.key)?.alternate;
      row.suppressed = alternate !== undefined && matched.has(alternate.uri);
    }
  }
  await markDuplicates(streams.get('senato')?.rows ?? []);
  const matches: Candidate[] = [];
  while (true) {
    signal.throwIfAborted();
    await Promise.all(
      [...streams].map(async ([chamber, stream]) => {
        if (stream.rows.length || stream.exhausted) return;
        stream.rows = await candidates(chamber, predicate, consumed[chamber], signal);
        stream.exhausted = stream.rows.length < batchSize;
        if (chamber === 'senato') await markDuplicates(stream.rows);
      }),
    );
    const [candidate] = [...streams.values()]
      .flatMap(({ rows }) => (rows[0] ? [rows[0]] : []))
      .sort(compare);
    if (!candidate) break;
    if (!candidate.suppressed && matches.length === limit) break;
    const stream = streams.get(candidate.id.chamber);
    stream?.rows.shift();
    consumed[candidate.id.chamber] = candidate.sort;
    if (!candidate.suppressed) matches.push(candidate);
  }
  const coverage =
    state.coverage ??
    coverageSchema.safeParse(
      initial.notices[0] && {
        code: initial.notices[0].code,
        ...('chamber' in initial.notices[0] && {
          chamber: initial.notices[0].chamber,
          reason: initial.notices[0].reason,
        }),
      },
    ).data;
  const covered = coverage ? sources : allChambers;
  let hydrated: Awaited<ReturnType<typeof hydrate>>;
  try {
    hydrated = await hydrate(matches, covered, state.currentTerm, state.today, signal);
  } catch (error) {
    const failure = upstreamFailure(error);
    if (
      signal.aborted ||
      requested.length !== 1 ||
      coverage ||
      !failure ||
      failure.chamber === requested[0]
    )
      throw error;
    hydrated = await hydrate(matches, requested, state.currentTerm, state.today, signal);
    hydrated.notices.push({
      code: 'incomplete_member_crosswalk',
      message: `The ${failure.chamber} source could not verify alternate identities and cross-chamber history (${failure.reason}). The results show the ${requested[0]} records.`,
      reference_topic: 'identifiers',
    });
  }
  const { results, notices } = hydrated;
  return {
    results,
    notices,
    sources: [...new Set([...sources, ...results.flatMap(({ chambers }) => chambers)])],
    coverage,
    continuation: [...streams.values()].some(({ rows }) => rows.length > 0)
      ? { ...state, ...consumed, coverage }
      : undefined,
  };
}

/** Search normalized name and mandate predicates, with an independent cursor for each publisher. */
export async function searchMembers(
  input: SearchInput,
  signal: AbortSignal,
): Promise<z.infer<typeof memberSearchOutputSchema>> {
  const query = [...new Set(searchTerms(input.query ?? ''))].sort();
  const { chamber, legislature, group_id, current, cursor, limit } = input;
  validateMemberTerm(legislature);
  const groupMatch = group_id === undefined ? undefined : groupKey.exec(group_id);
  if (group_id !== undefined && !groupMatch)
    throw invalidSelector(
      'group_id',
      'Use a chamber-qualified key from the groups reference topic.',
    );
  const groupChamber = chamberSchema.safeParse(groupMatch?.[1]).data;
  if (groupChamber && chamber !== 'both' && chamber !== groupChamber)
    throw invalidSelector('group_id', 'The group belongs to a different chamber.');
  const active =
    current === true ||
    (current === undefined && query.length === 0 && legislature === undefined && !groupMatch);
  const filters = { query, chamber, legislature, group_id, current, active };
  const prior = cursor ? decodeCursor(cursor, toolName, filters, cursorSchema) : undefined;
  const requested = chamber === 'both' ? [...allChambers] : [chamber];
  const scoped = requested.filter((source) => !groupChamber || groupChamber === source);
  const refSources = scoped.filter((source) => supports(source, legislature));
  const reference = prior
    ? undefined
    : await readChambers(
        refSources.length ? refSources : scoped,
        refSources.length === 2,
        signal,
        (source) => currentLegislature(source, signal),
      );
  const currentTerms = new Set(reference?.completed.map(({ value }) => value));
  if (currentTerms.size > 1 && (active || legislature === undefined))
    throw invalidSelector(
      'legislature',
      'Official current-legislature references disagree. Supply an explicit legislature.',
    );
  const currentTerm =
    prior?.currentTerm ?? (currentTerms.size === 1 ? reference?.completed[0]?.value : undefined);
  if (active && !currentTerm)
    throw serviceUnavailable('No official current legislature is available.');
  if (active && legislature !== undefined && legislature !== currentTerm)
    throw invalidSelector(
      'legislature',
      'Use the current legislature with current: true, or remove the current filter.',
    );
  const term = legislature ?? (active ? currentTerm : undefined);
  const applicable = scoped.filter((source) => supports(source, term));
  const omitted = prior?.coverage?.chamber;
  if (
    prior &&
    (prior.term !== term ||
      (omitted && (applicable.length !== 2 || !applicable.includes(omitted))) ||
      allChambers.some(
        (source) =>
          prior[source] &&
          (!applicable.includes(source) ||
            source === omitted ||
            !prior[source][2].startsWith(`${source}:`)),
      ))
  )
    throw invalidCursor();
  const group =
    groupChamber && groupMatch?.[2] && applicable.includes(groupChamber)
      ? await findGroup(groupChamber, groupMatch[2], signal)
      : undefined;
  const today = prior?.today ?? new Date().toISOString().slice(0, 10);
  const predicate = { query, term, group, active, today };
  const state = prior ?? { ...(term !== undefined && { term }), currentTerm, today };
  const { limit_applied, notices } = applyLimit(limit, 100);
  if (currentTerm === undefined)
    notices.push({
      code: 'current_legislature_disagreement',
      message:
        'Official current-legislature references disagree. Current chamber and group are unavailable.',
      reference_topic: 'legislatures',
    });
  const allowed = applicable.filter((source) => source !== omitted);
  const allowPartial = !cursor && allowed.length === 2;
  let page: Awaited<ReturnType<typeof scan>>;
  try {
    page = await scan(allowed, predicate, limit_applied, state, allowPartial, signal);
  } catch (error) {
    const failure = upstreamFailure(error);
    if (!allowPartial || !failure || signal.aborted) throw error;
    page = await scan(
      allowed.filter((source) => source !== failure.chamber),
      predicate,
      limit_applied,
      { ...state, coverage: failure },
      false,
      signal,
    );
  }
  for (const source of scoped.filter((source) => !applicable.includes(source))) {
    notices.push({
      code: 'legislature_coverage',
      message: `The ${source} graph has no member mandates for legislature ${term}.`,
      reference_topic: 'legislatures',
    });
  }
  if (page.coverage) {
    notices.push({
      ...page.coverage,
      message: `The ${page.coverage.chamber} endpoint did not contribute. Cross-chamber identity and history are limited to the available source. Restart without a cursor to retry both chambers.`,
    });
  }
  if (!page.results.length)
    notices.push({
      code: 'no_matches',
      message:
        'No members match. Try the surname alone, broaden the legislature, or check the published group keys.',
      reference_topic: 'groups',
    });
  return {
    items: page.results,
    ...(term !== undefined && { legislature_applied: term }),
    limit_applied,
    next_cursor: page.continuation ? encodeCursor(toolName, filters, page.continuation) : null,
    notices: [...notices, ...page.notices],
    sources: sourcesFor(page.sources.length ? page.sources : scoped),
  };
}
