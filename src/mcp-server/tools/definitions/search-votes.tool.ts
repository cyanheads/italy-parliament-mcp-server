/** @fileoverview Search roll calls in the Camera and Senate.
 * @module mcp-server/tools/definitions/search-votes
 */

import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runSearchWithBlankFilterNotice } from '../../../services/parliament/blank-filters.js';
import { formatResult } from '../../../services/parliament/result-format.js';
import { searchVotesInput, searchVotesOutput } from '../../../services/parliament/vote-schema.js';
import { searchVotes } from '../../../services/parliament/votes.js';

export const searchVotesTool = tool('itparl_search_votes', {
  title: 'Search parliamentary votes',
  description:
    'Find electronic votes from legislature 13 onward by chamber, date range, bill phase, vote kind, outcome, or member. A member filter includes their published position and counts across the full matching set. Use a returned vote key with itparl_get_vote for the complete published roster. Pages cap at 500 votes.',
  annotations: { readOnlyHint: true },
  input: searchVotesInput,
  output: searchVotesOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A bill, member, or legislature selector is invalid or conflicts with another filter.',
      recovery:
        'Check the identifiers and legislatures topics in itparl_list_reference. Use a bill key from the same legislature as the search.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The vote cursor is malformed or belongs to a different search.',
      recovery:
        'Pass the previous next_cursor with the same search filters or omit cursor to restart.',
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
    return runSearchWithBlankFilterNotice(
      input,
      ['bill_key', 'date_from', 'date_to', 'member_id', 'outcome'],
      (filters) => searchVotes(filters, ctx.signal),
    );
  },
  format: formatResult,
});
