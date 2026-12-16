/** @fileoverview Wire schemas for published parliamentary oversight acts. */

import { z } from 'zod';
import { legislatureSchema } from './identifiers.js';
import { noticeSchema, pageInputShape } from './pagination.js';
import { chamberSchema, sourceSchema } from './sparql-client.js';

const text = z.string().trim().optional();
const date = z.iso.date().optional();

export const questionInput = z.strictObject({
  chamber: z
    .enum(['camera', 'senato', 'both'])
    .default('both')
    .describe('Chamber to search. Both covers Camera and Senate oversight acts.'),
  legislature: legislatureSchema
    .optional()
    .describe(
      'Legislature to search. Oversight acts begin in Republic term 7 for Camera and 13 for Senate.',
    ),
  number: text.describe(
    'Exact published act number, preserving punctuation and leading zeroes, for example 2/19100 on Camera or 4-03821 on Senate. Camera also accepts the hyphen it prints after the type digit, as in 2-19100.',
  ),
  type: text.describe(
    'Full published type from question_types, matched case-insensitively, for example interpellanza.',
  ),
  member_id: text.describe('Chamber-qualified ID of a first signatory or co-signer.'),
  date_from: date.describe('Inclusive first presentation date, YYYY-MM-DD.'),
  date_to: date.describe('Inclusive last presentation date, YYYY-MM-DD.'),
  addressee: text.describe(
    'Camera government office key or a case-insensitive part of its published name.',
  ),
  concluded: z
    .boolean()
    .optional()
    .describe('Camera only: whether the oversight act has concluded.'),
  ...pageInputShape,
});

export const questionRow = z.strictObject({
  key: z.string().describe('Stable chamber-qualified oversight act key.'),
  number: z.string().describe('Act number as published by the chamber.'),
  chamber: chamberSchema.describe('Chamber that published this act.'),
  legislature: legislatureSchema.describe('Legislature in which the act was filed.'),
  type: z.string().describe('Published Italian act type.'),
  title: z.string().optional().describe('Published title or record label.'),
  date: z.string().optional().describe('Presentation date in YYYY-MM-DD form where published.'),
  first_signatory: z
    .strictObject({
      member_id: z.string().optional().describe('Stable chamber-qualified member ID.'),
      name: z.string().describe('Published name of the first signatory.'),
      published_group: z.string().optional().describe('Group as printed in the citation.'),
    })
    .optional()
    .describe('First signatory when identified in the source.'),
  co_signer_count: z
    .int()
    .nonnegative()
    .optional()
    .describe('Number of distinct additional signatories where identifiable.'),
  addressees: z
    .array(
      z
        .strictObject({
          key: z.string().describe('Camera government office key.'),
          name: z
            .string()
            .optional()
            .describe('Published office name where the linked office resolves.'),
        })
        .describe('One government office addressed by the act.'),
    )
    .optional()
    .describe('Government offices addressed by a Camera act.'),
  concluded: z.boolean().optional().describe('Published Camera completion flag.'),
  outcome: z.string().optional().describe('Published Senate outcome.'),
  texts: z
    .array(
      z
        .strictObject({
          url: z.string().describe('Published URL of the act text or official record.'),
        })
        .describe('A document link published with this act.'),
    )
    .describe('Links to the published text.'),
});

export const questionOutput = z.strictObject({
  legislature_applied: legislatureSchema
    .optional()
    .describe('Legislature applied when filtering the oversight acts.'),
  items: z
    .array(questionRow.describe('One parliamentary oversight act.'))
    .describe('Oversight acts in reverse chronological order.'),
  limit_applied: z.int().positive().describe('Maximum number of acts in this page.'),
  next_cursor: z
    .string()
    .nullable()
    .describe('Continuation for the same search, or null at the end.'),
  notices: z.array(noticeSchema).describe('Coverage, filter and pagination guidance.'),
  sources: z.array(sourceSchema).describe('Chambers contributing to this result.'),
});
