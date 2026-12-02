/** @fileoverview Compile fixed source graph queries for votes and member positions. */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { type MemberId, parseVoteKey, type VoteKey } from './identifiers.js';
import { bundledReference, referencePrefixes } from './reference-data.js';
import { type Chamber, type SelectResult, select } from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';
import { type Position, type PositionCount, type voteKinds, votePositions } from './vote-schema.js';

const prefixes = referencePrefixes
  .map(({ prefix, namespace }) => `PREFIX ${prefix}: <${namespace}>`)
  .join('\n');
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
export const kindLabels = {
  final: '(^|[. :;-])(votazione finale|voto finale)([. :;-]|$)',
  confidence: '(^|[. :;-])(votazione questione di fiducia|questione di fiducia)([. :;-]|$)',
  secret: '(^|[. :;-])(votazione a scrutinio segreto|votazione segreta)([. :;-]|$)',
} as const;

const senatePositionPrefix = 'http://dati.senato.it/osr/';
const cameraPositions = bundledReference.vote_positions.filter((row) => row.chamber === 'camera');
const senatePositions = bundledReference.vote_positions.filter((row) => row.chamber === 'senato');
const senatePositionTerms = senatePositions
  .map(({ published_position }) => published_position)
  .join(', ');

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

/** Use the official named Camera graph and a Senate-compatible projection. */
export function voteSelect(
  chamber: Chamber,
  fields: string,
  body: string,
  signal: AbortSignal,
  tail = '',
) {
  const graph = chamber === 'camera' ? 'FROM <http://dati.camera.it/ocd/>' : '';
  return select(
    chamber,
    `${prefixes}\nSELECT ${fields} ${graph} WHERE { ${body} } ${tail}`,
    signal,
  );
}

export function invalidVoteData(chamber: Chamber) {
  return serviceUnavailable(`The ${chamber} source returned an invalid electronic vote record.`, {
    reason: 'upstream_invalid_response',
    chamber,
  });
}

export function isoDate(value: string) {
  return value.replace(/^(\d{4})(\d{2})(\d{2})$/u, '$1-$2-$3');
}

const numberPattern = '[1-9][0-9]*(-[A-Za-z][A-Za-z0-9]*(-[A-Za-z0-9]+)*)?';
const labelLead = {
  camera: '^( *DDL +| *A[.]?C[.]? *)',
  senato: '^ *Disegno di legge n[.]? *',
} as const;
// Require an explicit leading bill and a punctuation boundary before the vote title.
const labelTail = '( *[.]([ ]+|$)| +[-–] +| *$)';
const referenceBoundary = '[ ,;:/()–-]';
const anotherBill = '(DDL +|A[.]?C[.]? *|S[.] *|Disegno di legge n[.]? *)[1-9][0-9]*';

function labelBillPattern(chamber: Chamber, billNumber: string) {
  return `${labelLead[chamber]}(${billNumber})${labelTail}`;
}

export function billFromLabel(
  chamber: Chamber,
  term: number,
  label: string | undefined,
): string | undefined {
  if (!label) return;
  const match = new RegExp(labelBillPattern(chamber, numberPattern), 'iu').exec(label);
  if (
    !match ||
    new RegExp(`(^|${referenceBoundary})${anotherBill}`, 'iu').test(label.slice(match[0].length))
  )
    return;
  const number = match?.[chamber === 'camera' ? 2 : 1];
  return number ? `${term}:${chamber === 'camera' ? 'C' : 'S'}.${number}` : undefined;
}

const billLink = {
  camera: '?v ocd:rif_attoCamera ?linked .',
  senato:
    '?v osr:oggetto ?agenda . ?agenda osr:relativoA ?linked . ?linked osr:fase ?phase; osr:legislatura ?phaseTerm .',
} as const;

export function billLinkPattern(chamber: Chamber) {
  return billLink[chamber];
}

function filterBill(chamber: Chamber, phases: readonly BillPhase[]) {
  if (!phases.length) return 'FILTER(false)';
  const sameChamber = phases.filter((phase) => phase.chamber === chamber);
  const labelChecks = sameChamber.map(
    ({ number }) => `REGEX(STR(?billLabel), ${rdfLiteral(labelBillPattern(chamber, number))}, "i")`,
  );
  const choices = phases.flatMap((phase) =>
    chamber === 'camera'
      ? phase.chamber === 'camera' && phase.uri
        ? [`?linked = <${phase.uri}>`]
        : []
      : [
          `(STR(?phase) = ${rdfLiteral(phase.key.split(':')[1] ?? '')} && STR(?phaseTerm) = STR(?leg))`,
        ],
  );
  if (!choices.length && !labelChecks.length) return 'FILTER(false)';
  const property = chamber === 'camera' ? 'dc:description' : 'rdfs:label';
  const ambiguousLabel = `(.*${referenceBoundary})?${anotherBill}`;
  const sameTermLink = chamber === 'senato' ? 'FILTER(STR(?phaseTerm) = STR(?leg))' : '';
  const alternativeLink =
    chamber === 'camera'
      ? '?v ocd:rif_attoCamera ?anotherLink . FILTER(?anotherLink != ?linked)'
      : '?v osr:oggetto ?anotherAgenda . ?anotherAgenda osr:relativoA ?anotherLink . ?anotherLink osr:fase ?anotherPhase; osr:legislatura ?anotherTerm . FILTER(STR(?anotherTerm) = STR(?leg) && STR(?anotherPhase) != STR(?phase))';
  return `OPTIONAL { ${billLink[chamber]} ${sameTermLink} } OPTIONAL { ?v ${property} ?billLabel }
    OPTIONAL { ${alternativeLink} }
    FILTER(${choices.length ? `(BOUND(?linked) && !BOUND(?anotherLink) && (${choices.join(' || ')}))` : 'false'}${labelChecks.length ? ` || (!BOUND(?linked) && (${labelChecks.join(' || ')}) && !REGEX(STR(?billLabel), ${rdfLiteral(`${labelBillPattern(chamber, numberPattern)}${ambiguousLabel}`)}, "i"))` : ''})`;
}

/** Generate vote/member joins shared by root paging, counts and rosters. */
export function memberPattern(chamber: Chamber) {
  return chamber === 'camera'
    ? '?ballot ocd:rif_votazione ?v; ocd:rif_deputato ?member; dc:type ?published . OPTIONAL { ?ballot dc:description ?reason }'
    : `?v ?published ?member . FILTER(?published IN (${senatePositionTerms}))`;
}

function memberFilter(member: MemberId, term: number) {
  const uri =
    member.chamber === 'camera'
      ? `http://dati.camera.it/ocd/deputato.rdf/d${member.id}_${term}`
      : member.uri;
  return `FILTER(?member = <${uri}>)`;
}

function votePattern(chamber: Chamber, filters: VoteFilters, member?: MemberId) {
  const date = (value: string) =>
    rdfLiteral(chamber === 'camera' ? value.replaceAll('-', '') : value);
  const { term, date_from, date_to, outcome, kinds, phases } = filters;
  const patterns = [
    chamber === 'camera'
      ? `?v a ocd:votazione; ocd:rif_leg <http://dati.camera.it/ocd/legislatura.rdf/repubblica_${term}> . OPTIONAL { ?v dc:date ?rawDate }`
      : `?v a osr:Votazione; osr:legislatura ?leg . FILTER(STR(?leg) = ${rdfLiteral(String(term))}) OPTIONAL { ?v osr:seduta ?sitting . ?sitting osr:dataSeduta ?rawDate }`,
  ];
  if (date_from) patterns.push(`FILTER(STR(?rawDate) >= ${date(date_from)})`);
  if (date_to) patterns.push(`FILTER(STR(?rawDate) <= ${date(date_to)})`);
  if (kinds?.length) {
    if (chamber === 'camera') {
      patterns.push(
        `{ ${kinds.map((kind) => `{ ?v ocd:${kindFlags[kind]} ?flag . FILTER(STR(?flag) = "1" || STR(?flag) = "true") }`).join(' UNION ')} }`,
      );
    } else {
      patterns.push(
        `?v rdfs:label ?kindLabel . FILTER(${kinds.map((kind) => `REGEX(STR(?kindLabel), ${rdfLiteral(kindLabels[kind])}, "i")`).join(' || ')})`,
      );
    }
  }
  if (outcome) {
    const sourceValues =
      outcome === 'approved' || outcome === 'rejected'
        ? chamber === 'camera'
          ? outcome === 'approved'
            ? ['1', 'true']
            : ['0', 'false']
          : outcome === 'approved'
            ? ['approvato']
            : ['respinto']
        : [outcome];
    const property = chamber === 'camera' ? 'ocd:approvato' : 'osr:esito';
    patterns.push(
      `?v ${property} ?outcome . FILTER(STR(?outcome) IN (${sourceValues.map(rdfLiteral).join(', ')}))`,
    );
  }
  if (phases) patterns.push(filterBill(chamber, phases));
  if (member) patterns.push(memberPattern(chamber), memberFilter(member, term));
  return patterns.join('\n');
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
  const body = votePattern(chamber, filters, member);
  const sortDate = 'COALESCE(STR(?rawDate), "")';
  const afterDate = after && (chamber === 'camera' ? after.date.replaceAll('-', '') : after.date);
  const afterVote = after && parseVoteKey(after.key);
  // At a date tie the two qualified key ranges are disjoint, with Senate keys first.
  const continuation = after
    ? `FILTER(${sortDate} < ${rdfLiteral(afterDate ?? '')} || (${sortDate} = ${rdfLiteral(afterDate ?? '')} && ${afterVote?.chamber === chamber ? `STR(?v) < ${rdfLiteral(afterVote.uri)}` : chamber === 'camera' ? 'true' : 'false'}))`
    : '';
  const { rows } = await voteSelect(
    chamber,
    `DISTINCT ?v (${sortDate} AS ?orderDate)`,
    `${body} ${continuation}`,
    signal,
    `ORDER BY DESC(?orderDate) DESC(?v) LIMIT ${limit}`,
  );
  return rows.map((row) => {
    if (!row.v?.value || row.orderDate?.value === undefined) throw invalidVoteData(chamber);
    const vote = parseVoteKey(row.v.value);
    const date = isoDate(row.orderDate.value);
    if (
      vote.chamber !== chamber ||
      vote.legislature !== filters.term ||
      (date && !z.iso.date().safeParse(date).success)
    )
      throw invalidVoteData(chamber);
    return { key: vote.key, date };
  });
}

function normalizedPosition(chamber: Chamber) {
  const rules = chamber === 'camera' ? cameraPositions : senatePositions;
  return rules.reduceRight((fallback, row) => {
    const condition =
      chamber === 'camera'
        ? `STR(?published) = ${rdfLiteral(row.published_position)}${'published_reason' in row ? ` && COALESCE(STR(?reason), "") = ${rdfLiteral(row.published_reason)}` : ''}`
        : `?published = ${row.published_position}`;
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
  const expression = normalizedPosition(chamber);
  const { rows } = await voteSelect(
    chamber,
    '?position (COUNT(DISTINCT ?v) AS ?count)',
    `{ SELECT ?v (${expression} AS ?position) WHERE { ${votePattern(chamber, filters, member)} } }`,
    signal,
    'GROUP BY ?position',
  );
  const totals = new Map<Position, number>();
  for (const row of rows) {
    const position = votePositions.find((candidate) => candidate === row.position?.value);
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
    `${memberPattern(chamber)} ${voteSet(votes)} ${memberFilter(member, term)}`,
    signal,
  );
}
