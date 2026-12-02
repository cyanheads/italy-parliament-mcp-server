/** @fileoverview Discover identifiers, vocabularies, and source constraints for Parliament tools.
 * @module mcp-server/tools/definitions/list-reference
 */

import { tool } from '@cyanheads/mcp-ts-core';
import { listReference } from '../../../services/parliament/reference.js';
import {
  referenceInputSchema,
  referenceOutputSchema,
} from '../../../services/parliament/reference-schema.js';
import { formatResult } from '../../../services/parliament/result-format.js';

export const listReferenceTool = tool('itparl_list_reference', {
  title: 'List parliamentary reference data',
  description:
    'Find parliamentary identifiers, legislature coverage, search syntax, SPARQL constraints, political groups, committees, published bill statuses, and question types. Groups, committees, bill statuses and question types accept chamber and legislature filters and page up to 100 rows. All other topics return complete tables.',
  annotations: { readOnlyHint: true },
  input: referenceInputSchema,
  output: referenceOutputSchema,
  handler(input, ctx) {
    return listReference(input, ctx.signal);
  },
  format: formatResult,
});
