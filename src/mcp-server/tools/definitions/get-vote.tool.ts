/** @fileoverview Read a published roll call and dated group assignments.
 * @module mcp-server/tools/definitions/get-vote
 */

import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatResult } from '../../../services/parliament/result-format.js';
import { getVoteInput, getVoteOutput } from '../../../services/parliament/vote-schema.js';
import { getVote } from '../../../services/parliament/votes.js';

export const getVoteTool = tool('itparl_get_vote', {
  title: 'Get a parliamentary vote',
  description:
    'Read one electronic roll call by key or official vote URL, including the published tally. Include the complete member roster by default, omit it, or filter by member or position. Dated group membership and group counts cover the returned roster. Group counts are included by default. Use itparl_search_votes to find vote keys.',
  annotations: { readOnlyHint: true },
  input: getVoteInput,
  output: getVoteOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The vote key, official URL, or roster member identifier has an invalid form.',
      recovery:
        'Pass a key from itparl_search_votes or check the identifiers topic in itparl_list_reference for vote and member keys.',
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
    return getVote(input.key, input.group_breakdown, ctx.signal, input.roster);
  },
  format: formatResult,
});
