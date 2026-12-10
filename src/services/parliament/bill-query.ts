/** @fileoverview Source contracts, date ordering, and safe query terms for bill adapters. */
import { serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import type { SearchBillsInput } from './bill-schema.js';
import { cameraWhere, ifBound, keysetAfter } from './camera-sparql.js';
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
const billExtraPrefixes = [prefixDeclaration('iter', senateIterPrefix)];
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

/**
 * String-literal root filter for Senate ddl URIs. The Senate gateway refuses an IRI root filter
 * (`ddl:N` or `<…>`) beside the CONCAT ?sort projection of a collection query.
 */
export function senateDdlBatch(uris: readonly string[]): string {
  for (const uri of uris) {
    const id = uri.slice(senateDdlPrefix.length);
    if (!uri.startsWith(senateDdlPrefix) || !/^\d+$/u.test(id)) invalidBillData('senato');
  }
  return `FILTER(STR(?root) IN (${uris.map((uri) => rdfLiteral(uri)).join(',')}))`;
}

const collectionPageRows = 500;
/** Rows Virtuoso sorts for one query; a page past this window fails upstream. */
const senateSortWindowRows = 10_000;
/** OFFSET of the deepest Senate collection page inside the sorted window. */
export const senateCollectionLastOffset = senateSortWindowRows - collectionPageRows;

/**
 * Build one Senate collection page: the page-1 query at a row OFFSET. Ordering by ?sort and then
 * by every projected field makes the order total, so rows sharing a ?sort value neither repeat
 * nor drop out at a page boundary.
 */
export function senateCollectionQuery(columns: string, pattern: string, offset = 0): string {
  const fields = `?root ${columns}`;
  const components = fields.split(' ').map((variable) => `COALESCE(STR(${variable}),"")`);
  const body = `SELECT DISTINCT ${fields} (CONCAT(${components.join(',"|",')}) AS ?sort) WHERE{${pattern}} ORDER BY ?sort ${fields} LIMIT ${collectionPageRows}${offset ? ` OFFSET ${offset}` : ''}`;
  return `${prefixesFor(body)} ${body}`;
}

/**
 * Build one Camera collection page, continuing after a key tuple, where `previous` is the last
 * row's keys joined with spaces.
 */
function buildBillCollectionQuery(columns: string, pattern: string, previous?: string): string {
  const fields = `?root ${columns}`;
  // The gateway refuses CONCAT. Each field gets its own ENCODE_FOR_URI key, which never holds `/`.
  const variables = fields.split(' ');
  const keys = variables.map((_, index) => `?k${index}`);
  const binds = variables
    .map(
      (variable, index) =>
        `BIND(${ifBound(variable, `ENCODE_FOR_URI(STR(${variable}))`)} AS ?k${index})`,
    )
    .join(' ');
  const after =
    previous === undefined
      ? ''
      : `FILTER(${keysetAfter(previous.split(' ').map((value, index) => [`?k${index}`, value] as const))})`;
  return `${billPrefixes} SELECT DISTINCT ${fields} ${keys.join(' ')} ${cameraWhere(`${pattern} ${binds} ${after}`)} ORDER BY ${keys.join(' ')} LIMIT 500`;
}

/** SPARQL ENCODE_FOR_URI: percent-encode everything outside the RFC 3986 unreserved set. */
function encodeForUri(value: string): string {
  return encodeURIComponent(value.toWellFormed()).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Read every Camera collection page by key tuple, then restore the published row order: ascending
 * by the encoded field values joined with `/`, the order of the former single CONCAT sort key.
 */
async function readCameraCollection(
  columns: string,
  pattern: string,
  signal: AbortSignal,
): Promise<Map<string, BillBindings[]>> {
  const fields = `?root ${columns}`.split(' ').map((variable) => variable.slice(1));
  const collected: BillBindings[] = [];
  let previous: string | undefined;
  for (;;) {
    const { rows } = await select(
      'camera',
      buildBillCollectionQuery(columns, pattern, previous),
      signal,
      billDetailCache,
    );
    collected.push(...rows);
    if (rows.length < 500) break;
    const last = rows.at(-1);
    const keys = fields.map((_, index) => last?.[`k${index}`]?.value);
    if (keys.some((key) => key === undefined)) invalidBillData('camera');
    // Encoded keys never contain a space, so the joined string orders like the key tuple.
    const next = keys.join(' ');
    if (previous !== undefined && next <= previous) invalidBillData('camera');
    previous = next;
  }
  const published = (row: BillBindings) =>
    fields.map((field) => encodeForUri(row[field]?.value ?? '')).join('/');
  const ordered = collected
    .map((row) => ({ row, key: published(row) }))
    .sort((a, b) => (a.key < b.key ? -1 : Number(a.key > b.key)))
    .map(({ row }) => row);
  return Map.groupBy(ordered, (row) => row.root?.value || invalidBillData('camera'));
}

function senateCollectionTooLarge(): never {
  throw serviceUnavailable(
    `The senato endpoint published more than ${senateSortWindowRows.toLocaleString('en-US')} rows for one bill collection.`,
    {
      chamber: 'senato',
      reason: 'upstream_response_too_large',
      recovery: {
        hint: 'Query the phase record with itparl_query_sparql, paging with a continuation filter.',
      },
    },
  );
}

/**
 * Read a Senate collection by OFFSET pages of one ordered query. A continuation page must start
 * at or after the previous page's last ?sort without repeating an earlier row (rows may share a
 * ?sort value); a collection that fills the last page of the sorted window cannot be read whole.
 * A continuation page is cached under the row the page before it ended on, so a refetched page
 * that now ends elsewhere is never joined to a page that continued an older one.
 */
async function readSenateCollection(columns: string, pattern: string, signal: AbortSignal) {
  const fields = ['root', ...columns.split(' ').map((variable) => variable.slice(1))];
  const rowKey = (row: BillBindings) => JSON.stringify(fields.map((field) => row[field]));
  const collected: BillBindings[] = [];
  const earlier = new Set<string>();
  let boundary: string | undefined;
  let cacheScope = '';
  for (let offset = 0; ; offset += collectionPageRows) {
    if (offset > senateCollectionLastOffset) senateCollectionTooLarge();
    const { rows } = await select(
      'senato',
      senateCollectionQuery(columns, pattern, offset),
      signal,
      { ...billDetailCache, cacheScope },
    );
    if (boundary !== undefined && rows.length) {
      const first = rows[0]?.sort?.value;
      if (first === undefined || first < boundary || rows.some((row) => earlier.has(rowKey(row))))
        invalidBillData('senato');
    }
    collected.push(...rows);
    if (rows.length < collectionPageRows)
      return Map.groupBy(collected, (row) => row.root?.value || invalidBillData('senato'));
    const last = rows.at(-1);
    boundary = last?.sort?.value;
    if (!last || boundary === undefined) invalidBillData('senato');
    cacheScope = rowKey(last);
    for (const row of rows) earlier.add(rowKey(row));
  }
}

/** Read nested collections: Senate by OFFSET pages, Camera by key-tuple continuation. */
export function readBillCollection(
  chamber: Chamber,
  columns: string,
  pattern: string,
  signal: AbortSignal,
): Promise<Map<string, BillBindings[]>> {
  return chamber === 'senato'
    ? readSenateCollection(columns, pattern, signal)
    : readCameraCollection(columns, pattern, signal);
}
