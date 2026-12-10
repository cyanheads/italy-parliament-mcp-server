/**
 * @fileoverview Camera base-graph selection and the SPARQL expression forms its gateway accepts.
 *
 * The F5 gateway in front of `https://dati.camera.it/sparql` answers some valid SPARQL with a
 * `Request Rejected` page: `;` or a `#` IRI in a `SELECT … FROM` query, `COALESCE(`, `CONCAT(`,
 * `COUNT(`, `SUBSTR(`, an `IF(` that opens with a function call, and some `&&`/`||` chains over
 * function results. Curated Camera queries therefore select the base graph with `GRAPH`, write
 * fallbacks as `IF(!BOUND(…))`, `BIND` function results before comparing them, use `IN` for
 * equality disjunctions, and count with `SUM(1)` over a `SELECT DISTINCT` subquery.
 */

import type { Chamber } from './sparql-client.js';
import { rdfLiteral } from './sparql-literal.js';

/** The Camera base graph, which holds one rdf:type per resource. */
const cameraGraph = 'http://dati.camera.it/ocd/';

/** Wrap a whole Camera WHERE body, subqueries and NOT EXISTS patterns included, in the base graph. */
export function cameraWhere(body: string): string {
  return `WHERE { GRAPH <${cameraGraph}> { ${body} } }`;
}

/** The WHERE clause of a curated query to either chamber: Camera in the base graph, Senate bare. */
export function chamberWhere(chamber: Chamber, body: string): string {
  return chamber === 'camera' ? cameraWhere(body) : `WHERE { ${body} }`;
}

/** `expression` when `variable` is bound, else `fallback`; the gateway-accepted form of COALESCE. */
export function ifBound(
  variable: string,
  expression = `STR(${variable})`,
  fallback = '""',
): string {
  return `IF(!BOUND(${variable}), ${fallback}, ${expression})`;
}

/**
 * Ascending keyset continuation over bound string keys: rows strictly after the given values in
 * `ORDER BY` key order.
 */
export function keysetAfter(after: readonly (readonly [key: string, value: string])[]): string {
  return after.reduceRight((remaining, [key, value]) => {
    const literal = rdfLiteral(value);
    return remaining
      ? `${key} > ${literal} || (${key} = ${literal} && (${remaining}))`
      : `${key} > ${literal}`;
  }, '');
}
