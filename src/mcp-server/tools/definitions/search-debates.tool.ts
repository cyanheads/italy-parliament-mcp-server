/**
 * @fileoverview Search debate metadata from the two chambers of the Italian Parliament.
 * @module mcp-server/tools/definitions/search-debates
 */

import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { debateInput, debateOutput } from '../../../services/parliament/debate-schema.js';
import { searchDebates } from '../../../services/parliament/debates.js';
import { formatResult } from '../../../services/parliament/result-format.js';

export const searchDebatesTool = tool('itparl_search_debates', {
  title: 'Search parliamentary debates',
  description:
    'Find Camera plenary or committee discussions and Senate interventions by legislature, sitting date, bill, or speaker. Title and sitting-key filters search Camera only. Camera results include all identified speakers in each matching discussion, with published record links when available.',
  annotations: { readOnlyHint: true },
  input: debateInput,
  output: debateOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter is invalid or applies only to Camera discussions.',
      recovery:
        'Check the date interval and the identifiers and legislatures reference topics. Select Camera when filtering by title or sitting key.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A continuation is malformed or belongs to different filters.',
      recovery: 'Repeat the previous search with its original filters and next_cursor.',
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
  handler: (input, ctx) => searchDebates(input, ctx.signal),
  format: formatResult,
});
