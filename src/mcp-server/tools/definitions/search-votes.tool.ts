/** @fileoverview Search roll calls in the Camera and Senate.
 * @module mcp-server/tools/definitions/search-votes
 */

import { tool } from '@cyanheads/mcp-ts-core';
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
  handler(input, ctx) {
    return searchVotes(input, ctx.signal);
  },
  format: formatResult,
});
