/** @fileoverview Source contracts, date ordering, and safe query terms for bill adapters. */
import { serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import type { SearchBillsInput } from './bill-schema.js';
import { isoDate } from './identifiers.js';
import {
  type Chamber,
  prefixDeclaration,
  type RdfTerm,
  select,
  sparqlPrefixes,
} from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';

export const ocd = 'http://dati.camera.it/ocd/';
export const osr = 'http://dati.senato.it/osr/';
export const cameraActPrefix = `${ocd}attocamera.rdf/ac`;
export const senateDdlPrefix = 'http://dati.senato.it/ddl/';
export const senateIterPrefix = 'http://dati.senato.it/iterDdl/';
const billExtraPrefixes = [
  prefixDeclaration('ddl', senateDdlPrefix),
  prefixDeclaration('iter', senateIterPrefix),
];
export const billPrefixes = `PREFIX ocd:<${ocd}> PREFIX osr:<${osr}> PREFIX dc:<http://purl.org/dc/elements/1.1/> PREFIX dcterms:<http://purl.org/dc/terms/> PREFIX owl:<http://www.w3.org/2002/07/owl#> PREFIX rdfs:<http://www.w3.org/2000/01/rdf-schema#> PREFIX foaf:<http://xmlns.com/foaf/0.1/>`;
export const billDetailCache = { ttlMs: 6 * 60 * 60 * 1000 };

/** Emit only the PREFIX declarations referenced in a SPARQL query body. */
export function prefixesFor(body: string): string {
  return sparqlPrefixes(body, billExtraPrefixes);
}

export type BillBindings = Record<string, RdfTerm>;
export type BillFilters = Omit<SearchBillsInput, 'cursor' | 'limit' | 'legislature'>;
export type BillOrder = readonly [date: string, uri: string];

export function invalidBillSelector(field: string, message: string, topic = 'identifiers') {
  return validationError(message, {
    reason: 'invalid_selector',
    field,
    recovery: { hint: `Call itparl_list_reference with ${topic} for accepted values.` },
  });
}

export function invalidBillData(chamber: Chamber): never {
  throw serviceUnavailable(`The ${chamber} endpoint returned an invalid bill record.`, {
    chamber,
    reason: 'upstream_invalid_response',
  });
}

export function textField(row: BillBindings, key: string): string | undefined {
  const value = row[key]?.value;
  return value?.trim() ? value : undefined;
}

export function billDate(row: BillBindings, key: string): string | undefined {
  return isoDate(textField(row, key)?.trim());
}

export function dateFilters(filters: BillFilters, term: string): string {
  return [
    filters.date_from && `${term}>=${rdfLiteral(filters.date_from)}`,
    filters.date_to &&
      `${filters.date_from ? '' : `${term}!=""&&`}${term}<=${rdfLiteral(filters.date_to)}`,
  ]
    .filter(Boolean)
    .join('&&');
}

export function billAfter(after: BillOrder | undefined, date: string, root = 'STR(?root)'): string {
  if (!after) return '';
  const [time, uri] = after.map(rdfLiteral);
  return `(${date}<${time}||(${date}=${time}&&${root}<${uri}))`;
}

export function compareBillOrder(a: BillOrder, b: BillOrder): number {
  for (const i of [0, 1] as const) {
    if (a[i] !== b[i]) return a[i] > b[i] ? -1 : 1;
  }
  return 0;
}

export function uniqueRecords<T>(records: T[]): T[] {
  return [...new Map(records.map((item) => [JSON.stringify(item), item])).values()];
}

/** Case-insensitive phase key filter for Senate osr:fase joins. */
export function lowerBillBatch(values: readonly string[], variable: string): string {
  return `FILTER(LCASE(STR(?${variable})) IN (${values.map((value) => rdfLiteral(value.toLowerCase())).join(',')}))`;
}

/** Compact prefixed-name filter for Senate ddl URIs. */
export function senateDdlBatch(uris: readonly string[], variable = 'root'): string {
  const terms = uris.map((uri) => {
    const id = uri.slice(senateDdlPrefix.length);
    if (!uri.startsWith(senateDdlPrefix) || !/^\d+$/u.test(id)) invalidBillData('senato');
    return `ddl:${id}`;
  });
  return `FILTER(?${variable} IN (${terms.join(',')}))`;
}

/** Build one page query for a bill collection, using subquery ?sort continuation on Senate. */
export function buildBillCollectionQuery(
  chamber: Chamber,
  columns: string,
  pattern: string,
  previous?: string,
): string {
  const fields = `?root ${columns}`;
  if (chamber === 'senato') {
    const components = fields.split(' ').map((variable) => `COALESCE(STR(${variable}),"")`);
    const sort = `CONCAT(${components.join(',"|",')})`;
    const inner = `SELECT DISTINCT ${fields} (${sort} AS ?sort) WHERE{${pattern}}`;
    const body =
      previous === undefined
        ? `${inner} ORDER BY ?sort LIMIT 500`
        : `SELECT ${fields} ?sort WHERE{{${inner}}FILTER(?sort>${rdfLiteral(previous)})} ORDER BY ?sort LIMIT 500`;
    return `${prefixesFor(body)} ${body}`;
  }
  const components = fields
    .split(' ')
    .map((variable) => `COALESCE(ENCODE_FOR_URI(STR(${variable})), "")`);
  const sort = `CONCAT(${components.join(', "/", ')})`;
  const after = previous === undefined ? '' : `FILTER(${sort} > ${rdfLiteral(previous)})`;
  return `${billPrefixes} SELECT DISTINCT ${fields} (${sort} AS ?sort) FROM <${ocd}> WHERE { ${pattern} ${after} } ORDER BY ?sort LIMIT 500`;
}

/** Read nested collections using published field tuples as opaque continuation keys. */
export async function readBillCollection(
  chamber: Chamber,
  columns: string,
  pattern: string,
  signal: AbortSignal,
): Promise<Map<string, BillBindings[]>> {
  const collected: BillBindings[] = [];
  let previous: string | undefined;
  for (;;) {
    const { rows } = await select(
      chamber,
      buildBillCollectionQuery(chamber, columns, pattern, previous),
      signal,
      billDetailCache,
    );
    collected.push(...rows);
    if (rows.length < 500)
      return Map.groupBy(collected, (row) => row.root?.value || invalidBillData(chamber));
    const last = rows.at(-1)?.sort?.value;
    if (!last || (previous !== undefined && last <= previous)) invalidBillData(chamber);
    previous = last;
  }
}
