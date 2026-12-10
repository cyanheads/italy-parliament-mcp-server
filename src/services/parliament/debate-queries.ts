/** @fileoverview Select ordered debate roots and retrieve the associated source statements. */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import type { BillIdentity } from './bill-index.js';
import { cameraWhere, chamberWhere, keysetAfter } from './camera-sparql.js';
import type { DebateInput } from './debate-schema.js';
import {
  cameraBillUriVariants,
  cameraDeputyPrefix,
  cameraLegislatureUri,
  isoDate,
  type Legislature,
  type MemberId,
  parseBillKey,
} from './identifiers.js';
import { legislatures } from './reference-data.js';
import {
  batchSenateQuery,
  type Chamber,
  type RdfTerm,
  select,
  senateGetUrlLength,
  senateGetUrlMaxBytes,
} from './sparql-client.js';
import { rdfLiteral, searchTerms } from './sparql-literal.js';

const ocd = 'http://dati.camera.it/ocd/';
const osr = 'http://dati.senato.it/';
const senateRootPrefixes = `PREFIX osr:<${osr}osr/>`;
const senatePrefixes = `PREFIX osr:<${osr}osr/> PREFIX rdfs:<http://www.w3.org/2000/01/rdf-schema#>`;
const prefixes = `PREFIX ocd:<${ocd}> PREFIX osr:<${osr}osr/> PREFIX dc:<http://purl.org/dc/elements/1.1/> PREFIX rdfs:<http://www.w3.org/2000/01/rdf-schema#> PREFIX foaf:<http://xmlns.com/foaf/0.1/>`;
const rootPrefixes = { camera: `${ocd}discussione.rdf/`, senato: `${osr}intervento/` };
const cameraDateNumber = '<http://www.w3.org/2001/XMLSchema#integer>(?day)';
export const debateAfter = z.strictObject({
  date: z.union([z.literal(''), z.iso.date()]),
  key: z.string().regex(/^(camera|senato):[\w.-]+$/u),
});
export type DebateAfter = z.infer<typeof debateAfter>;

export type DebateBinding = Record<string, RdfTerm>;
export interface DebateRoot {
  chamber: Chamber;
  id: string;
  legislature: Legislature;
  position: DebateAfter;
  sitting: string;
}

export function invalidDebateData(chamber: Chamber): never {
  throw serviceUnavailable(`The ${chamber} endpoint returned an invalid debate record.`, {
    chamber,
    reason: 'upstream_invalid_response',
  });
}

function token(chamber: Chamber, uri: string, prefix: string) {
  const id = uri.slice(prefix.length);
  if (!uri.startsWith(prefix) || !/^[\w.-]+$/u.test(id)) invalidDebateData(chamber);
  return id;
}

export function debateRecordKey(chamber: Chamber, uri: string, prefix: string) {
  return `${chamber}:${token(chamber, uri, prefix)}`;
}

function billFilter(chamber: Chamber, bill?: BillIdentity, senateUris?: readonly string[]) {
  if (!bill) return '';
  const phases = bill.phases.filter((phase) => phase.chamber === chamber);
  if (!phases.length) return 'FILTER(false)';
  if (chamber === 'camera') {
    const ids = [
      ...new Set(
        phases.flatMap(({ key }) => {
          const uri = parseBillKey(key).uri;
          return uri ? cameraBillUriVariants(uri).map((variant) => `<${variant}>`) : [];
        }),
      ),
    ];
    return `?debate ocd:rif_attoCamera ?selectedBill . FILTER(?selectedBill IN (${ids.join(', ')}))`;
  }
  const ids = (senateUris ?? phases.map(({ uri }) => uri)).map(
    (uri) => `<${osr}ddl/${token('senato', uri, `${osr}ddl/`)}>`,
  );
  return `?root osr:oggetto ?billAgenda . ?billAgenda osr:relativoA ?selectedBill . FILTER(?selectedBill IN (${ids.join(', ')}))`;
}

function cameraPattern(
  input: DebateInput,
  term?: Legislature,
  speaker?: MemberId,
  sitting?: string,
) {
  const clauses = [
    '?debate a ocd:dibattito ; ocd:rif_discussione ?root ; ocd:rif_leg ?term . ?root ocd:rif_seduta ?sitting .',
  ];
  if (term !== undefined) clauses.push(`FILTER(?term = <${cameraLegislatureUri(term)}>)`);
  if (sitting) clauses.push(`FILTER(?sitting = <${sitting}>)`);
  if (speaker)
    clauses.push(
      '?root ocd:rif_intervento/ocd:rif_deputato ?selectedSpeaker .',
      `FILTER(STRSTARTS(STR(?selectedSpeaker), ${rdfLiteral(cameraDeputyPrefix(speaker))}))`,
    );
  if (input.query) {
    clauses.push('?root dc:title ?searchTitle .');
    for (const term of searchTerms(input.query))
      clauses.push(`FILTER(CONTAINS(LCASE(STR(?searchTitle)), ${rdfLiteral(term)}))`);
  }
  return clauses.join(' ');
}

function senatePattern(term?: Legislature, speaker?: MemberId) {
  return [
    '?root a osr:Intervento ; osr:seduta ?sitting . ?sitting osr:legislatura ?term . OPTIONAL { ?sitting osr:dataSeduta ?day }',
    speaker ? `<${speaker.uri}> osr:interviene ?root .` : '?speaker osr:interviene ?root .',
    term === undefined ? '' : `FILTER(STR(?term) = ${rdfLiteral(String(term))})`,
  ].join(' ');
}

function cameraDatePattern(input: DebateInput, after: DebateAfter | undefined, last: string) {
  // Virtuoso can misproject a COALESCE of optional dates in a sorted, filtered root query.
  const missingSitting = 'FILTER NOT EXISTS { ?sitting dc:date ?publishedDay }';
  const undated = `${missingSitting} FILTER NOT EXISTS { ?debate ocd:startDate ?startDay }`;
  const bounded = input.date_from !== undefined || input.date_to !== undefined;
  if (after && !after.date)
    return bounded ? 'FILTER(false)' : `${undated} FILTER(STR(?root) < ${last})`;

  const dated = `{ ?sitting dc:date ?day } UNION { ?debate ocd:startDate ?day . ${missingSitting} }`;
  const clauses = [bounded ? dated : `${dated} UNION { ${undated} }`];
  const date = (iso: string) => Number(iso.replaceAll('-', ''));
  if (input.date_from) clauses.push(`FILTER(${cameraDateNumber} >= ${date(input.date_from)})`);
  if (input.date_to) clauses.push(`FILTER(${cameraDateNumber} <= ${date(input.date_to)})`);
  if (after) {
    // The gateway refuses comparison chains over cast and STR(…) results, so both are bound first.
    const day = date(after.date);
    clauses.push(
      `BIND(${cameraDateNumber} AS ?dayNumber) BIND(STR(?root) AS ?rootKey) FILTER(${bounded ? '' : '!BOUND(?day) || '}?dayNumber < ${day} || (?dayNumber = ${day} && ?rootKey < ${last}))`,
    );
  }
  return clauses.join(' ');
}

function buildDebateRootsQuery(
  chamber: Chamber,
  input: DebateInput,
  filters: { term?: Legislature; speaker?: MemberId; sitting?: string; bill?: BillIdentity },
  after: DebateAfter | undefined,
  limit: number,
  senateUris?: readonly string[],
) {
  const camera = chamber === 'camera';
  const clauses = [
    camera
      ? cameraPattern(input, filters.term, filters.speaker, filters.sitting)
      : senatePattern(filters.term, filters.speaker),
    billFilter(chamber, filters.bill, senateUris),
  ];
  const last = after ? rdfLiteral(rootPrefixes[chamber] + after.key.slice(chamber.length + 1)) : '';
  const day = camera ? cameraDateNumber : 'COALESCE(STR(?day), "")';
  if (camera) {
    clauses.push(cameraDatePattern(input, after, last));
  } else {
    if (input.date_from) clauses.push(`FILTER(${day} >= ${rdfLiteral(input.date_from)})`);
    if (input.date_to)
      clauses.push(`FILTER(${day} != "" && ${day} <= ${rdfLiteral(input.date_to)})`);
    if (after) {
      const date = rdfLiteral(after.date);
      clauses.push(`FILTER(${day} < ${date} || (${day} = ${date} && STR(?root) < ${last}))`);
    }
  }
  const queryPrefixes = camera ? prefixes : senateRootPrefixes;
  const body = clauses.filter(Boolean).join(' ');
  return `${queryPrefixes} SELECT DISTINCT ?root ?term ?sitting ?day ${chamberWhere(chamber, body)} ORDER BY DESC(${day}) DESC(STR(?root)) LIMIT ${limit}`;
}

function parseDebateRoots(chamber: Chamber, rows: DebateBinding[]): DebateRoot[] {
  const camera = chamber === 'camera';
  return rows.map((row) => {
    const id = row.root?.value;
    const sitting = row.sitting?.value;
    const rawTerm = row.term?.value;
    if (!id || !sitting || !rawTerm) invalidDebateData(chamber);
    const legislature = legislatures.find(
      ({ legislature }) =>
        rawTerm === (camera ? cameraLegislatureUri(legislature) : String(legislature)),
    )?.legislature;
    const date = row.day?.value ? isoDate(row.day.value) : '';
    if (legislature === undefined || date === undefined) invalidDebateData(chamber);
    return {
      chamber,
      id,
      legislature,
      sitting,
      position: { date, key: debateRecordKey(chamber, id, rootPrefixes[chamber]) },
    };
  });
}

/** Order debate roots by sitting date descending, then chamber-qualified key descending. */
export function compareDebates(left: DebateRoot, right: DebateRoot): number {
  const { date, key } = left.position;
  const other = right.position;
  if (date !== other.date) return date > other.date ? -1 : 1;
  return key === other.key ? 0 : key > other.key ? -1 : 1;
}

/** Read one extra root per source for continuation, without expanding speakers or documents. */
export async function selectDebateRoots(
  chamber: Chamber,
  input: DebateInput,
  filters: { term?: Legislature; speaker?: MemberId; sitting?: string; bill?: BillIdentity },
  after: DebateAfter | undefined,
  limit: number,
  signal: AbortSignal,
): Promise<DebateRoot[]> {
  const single = buildDebateRootsQuery(chamber, input, filters, after, limit);
  const senateBillUris =
    chamber === 'senato' && filters.bill
      ? filters.bill.phases.filter((phase) => phase.chamber === 'senato').map(({ uri }) => uri)
      : [];
  if (senateBillUris.length > 1 && senateGetUrlLength(single) > senateGetUrlMaxBytes) {
    const batches = batchSenateQuery(senateBillUris, (uris) =>
      buildDebateRootsQuery(chamber, input, filters, after, limit, uris),
    );
    const results = await Promise.all(batches.map(({ query }) => select(chamber, query, signal)));
    const deduped = new Map<string, DebateRoot>();
    for (const { rows } of results) {
      for (const root of parseDebateRoots(chamber, rows)) deduped.set(root.id, root);
    }
    return [...deduped.values()].sort(compareDebates).slice(0, limit);
  }
  const { rows } = await select(chamber, single, signal);
  return parseDebateRoots(chamber, rows);
}

/** Build the Senate debate-detail query for a root batch so callers can bound GET URL length. */
export function buildSenateDebateDetailsQuery(roots: readonly DebateRoot[]) {
  const ids = roots.map(({ id }) => `<${id}>`).join(', ');
  return `${senatePrefixes} SELECT DISTINCT ?root ?number ?senator ?name ?agenda ?agendaTitle ?phase ?phaseTerm WHERE { FILTER(?root IN (${ids})) ?root osr:seduta ?sitting . ?senator osr:interviene ?root . OPTIONAL { ?sitting osr:numeroSeduta ?number } OPTIONAL { ?senator rdfs:label ?name } OPTIONAL { ?root osr:oggetto ?agenda . OPTIONAL { ?agenda rdfs:label ?agendaTitle } OPTIONAL { ?agenda osr:relativoA ?ddl . ?ddl osr:fase ?phase ; osr:legislatura ?phaseTerm } } }`;
}

/** Read statements for emitted roots only. Senate GET batches stay within the URL budget. */
export function debateDetails(chamber: Chamber, roots: DebateRoot[], signal: AbortSignal) {
  if (chamber === 'senato') return select(chamber, buildSenateDebateDetailsQuery(roots), signal);
  const ids = roots.map(({ id }) => `<${id}>`).join(', ');
  return select(
    chamber,
    `${prefixes} SELECT DISTINCT ?root ?kind ?value ${cameraWhere(`
    FILTER(?root IN (${ids}))
    { ?root dc:title ?value . BIND("title" AS ?kind) }
    UNION { ?debate ocd:rif_discussione ?root ; ocd:rif_attoCamera ?value . BIND("bill" AS ?kind) }
    UNION { ?root dc:relation ?value . BIND("discussion_link" AS ?kind) }
    UNION {
      ?root ocd:rif_seduta ?sitting . ?sitting ?predicate ?value .
      BIND(REGEX(STR(?value), "^https?://([^/]+[.])?camera[.]it/","i") AS ?cameraLink)
      FILTER(?predicate IN (dc:identifier, ocd:rif_organo) || ?cameraLink)
      BIND(IF(?predicate = dc:identifier, "number", IF(?predicate = ocd:rif_organo, "committee", "sitting_link")) AS ?kind)
    }`)}`,
    signal,
  );
}

/** Page Camera interventions by parent and intervention IRI, retaining every published identity and link. */
export async function cameraInterventions(roots: DebateRoot[], signal: AbortSignal) {
  const ids = roots.map(({ id }) => `<${id}>`).join(', ');
  const rows: DebateBinding[] = [];
  let after: readonly [root: string, intervention: string] | undefined;
  const pageSize = 500;
  for (;;) {
    // The gateway refuses CONCAT, so the page key is the (root, intervention) tuple.
    const continuation = after
      ? `FILTER(${keysetAfter([
          ['?rootKey', after[0]],
          ['?interventionKey', after[1]],
        ])})`
      : '';
    const page = await select(
      'camera',
      `${prefixes}
      SELECT DISTINCT ?root ?intervention ?deputy ?government ?title ?url ?first ?last ?governmentName ?deputyPerson ?governmentPerson ?rootKey ?interventionKey ${cameraWhere(`
        { SELECT DISTINCT ?root ?intervention ?rootKey ?interventionKey WHERE {
          ?root ocd:rif_intervento ?intervention . FILTER(?root IN (${ids}))
          BIND(STR(?root) AS ?rootKey) BIND(STR(?intervention) AS ?interventionKey) ${continuation}
        } ORDER BY ?rootKey ?interventionKey LIMIT ${pageSize} }
        OPTIONAL {
          ?intervention ocd:rif_deputato ?deputy .
          OPTIONAL { ?deputy foaf:firstName ?first ; foaf:surname ?last }
          OPTIONAL { ?deputy ocd:rif_persona ?deputyPerson }
        }
        OPTIONAL {
          ?intervention ocd:rif_membroGoverno ?government .
          OPTIONAL { ?government rdfs:label ?governmentName }
          OPTIONAL { ?government ocd:rif_persona ?governmentPerson }
        }
        OPTIONAL { ?intervention dc:title ?title }
        OPTIONAL { ?intervention dc:relation ?url }`)}
      ORDER BY ?rootKey ?interventionKey`,
      signal,
    );
    if (page.rows.length === 0) return rows;
    if (page.rows.length === 10_000) invalidDebateData('camera');
    rows.push(...page.rows);
    const last = page.rows.at(-1);
    if (!last?.root || !last.intervention) invalidDebateData('camera');
    const next = [last.root.value, last.intervention.value] as const;
    if (after && (next[0] < after[0] || (next[0] === after[0] && next[1] <= after[1])))
      invalidDebateData('camera');
    if (
      new Set(page.rows.map((row) => `${row.root?.value}|${row.intervention?.value}`)).size <
      pageSize
    )
      return rows;
    after = next;
  }
}
