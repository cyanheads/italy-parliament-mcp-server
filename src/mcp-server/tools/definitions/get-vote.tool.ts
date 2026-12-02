/** @fileoverview Read a published roll call and dated group assignments.
 * @module mcp-server/tools/definitions/get-vote
 */

import { tool } from '@cyanheads/mcp-ts-core';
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
  handler(input, ctx) {
    return getVote(input.key, input.group_breakdown, ctx.signal);
  },
  format: formatResult,
});
