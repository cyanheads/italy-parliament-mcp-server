/**
 * @fileoverview Retrieve a member's official profiles, timelines, and optional activity counts.
 * @module mcp-server/tools/definitions/get-member
 */

import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { legislatureSchema, parseMemberId } from '../../../services/parliament/identifiers.js';
import {
  memberActivity,
  memberActivitySchema,
} from '../../../services/parliament/member-activity.js';
import {
  getMemberProfile,
  memberProfileSchema,
} from '../../../services/parliament/member-profile.js';
import { validateMemberTerm } from '../../../services/parliament/members.js';
import { noticeSchema } from '../../../services/parliament/pagination.js';
import { formatResult } from '../../../services/parliament/result-format.js';
import { sourceSchema, sourcesFor } from '../../../services/parliament/sparql-client.js';

const output = memberProfileSchema.partial().extend({
  found: z.boolean().describe('Whether the requested member has a published record.'),
  key: z.string().optional().describe('Requested normalized ID when no member was found.'),
  legislature_applied: legislatureSchema
    .optional()
    .describe('Legislature applied to activity counts.'),
  activity: memberActivitySchema
    .optional()
    .describe('Published activity in the requested legislature.'),
  notices: z.array(noticeSchema).describe('Identity, coverage, and recovery information.'),
  sources: z.array(sourceSchema).describe('Contributing Parliament publishers.'),
});

export const getMemberTool = tool('itparl_get_member', {
  title: 'Get a parliamentary member',
  description:
    'Read a member’s biography, mandates, groups, committees, and Camera government posts. Use a member_id from itparl_search_members or an official linked-data URI. Supply a legislature to add distinct bills and oversight acts signed and counts by recorded vote position.',
  annotations: { readOnlyHint: true },
  input: z.strictObject({
    member_id: z
      .string()
      .trim()
      .min(1)
      .describe('Camera or Senate member key, or recognized official member URI.'),
    legislature: legislatureSchema
      .optional()
      .describe('Published legislature for the optional activity counts.'),
  }),
  output,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'The member identifier or legislature is invalid.',
      recovery:
        'Use a member_id from itparl_search_members and check the legislatures reference topic.',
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
  async handler({ member_id, legislature }, ctx): Promise<z.infer<typeof output>> {
    const id = parseMemberId(member_id);
    validateMemberTerm(legislature);
    const { ids, profile } = await getMemberProfile(id, ctx.signal);
    const notices = [...ids.notices];
    const sources = sourcesFor([id.chamber, ...(ids.alternate ? [ids.alternate.chamber] : [])]);
    if (!profile) {
      notices.push({
        code: 'member_not_found',
        message: 'No member has this published ID. Search by name with itparl_search_members.',
      });
      return { found: false, key: id.key, notices, sources };
    }
    if (legislature === undefined) return { found: true, ...profile, notices, sources };
    const metrics = await memberActivity(ids, profile, legislature, ctx.signal);
    return {
      found: true,
      ...profile,
      legislature_applied: legislature,
      activity: metrics.activity,
      notices: [...notices, ...metrics.notices],
      sources,
    };
  },
  format: formatResult,
});
