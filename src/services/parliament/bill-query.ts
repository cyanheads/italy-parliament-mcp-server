/** @fileoverview Source contracts, date ordering, and safe query terms for bill adapters. */
import { serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import type { SearchBillsInput } from './bill-schema.js';
import type { Legislature } from './identifiers.js';
import { type Chamber, type RdfTerm, select } from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';

export const ocd = 'http://dati.camera.it/ocd/';
export const osr = 'http://dati.senato.it/osr/';
export const cameraActPrefix = `${ocd}attocamera.rdf/ac`;
export const senateDdlPrefix = 'http://dati.senato.it/ddl/';
export const senateIterPrefix = 'http://dati.senato.it/iterDdl/';
export const billPrefixes = `PREFIX ocd:<${ocd}> PREFIX osr:<${osr}> PREFIX dc:<http://purl.org/dc/elements/1.1/> PREFIX dcterms:<http://purl.org/dc/terms/> PREFIX owl:<http://www.w3.org/2002/07/owl#> PREFIX rdfs:<http://www.w3.org/2000/01/rdf-schema#> PREFIX foaf:<http://xmlns.com/foaf/0.1/>`;
export const billDetailCache = { ttlMs: 6 * 60 * 60 * 1000 };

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

export function cameraLegislature(term: Legislature): string {
  const name =
    typeof term === 'number'
      ? `repubblica_${String(term).padStart(2, '0')}`
      : term.startsWith('k')
        ? `regno_${term.slice(1).padStart(2, '0')}`
        : term;
  return `${ocd}legislatura.rdf/${name}`;
}

export function textField(row: BillBindings, key: string): string | undefined {
  const value = row[key]?.value;
  return value?.trim() ? value : undefined;
}

export function billDate(row: BillBindings, key: string): string | undefined {
  const value = textField(row, key)?.trim();
  return z.iso.date().safeParse(value?.replace(/^(\d{4})(\d{2})(\d{2})$/u, '$1-$2-$3')).data;
}

export function dateFilters(filters: BillFilters, term: string): string {
  return [
    filters.date_from && `FILTER(${term} >= ${rdfLiteral(filters.date_from)})`,
    filters.date_to && `FILTER(${term} != "" && ${term} <= ${rdfLiteral(filters.date_to)})`,
  ]
    .filter(Boolean)
    .join(' ');
}

export function billAfter(after: BillOrder | undefined, date: string, root = 'STR(?root)'): string {
  if (!after) return '';
  const [time, uri] = after.map(rdfLiteral);
  return `FILTER(${date} < ${time} || (${date} = ${time} && ${root} < ${uri}))`;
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

export function billBatch(values: readonly string[], variable: string): string {
  return `FILTER(STR(?${variable}) IN (${values.map(rdfLiteral).join(', ')}))`;
}

export function groupBillRows(rows: BillBindings[], chamber: Chamber): Map<string, BillBindings[]> {
  const byRoot = new Map<string, BillBindings[]>();
  for (const row of rows) {
    const root = row.root?.value;
    if (!root) invalidBillData(chamber);
    const group = byRoot.get(root) ?? [];
    group.push(row);
    byRoot.set(root, group);
  }
  return byRoot;
}

/** Read nested collections using published field tuples as opaque continuation keys. */
export async function readBillCollection(
  chamber: Chamber,
  columns: string,
  pattern: string,
  signal: AbortSignal,
): Promise<Map<string, BillBindings[]>> {
  const fields = `?root ${columns}`;
  const components = fields
    .split(' ')
    .map((variable) => `COALESCE(ENCODE_FOR_URI(STR(${variable})), "")`);
  const sort = `CONCAT(${components.join(', "/", ')})`;
  const graph = chamber === 'camera' ? `FROM <${ocd}>` : '';
  const collected: BillBindings[] = [];
  let previous: string | undefined;
  for (;;) {
    const after = previous === undefined ? '' : `FILTER(${sort} > ${rdfLiteral(previous)})`;
    const { rows } = await select(
      chamber,
      `${billPrefixes}
      SELECT DISTINCT ${fields} (${sort} AS ?sort) ${graph}
      WHERE { ${pattern} ${after} } ORDER BY ?sort LIMIT 500`,
      signal,
      billDetailCache,
    );
    collected.push(...rows);
    if (rows.length < 500) return groupBillRows(collected, chamber);
    const last = rows.at(-1)?.sort?.value;
    if (!last || (previous !== undefined && last <= previous)) invalidBillData(chamber);
    previous = last;
  }
}
