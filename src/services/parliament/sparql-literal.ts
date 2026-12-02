/** @fileoverview Escape SPARQL RDF strings and compile Virtuoso text-index expressions. */

import { validationError } from '@cyanheads/mcp-ts-core/errors';

/** Encode a caller string as one double-quoted SPARQL literal. */
export function rdfLiteral(value: string): string {
  return JSON.stringify(value);
}

/** Split a human search into case-folded literal terms for AND matching. */
export function searchTerms(value: string): string[] {
  return value.trim().toLowerCase().split(/\s+/u).filter(Boolean);
}

/** Compile plain text to a SPARQL literal containing a Virtuoso AND expression. */
export function textIndexExpression(value: string): string {
  const terms = value.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu);
  if (!terms) {
    throw validationError('The search text needs a word or number.', {
      reason: 'invalid_selector',
      field: 'query',
      recovery: { hint: 'Enter one or more terms from the Italian record text.' },
    });
  }
  return rdfLiteral(terms.map((term) => `'${term}'`).join(' AND '));
}
