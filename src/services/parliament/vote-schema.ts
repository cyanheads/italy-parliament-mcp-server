/** @fileoverview Input and result contracts for parliamentary roll calls. */

import { z } from 'zod';
import { legislatureSchema } from './identifiers.js';
import { noticeSchema, pageInputShape } from './pagination.js';
import { chamberSchema, sourceSchema } from './sparql-client.js';

export const voteKinds = ['final', 'confidence', 'secret'] as const;
export const votePositions = [
  'for',
  'against',
  'abstained',
  'leave_or_mission',
  'did_not_take_part',
  'presiding',
  'present_not_voting',
  'voted_direction_withheld',
  'other',
] as const;

const positionSchema = z.enum(votePositions).describe('Normalized member position.');
const positionFields = {
  position: positionSchema,
  published_position: z.string().describe('Source position label or Senate property.'),
  published_reason: z.string().optional().describe('Published reason for the position.'),
};
const memberFields = {
  member_id: z.string().describe('Chamber-qualified member identifier.'),
  name: z.string().optional().describe('Published member name, when available.'),
};
const positionCount = z
  .strictObject({
    position: positionSchema,
    count: z.int().nonnegative().describe('Count for the position, including zero.'),
  })
  .describe('Count of distinct published votes or roster entries by normalized position.');

const billLinkSchema = z.strictObject({
  key: z.string().describe('Canonical bill phase key.'),
  basis: z
    .enum(['linked', 'agenda_item', 'parsed'])
    .describe('Provenance of the vote-to-bill association.'),
});

export const voteRowSchema = z
  .strictObject({
    key: z.string().describe('Chamber-qualified vote identifier.'),
    chamber: chamberSchema,
    legislature: z.int().positive().describe('Republic legislature number.'),
    date: z.iso.date().optional().describe('Published vote date or Senate sitting date.'),
    sitting: z
      .strictObject({
        key: z.string().describe('Chamber-qualified sitting identifier.'),
        number: z.string().optional().describe('Published sitting number.'),
        body: z
          .literal('aula')
          .optional()
          .describe('Plenary sitting when established by the record.'),
        url: z.string().describe('Official RDF sitting URL.'),
      })
      .optional()
      .describe('Sitting referenced by the vote.'),
    number: z.string().describe('Vote number within the sitting.'),
    label: z.string().optional().describe('Published vote label.'),
    description: z.string().optional().describe('Published vote description.'),
    kinds: z
      .array(z.enum(voteKinds).describe('Identified vote kind.'))
      .describe('Classifications supported by the vote record.'),
    kind_basis: z
      .enum(['flags', 'label'])
      .describe('How the publisher supports the vote classifications.'),
    tally: z
      .strictObject({
        present: z.int().nonnegative().optional().describe('Published members present.'),
        voting: z.int().nonnegative().optional().describe('Published members voting.'),
        majority: z.int().nonnegative().optional().describe('Published majority threshold.'),
        quorum: z.int().nonnegative().optional().describe('Published quorum.'),
        for: z.int().nonnegative().optional().describe('Published votes in favor.'),
        against: z.int().nonnegative().optional().describe('Published votes against.'),
        abstained: z.int().nonnegative().optional().describe('Published abstentions.'),
      })
      .describe('Available published vote totals.'),
    outcome: z
      .string()
      .optional()
      .describe('Normalized approval or rejection, or the published outcome.'),
    bill: billLinkSchema
      .optional()
      .describe(
        'Matched bill phase when filtered by bill, or the lowest-numbered bill identified from a graph link or explicit vote text.',
      ),
    bills: z
      .array(billLinkSchema.describe('Linked bill phase.'))
      .optional()
      .describe(
        'All linked bill phases in bill-number order when a vote links more than one bill.',
      ),
  })
  .describe('Published electronic vote.');

const envelopeFields = {
  notices: z.array(noticeSchema).describe('Vote coverage and source notices.'),
  sources: z.array(sourceSchema).describe('Official contributing sources.'),
};
const optionalSelector = (description: string) =>
  z.string().trim().optional().describe(description);
const dateFilter = (description: string) =>
  z
    .union([z.literal(''), z.iso.date().describe(description)])
    .optional()
    .describe(description);

export const searchVotesInput = z
  .strictObject({
    chamber: z
      .enum(['camera', 'senato', 'both'])
      .default('both')
      .describe('Publishing chamber or both chambers.'),
    legislature: legislatureSchema
      .optional()
      .describe(
        'Republic or historical legislature. Defaults to the bill term or current legislature.',
      ),
    date_from: dateFilter('Inclusive earliest vote date, YYYY-MM-DD.'),
    date_to: dateFilter('Inclusive latest vote date, YYYY-MM-DD.'),
    bill_key: optionalSelector('Canonical bill phase key, such as 19:C.3189.'),
    kind: z
      .enum(['any', ...voteKinds])
      .default('any')
      .describe('Vote classification to match.'),
    outcome: optionalSelector(
      'Match approved/approvato/approvata or rejected/respinto/respinta without regard to case, or pass an exact published value. Camera publishes approval (1) and rejection (0).',
    ),
    member_id: optionalSelector('Chamber-qualified member identifier, such as camera:301558.'),
    ...pageInputShape,
  })
  .refine(({ date_from, date_to }) => !date_from || !date_to || date_from <= date_to, {
    path: ['date_to'],
    message: 'date_to must be on or after date_from.',
  });

export const searchVotesOutput = z.strictObject({
  items: z
    .array(
      voteRowSchema
        .extend({
          position: positionFields.position.optional(),
          published_position: positionFields.published_position.optional(),
          published_reason: positionFields.published_reason,
        })
        .describe('Matched vote and the selected member position when requested.'),
    )
    .describe('Matching votes with the member position when requested.'),
  limit_applied: z.int().positive().describe('Effective maximum number of results on this page.'),
  next_cursor: z.string().nullable().describe('Continuation cursor, or null on the final page.'),
  legislature_applied: legislatureSchema.describe('Legislature selected for this search.'),
  summary: z
    .array(positionCount)
    .optional()
    .describe('Distinct votes per member position across the complete filter.'),
  ...envelopeFields,
});

const rosterSelector = z
  .union([
    z.literal('all').describe('Return the complete published roster.'),
    z.literal('none').describe('Omit the roster and its derived counts.'),
    z
      .strictObject({
        member_id: z.string().trim().min(1).describe('Chamber-qualified member identifier.'),
      })
      .describe('Return positions for this member.'),
    z
      .strictObject({
        position: positionFields.position,
      })
      .describe('Return positions with this normalized value.'),
  ])
  .describe('Select the complete published roster, omit it, or filter by member or position.');

export const getVoteInput = z.strictObject({
  roster: rosterSelector.default('all'),
  key: z
    .string()
    .trim()
    .min(1)
    .describe('Canonical vote key or official Camera or Senate RDF vote URL.'),
  group_breakdown: z
    .boolean()
    .default(true)
    .describe('Include counts by parliamentary group on the vote date.'),
});

const foundVote = voteRowSchema.extend({
  found: z.literal(true).describe('The source published this vote.'),
  presiding_member: z.strictObject(memberFields).optional().describe('Published presiding member.'),
  positions: z
    .array(
      z
        .strictObject({
          ...memberFields,
          ...positionFields,
          group_id: z
            .string()
            .optional()
            .describe('Parliamentary group identifier on the vote date.'),
          group_name: z.string().optional().describe('Published group name on the vote date.'),
        })
        .describe('Member position and political group on the vote date.'),
    )
    .optional()
    .describe('Returned positions when the roster is requested.'),
  position_counts: z.array(positionCount).optional().describe('Counts across the returned roster.'),
  group_breakdown: z
    .array(
      z
        .strictObject({
          group_id: z
            .string()
            .optional()
            .describe('Chamber-qualified group identifier. Omitted for unassigned positions.'),
          group_name: z
            .string()
            .optional()
            .describe('Contemporary group name. Omitted for unassigned positions.'),
          counts: z.array(positionCount).describe('Counts across this group’s returned roster.'),
        })
        .describe('Vote counts for one group or the unassigned bucket.'),
    )
    .optional()
    .describe('Roster counts by group, including any unassigned positions.'),
  ...envelopeFields,
});
const missingVote = z.strictObject({
  found: z.literal(false).describe('The source returned no record for this vote.'),
  key: z.string().describe('Canonical requested vote key.'),
  ...envelopeFields,
});
const voteLookupResult = z
  .discriminatedUnion('found', [foundVote, missingVote])
  .refine(
    (value) =>
      !value.found ||
      (value.positions !== undefined && value.position_counts !== undefined) ||
      (value.positions === undefined &&
        value.position_counts === undefined &&
        value.group_breakdown === undefined),
    { message: 'Roster rows and counts are returned together.' },
  );

export const getVoteOutput = foundVote
  .partial()
  .extend({
    key: voteRowSchema.shape.key,
    found: z.boolean().describe('Whether the source published the requested vote.'),
    ...envelopeFields,
  })
  .refine((value) => voteLookupResult.safeParse(value).success, {
    message: 'The published vote fields appear only when found is true.',
  });

export type VoteRow = z.infer<typeof voteRowSchema>;
export type Position = z.infer<typeof positionSchema>;
export type PositionCount = z.infer<typeof positionCount>;
export type SearchVotesInput = z.infer<typeof searchVotesInput>;
export type SearchVotesResult = z.infer<typeof searchVotesOutput>;
export type RosterSelector = z.infer<typeof rosterSelector>;
export type GetVoteResult = z.infer<typeof voteLookupResult>;
