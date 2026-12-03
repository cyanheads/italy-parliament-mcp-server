/**
 * @fileoverview Discover identifiers, vocabularies, and source constraints for Parliament tools.
 * @module mcp-server/tools/definitions/list-reference
 */

import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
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
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The legislature is unpublished, or a complete bundled topic was given chamber, legislature, limit, or cursor.',
      recovery:
        'Use a legislature from the legislatures topic, and omit filters and paging for complete bundled topics.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The reference cursor is malformed or belongs to a different topic or filter set.',
      recovery:
        'Pass the previous next_cursor with the same topic and filters or omit cursor to restart.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'A chamber SPARQL endpoint rate limited the request.',
      recovery: 'Wait for the reported retry interval before sending the request again.',
      retryable: true,
      thrownBy: 'service',
    },
  ],
  handler(input, ctx) {
    return listReference(input, ctx.signal);
  },
  format: formatResult,
});
