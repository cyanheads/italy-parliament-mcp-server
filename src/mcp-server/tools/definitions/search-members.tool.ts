/**
 * @fileoverview Search parliamentary members by name, legislature, and group.
 * @module mcp-server/tools/definitions/search-members
 */

import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runSearchWithBlankFilterNotice } from '../../../services/parliament/blank-filters.js';
import {
  memberSearchInputSchema,
  memberSearchOutputSchema,
  searchMembers,
} from '../../../services/parliament/members.js';
import { formatResult } from '../../../services/parliament/result-format.js';

export const searchMembersTool = tool('itparl_search_members', {
  title: 'Search parliamentary members',
  description:
    'Find current or former Italian deputies and senators by name, chamber, legislature, or parliamentary group. With no filters, list sitting members. Use the groups reference topic for valid group keys. Pass a member_id to itparl_get_member for the published timelines and activity.',
  annotations: { readOnlyHint: true },
  input: memberSearchInputSchema,
  output: memberSearchOutputSchema,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'A legislature or group key is unknown or conflicts with another filter.',
      recovery: 'Check the legislatures or groups reference topic and revise the filters.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The cursor is malformed or belongs to different filters.',
      recovery:
        'Pass the previous next_cursor with the same search filters or omit cursor to restart.',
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
    return runSearchWithBlankFilterNotice(input, ['cursor', 'group_id', 'query'], (filters) =>
      searchMembers(filters, ctx.signal),
    );
  },
  format: formatResult,
});
