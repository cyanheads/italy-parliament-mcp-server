/** @fileoverview Compile fixed source graph queries for votes and member positions. */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  billNumberPattern,
  cameraBillNumberPattern,
  cameraBillUriVariants,
  cameraDeputyPrefix,
  cameraLegislatureUri,
  isoDate,
  type MemberId,
  parseVoteKey,
  type VoteKey,
} from './identifiers.js';
import { bundledReference } from './reference-data.js';
import {
  batchSenateQuery,
  type Chamber,
  type SelectResult,
  select,
  senateGetUrlLength,
  senateGetUrlMaxBytes,
  sparqlPrefixes,
} from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';
import { type Position, type PositionCount, type voteKinds, votePositions } from './vote-schema.js';

export type Binding = SelectResult['rows'][number];
export type VoteRoot = { key: string; date: string };
export type VoteKind = (typeof voteKinds)[number];
export type BillPhase = { key: string; number: string; chamber: Chamber; uri?: string };
export type VoteFilters = {
  term: number;
  date_from?: string;
  date_to?: string;
  outcome?: string;
  kinds?: readonly VoteKind[];
  phases?: readonly BillPhase[];
};

export const kindFlags = {
  final: 'votazioneFinale',
  confidence: 'richiestaFiducia',
  secret: 'votazioneSegreta',
} as const;
const kindTerms = {
  final: '(votazione|voto) finale',
  confidence: 'questione di fiducia',
  secret: 'votazione (a scrutinio segreto|segreta)',
} as const;
export function kindLabelPattern(kinds: readonly VoteKind[]) {
  return `(^|[. :;-])(${kinds.map((kind) => kindTerms[kind]).join('|')})([. :;-]|$)`;
}

const senatePositionPrefix = 'http://dati.senato.it/osr/';
const cameraPositions = bundledReference.vote_positions.filter((row) => row.chamber === 'camera');
const senatePositions = bundledReference.vote_positions.filter((row) => row.chamber === 'senato');
const senatePositionTerms = senatePositions
  .map(({ published_position }) => published_position)
  .join(',');

/** Source positions, normalized against the same vocabulary used by the reference tool. */
export function positionFromRow(chamber: Chamber, row: Binding) {
  const value = row.published?.value;
  if (value === undefined) return;
  const published_position =
    chamber === 'senato' && value.startsWith(senatePositionPrefix)
      ? `osr:${value.slice(senatePositionPrefix.length)}`
      : value;
  const published_reason = row.reason?.value;
  const matches = chamber === 'camera' ? cameraPositions : senatePositions;
  const position: Position =
    matches.find(
      (entry) =>
        entry.published_position === published_position &&
        (!('published_reason' in entry) || entry.published_reason === published_reason),
    )?.position ?? 'other';
  return {
    position,
    published_position,
    ...(published_reason === undefined ? {} : { published_reason }),
  };
}

export function counts(totals: ReadonlyMap<Position, number>): PositionCount[] {
  return votePositions.map((position) => ({ position, count: totals.get(position) ?? 0 }));
}

/** Compile a chamber SPARQL SELECT query with only the prefixes used by its body. */
export function buildVoteQuery(chamber: Chamber, fields: string, body: string, tail = '') {
  const graph = chamber === 'camera' ? 'FROM <http://dati.camera.it/ocd/>' : '';
  const where = chamber === 'camera' ? `WHERE { ${body} }` : `WHERE{${body}}`;
  return [sparqlPrefixes(body), `SELECT ${fields}`, graph, where, tail].filter(Boolean).join(' ');
}

/** Use the official named Camera graph and a Senate-compatible projection. */
export function voteSelect(
  chamber: Chamber,
  fields: string,
  body: string,
  signal: AbortSignal,
  tail = '',
) {
  return select(chamber, buildVoteQuery(chamber, fields, body, tail), signal);
}

export function invalidVoteData(chamber: Chamber) {
  return serviceUnavailable(`The ${chamber} source returned an invalid electronic vote record.`, {
    reason: 'upstream_invalid_response',
    chamber,
  });
}

// Require the bill in a recognized description form and a boundary after its number.
const labelTail = '( *[.]( +|$)| +[-–] +| *$)';
const referenceBoundary = '[ ,;:/()–-]';
const anotherBill = '(DDL +|A[.]?C[.]? *|S[.] *|Disegno di legge n[.]? *)[1-9][0-9]*';
const committeeTextSuffix = '([-_]A)?';

function cameraLabelPatterns(billNumber: string) {
  // The committee text is printed as 2754-A or 2754_A under base act 2754.
  const number = `(${billNumber})${committeeTextSuffix}`;
  return [
    `^ *[DP]DL +${number}${labelTail}`,
    `^ *A[.]?C[.]? *${number}${labelTail}`,
    `^ *Votazione +fiducia +A[.]?C[.]? *${number}${labelTail}`,
    `^ *Votazione +fiducia +D[D]?L +${number}${labelTail}`,
    `^ *DDL +n[.]? *${number} +Votazione +questione +di +fiducia([ .:;,–-]|$)`,
    `^ *ODG +9/${number}/[0-9]+([ .:;,–-]|$)`,
  ];
}

function senateLabelPattern(billNumber: string) {
  return `^ *Disegno di legge n[.]? *(${billNumber})${labelTail}`;
}

function senateBillFilter(phases: readonly BillPhase[], term: number, hasLabel: boolean) {
  const keys = phases.map(({ key }) => rdfLiteral((key.split(':')[1] ?? '').toLowerCase()));
  const numbers = phases.filter(({ chamber }) => chamber === 'senato').map(({ number }) => number);
  const title = senateLabelPattern(numbers.join('|'));
  const fallback = numbers.length
    ? `||(!BOUND(?phase)&&REGEX(STR(?l),${rdfLiteral(title)},"i")&&!REGEX(STR(?l),${rdfLiteral(`${title}(.*${referenceBoundary})?${anotherBill}`)},"i"))`
    : '';
  return `OPTIONAL{?v osr:oggetto ?a.?a osr:relativoA ?b.?b osr:fase ?phase;osr:legislatura ${term}}${numbers.length && !hasLabel ? 'OPTIONAL{?v rdfs:label ?l}' : ''}FILTER(LCASE(STR(?phase)) IN (${keys.join(',')})${fallback})`;
}

const labelBill = {
  camera: cameraLabelPatterns(cameraBillNumberPattern).map((pattern) => new RegExp(pattern, 'iu')),
  senato: [new RegExp(senateLabelPattern(billNumberPattern), 'iu')],
};
const cameraOtherBill = `(${anotherBill}|PDL +[0-9]+|DDL +n[.]? *[0-9]+|ODG +9/${cameraBillNumberPattern}${committeeTextSuffix}/)`;
const laterBill = {
  camera: new RegExp(`(^|${referenceBoundary})${cameraOtherBill}`, 'iu'),
  senato: new RegExp(`(^|${referenceBoundary})${anotherBill}`, 'iu'),
};

export function billFromLabel(
  chamber: Chamber,
  term: number,
  label: string | undefined,
): string | undefined {
  if (!label) return;
  for (const pattern of labelBill[chamber]) {
    const match = pattern.exec(label);
    if (!match) continue;
    const number = match[1];
    if (!number || laterBill[chamber].test(label.slice(match[0].length))) return;
    return chamber === 'camera'
      ? `${term}:C.${number.replace(/-a$/iu, '').toLowerCase()}`
      : `${term}:S.${number}`;
  }
  return undefined;
}

const billLink = {
  camera: '?v ocd:rif_attoCamera ?linked .',
  senato:
    '?v osr:oggetto ?agenda . ?agenda osr:relativoA ?linked . ?linked osr:fase ?phase; osr:legislatura ?phaseTerm .',
} as const;

export function billLinkPattern(chamber: Chamber) {
  return billLink[chamber];
}

function filterBill(
  chamber: Chamber,
  phases: readonly BillPhase[],
  term: number,
  hasLabel: boolean,
) {
  if (!phases.length) return 'FILTER(false)';
  if (chamber === 'senato') return senateBillFilter(phases, term, hasLabel);
  const sameChamber = phases.filter((phase) => phase.chamber === chamber);
  const numbers = sameChamber.map(({ number }) => number).filter((number) => !/-a$/iu.test(number));
  const uris = [
    ...new Set(
      phases.flatMap((phase) =>
        phase.chamber === 'camera' && phase.uri ? cameraBillUriVariants(phase.uri) : [],
      ),
    ),
  ];
  const choices = uris.map((uri) => `?linked = <${uri}>`);
  if (!choices.length && !numbers.length) return 'FILTER(false)';
  const ambiguousLabel = `(.*${referenceBoundary})?${cameraOtherBill}`;
  const ambiguous = cameraLabelPatterns(cameraBillNumberPattern)
    .map((pattern) => `${pattern}${ambiguousLabel}`)
    .join('|');
  const match = cameraLabelPatterns(numbers.join('|')).join('|');
  const fallback = numbers.length
    ? ` || (!BOUND(?linked) && REGEX(STR(?billLabel), ${rdfLiteral(match)}, "i") && !REGEX(STR(?billLabel), ${rdfLiteral(ambiguous)}, "i"))`
    : '';
  return `OPTIONAL { ${billLink.camera} } OPTIONAL { ?v dc:description ?billLabel }
    FILTER(${choices.length ? `(BOUND(?linked) && (${choices.join(' || ')}))` : 'false'}${fallback})`;
}

/** Generate vote/member joins shared by root paging, counts and rosters. */
export function memberPattern(chamber: Chamber, senator?: MemberId, positionVar = '?published') {
  return chamber === 'camera'
    ? '?ballot ocd:rif_votazione ?v; ocd:rif_deputato ?member; dc:type ?published . OPTIONAL { ?ballot dc:description ?reason }'
    : `?v ${positionVar} ${senator ? `<${senator.uri}>` : '?member'}.FILTER(${positionVar} IN(${senatePositionTerms}))`;
}

function selectedMemberPattern(
  chamber: Chamber,
  member: MemberId,
  term: number,
  projectPosition = true,
) {
  return chamber === 'senato'
    ? memberPattern(chamber, member, projectPosition ? '?published' : '?p')
    : `${memberPattern(chamber)} FILTER(?member = <${cameraDeputyPrefix(member)}${term}>)`;
}

// Camera publishes YYYYMMDD. Virtuoso can miscompare STR() dates with string literals.
const cameraDateNumber = '<http://www.w3.org/2001/XMLSchema#integer>(?rawDate)';

/** Resolve documented aliases without changing other case-sensitive publisher literals. */
export function normalizedOutcome(value: string) {
  switch (value.toLowerCase()) {
    case 'approved':
    case 'approvato':
    case 'approvata':
      return 'approved';
    case 'rejected':
    case 'respinto':
    case 'respinta':
      return 'rejected';
    default:
      return value;
  }
}

function votePattern(
  chamber: Chamber,
  filters: VoteFilters,
  member?: MemberId,
  projectPosition = false,
) {
  const camera = chamber === 'camera';
  const date = (value: string) =>
    camera ? String(Number(value.replaceAll('-', ''))) : rdfLiteral(value);
  const dateValue = camera ? cameraDateNumber : 'STR(?d)';
  const { term, date_from, date_to, outcome, kinds, phases } = filters;
  const boundedDate = Boolean(date_from || date_to);
  const patterns = [
    camera
      ? `?v a ocd:votazione; ocd:rif_leg <${cameraLegislatureUri(term)}> . OPTIONAL { ?v dc:date ?rawDate }`
      : boundedDate
        ? `?v a osr:Votazione;osr:legislatura ${term};osr:seduta ?s.?s osr:dataSeduta ?d.`
        : `?v a osr:Votazione;osr:legislatura ${term}.OPTIONAL{?v osr:seduta ?s.?s osr:dataSeduta ?d}`,
  ];
  if (!camera && date_from && date_to) {
    patterns.push(`FILTER(${dateValue}>=${date(date_from)}&&${dateValue}<=${date(date_to)})`);
  } else {
    if (date_from) patterns.push(`FILTER(${dateValue} >= ${date(date_from)})`);
    if (date_to) patterns.push(`FILTER(${dateValue} <= ${date(date_to)})`);
  }
  const hasLabel = !camera && Boolean(kinds?.length);
  if (kinds?.length) {
    if (camera) {
      patterns.push(
        `{ ${kinds.map((kind) => `{ ?v ocd:${kindFlags[kind]} ?flag . FILTER(STR(?flag) = "1" || STR(?flag) = "true") }`).join(' UNION ')} }`,
      );
    } else {
      patterns.push(
        `?v rdfs:label ?l.FILTER(REGEX(STR(?l),${rdfLiteral(kindLabelPattern(kinds))},"i"))`,
      );
    }
  }
  if (outcome) {
    const sourceValues =
      outcome === 'approved' || outcome === 'rejected'
        ? camera
          ? outcome === 'approved'
            ? ['1', 'true']
            : ['0', 'false']
          : outcome === 'approved'
            ? ['approvato']
            : ['respinto']
        : [outcome];
    const property = camera ? 'ocd:approvato' : 'osr:esito';
    patterns.push(
      camera
        ? `?v ${property} ?o . FILTER(STR(?o) IN (${sourceValues.map(rdfLiteral).join(', ')}))`
        : `?v ${property} ?o.FILTER(STR(?o) IN (${sourceValues.map(rdfLiteral).join(',')}))`,
    );
  }
  if (phases) patterns.push(filterBill(chamber, phases, term, hasLabel));
  if (member) patterns.push(selectedMemberPattern(chamber, member, term, projectPosition));
  return patterns.join(camera ? '\n' : ' ');
}

function buildVoteRootsQuery(
  chamber: Chamber,
  filters: VoteFilters,
  limit: number,
  after: VoteRoot | undefined,
  member: MemberId | undefined,
) {
  const camera = chamber === 'camera';
  const body = votePattern(chamber, filters, member, false);
  const boundedDate = Boolean(filters.date_from || filters.date_to);
  const sortDate = camera
    ? 'COALESCE(STR(?rawDate), "")'
    : boundedDate
      ? 'STR(?d)'
      : 'COALESCE(STR(?d),"")';
  const afterDate = camera
    ? String(Number(after?.date.replaceAll('-', '') ?? ''))
    : rdfLiteral(after?.date ?? '');
  const afterVote = after && parseVoteKey(after.key);
  const keyTie =
    afterVote?.chamber === chamber
      ? `STR(?v) < ${rdfLiteral(afterVote.uri)}`
      : camera
        ? 'true'
        : 'false';
  // At a date tie the two qualified key ranges are disjoint, with Senate keys first.
  const continuation = !after
    ? ''
    : camera
      ? `FILTER(COALESCE(${cameraDateNumber}, 0) < ${afterDate} || (COALESCE(${cameraDateNumber}, 0) = ${afterDate} && ${keyTie}))`
      : boundedDate
        ? `FILTER(STR(?d)<${afterDate}||(STR(?d)=${afterDate}&&${keyTie}))`
        : after.date === ''
          ? `FILTER(!BOUND(?d)&&${keyTie})`
          : `FILTER(!BOUND(?d)||STR(?d)<${afterDate}||(STR(?d)=${afterDate}&&${keyTie}))`;
  return buildVoteQuery(
    chamber,
    `DISTINCT ?v (${sortDate} AS ?orderDate)`,
    `${body}${continuation ? ` ${continuation}` : ''}`,
    `ORDER BY DESC(?orderDate) DESC(STR(?v)) LIMIT ${limit}`,
  );
}

function parseVoteRoots(chamber: Chamber, term: number, rows: Binding[]): VoteRoot[] {
  return rows.map((row) => {
    if (!row.v?.value || row.orderDate?.value === undefined) throw invalidVoteData(chamber);
    const vote = parseVoteKey(row.v.value);
    const date = row.orderDate.value ? isoDate(row.orderDate.value) : '';
    if (vote.chamber !== chamber || vote.legislature !== term || date === undefined)
      throw invalidVoteData(chamber);
    return { key: vote.key, date };
  });
}

/** Order vote roots by date descending, then chamber-qualified key descending. */
export function compareVoteRoots(left: VoteRoot, right: VoteRoot): number {
  if (left.date !== right.date) return left.date > right.date ? -1 : 1;
  return left.key === right.key ? 0 : left.key > right.key ? -1 : 1;
}

/** Retrieve distinct roots in descending source keyset order with one lookahead. */
export async function voteRoots(
  chamber: Chamber,
  filters: VoteFilters,
  limit: number,
  after: VoteRoot | undefined,
  member: MemberId | undefined,
  signal: AbortSignal,
): Promise<VoteRoot[]> {
  const single = buildVoteRootsQuery(chamber, filters, limit, after, member);
  if (
    chamber === 'senato' &&
    filters.phases &&
    filters.phases.length > 1 &&
    senateGetUrlLength(single) > senateGetUrlMaxBytes
  ) {
    const batches = batchSenateQuery(filters.phases, (phases) =>
      buildVoteRootsQuery(chamber, { ...filters, phases }, limit, after, member),
    );
    const results = await Promise.all(batches.map(({ query }) => select(chamber, query, signal)));
    const deduped = new Map<string, VoteRoot>();
    for (const { rows } of results) {
      for (const root of parseVoteRoots(chamber, filters.term, rows)) deduped.set(root.key, root);
    }
    return [...deduped.values()].sort(compareVoteRoots).slice(0, limit);
  }
  const { rows } = await select(chamber, single, signal);
  return parseVoteRoots(chamber, filters.term, rows);
}

function normalizedCameraPosition() {
  return cameraPositions.reduceRight((fallback, row) => {
    const condition = `STR(?published) = ${rdfLiteral(row.published_position)}${'published_reason' in row ? ` && COALESCE(STR(?reason), "") = ${rdfLiteral(row.published_reason)}` : ''}`;
    return `IF(${condition}, ${rdfLiteral(row.position)}, ${fallback})`;
  }, '"other"');
}

/** Count distinct source votes by position over exactly the root predicates. */
export async function summarizeVotes(
  chamber: Chamber,
  filters: VoteFilters,
  member: MemberId,
  signal: AbortSignal,
): Promise<PositionCount[]> {
  const pattern = votePattern(chamber, filters, member, true);
  const senate = chamber === 'senato';
  // Senate predicates already correspond to distinct normalized positions.
  const group = senate ? '?published' : '?position';
  const { rows } = await voteSelect(
    chamber,
    `${group} (COUNT(DISTINCT ?v) AS ?count)`,
    senate
      ? pattern
      : `{ SELECT ?v (${normalizedCameraPosition()} AS ?position) WHERE { ${pattern} } }`,
    signal,
    `GROUP BY ${group}`,
  );
  const totals = new Map<Position, number>();
  for (const row of rows) {
    const position = senate
      ? positionFromRow('senato', row)?.position
      : votePositions.find((candidate) => candidate === row.position?.value);
    const count = Number(row.count?.value);
    if (!position || !Number.isSafeInteger(count) || count < 0) throw invalidVoteData(chamber);
    totals.set(position, count);
  }
  return counts(totals);
}

export function combineCounts(parts: readonly PositionCount[][]): PositionCount[] {
  const totals = new Map<Position, number>();
  for (const part of parts) {
    for (const { count, position } of part)
      totals.set(position, (totals.get(position) ?? 0) + count);
  }
  return counts(totals);
}

/** Restrict a hydrated query to known canonical vote identities. */
export function voteSet(votes: readonly VoteKey[]) {
  if (votes[0]?.chamber === 'camera')
    return `VALUES ?v { ${votes.map(({ uri }) => `<${uri}>`).join(' ')} }`;
  return `FILTER(?v IN (${votes.map(({ uri }) => `<${uri}>`).join(', ')}))`;
}

/** Read only the positions of the member selected by a vote search. */
export function selectedMemberPositions(
  chamber: Chamber,
  votes: readonly VoteKey[],
  member: MemberId,
  term: number,
  signal: AbortSignal,
) {
  return voteSelect(
    chamber,
    'DISTINCT ?v ?published ?reason',
    `${selectedMemberPattern(chamber, member, term)} ${voteSet(votes)}`,
    signal,
  );
}
