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
    'Read one electronic roll call by key or official vote URL, including the published tally, member positions, and group membership on the vote date. Group counts are included by default. Use itparl_search_votes to find vote keys.',
  annotations: { readOnlyHint: true },
  input: getVoteInput,
  output: getVoteOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The vote key or official URL has an invalid form.',
      recovery:
        'Pass a key from itparl_search_votes or check the identifiers topic in itparl_list_reference.',
      thrownBy: 'service',
    },
  ],
  handler(input, ctx) {
    return getVote(input.key, input.group_breakdown, ctx.signal);
  },
  format: formatResult,
});
