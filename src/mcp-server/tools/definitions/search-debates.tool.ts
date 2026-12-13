/**
 * @fileoverview Search debate metadata from the two chambers of the Italian Parliament.
 * @module mcp-server/tools/definitions/search-debates
 */

import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runSearchWithBlankFilterNotice } from '../../../services/parliament/blank-filters.js';
import { debateInput, debateOutput } from '../../../services/parliament/debate-schema.js';
import { searchDebates } from '../../../services/parliament/debates.js';
import { formatResult } from '../../../services/parliament/result-format.js';

export const searchDebatesTool = tool('itparl_search_debates', {
  title: 'Search parliamentary debates',
  description:
    'Find Camera plenary or committee discussions and Senate interventions by legislature, sitting date, bill, or speaker. Title and sitting-key filters search Camera only. Camera returns all identified interventions by default. Set speakers to matched with a Camera speaker_id, or none for an empty list. The speaker count and sitting links cover the full record.',
  annotations: { readOnlyHint: true },
  input: debateInput,
  output: debateOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter is invalid, applies only to Camera discussions, or pairs speaker_id with an incompatible chamber or Camera-only filter.',
      recovery:
        'Check the date interval and the identifiers and legislatures reference topics. Select Camera when filtering by title or sitting key. Use a speaker_id from the searched chamber, or omit query and sitting_key to search Senate interventions. Matched speakers require a Camera speaker_id.',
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
  handler: (input, ctx) =>
    runSearchWithBlankFilterNotice(
      input,
      ['bill_key', 'query', 'sitting_key', 'speaker_id'],
      (filters) => searchDebates(filters, ctx.signal),
    ),
  format: formatResult,
});
