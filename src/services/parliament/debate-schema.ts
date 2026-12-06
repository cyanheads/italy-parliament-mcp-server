/** @fileoverview Wire schemas for Camera discussions and Senate interventions. */

import { z } from 'zod';
import { legislatureSchema } from './identifiers.js';
import { noticeSchema, pageInputShape } from './pagination.js';
import { sourceSchema } from './sparql-client.js';

const optionalText = z.string().trim().optional();

export const debateInput = z.strictObject({
  chamber: z
    .enum(['camera', 'senato', 'both'])
    .default('both')
    .describe('Chamber to search. A Camera-only filter restricts both to Camera.'),
  query: optionalText.describe(
    'Camera discussion title keywords in Italian. All terms must match.',
  ),
  legislature: legislatureSchema
    .optional()
    .describe('Legislature to search. Omit to search all covered terms.'),
  date_from: z.iso.date().optional().describe('Inclusive first sitting date, YYYY-MM-DD.'),
  date_to: z.iso.date().optional().describe('Inclusive last sitting date, YYYY-MM-DD.'),
  sitting_key: optionalText.describe(
    'Camera sitting key or official sitting RDF URI, for example camera:s19_742.',
  ),
  bill_key: optionalText.describe(
    'Bill phase key such as 19:C.3189. Search published links to the phases of its legislative iter.',
  ),
  speaker_id: optionalText.describe(
    'Chamber-qualified member ID or official member RDF URI. Camera matches discussions with an intervention by this deputy.',
  ),
  speakers: z
    .enum(['all', 'matched', 'none'])
    .default('all')
    .describe(
      'Camera speaker list: all identified interventions, only the specified Camera speaker (matched), or an empty list (none). Matched requires speaker_id. Senate senator data is always included.',
    ),
  ...pageInputShape,
});

const sitting = z
  .strictObject({
    key: z.string().describe('Chamber-qualified sitting key.'),
    date: z.iso.date().optional().describe('Sitting date where published, YYYY-MM-DD.'),
    number: z.string().optional().describe('Sitting number as published.'),
    body: z.enum(['aula', 'committee']).describe('Plenary assembly or committee.'),
    committee_key: z
      .string()
      .optional()
      .describe('Chamber-qualified committee key, where published.'),
    links: z
      .array(
        z
          .strictObject({
            kind: z
              .enum(['pdf', 'stenographic', 'bulletin'])
              .describe('Format of the published record.'),
            url: z.string().describe('Official URL of the published record.'),
          })
          .describe('A published sitting document.'),
      )
      .describe('Published sitting and discussion documents.'),
  })
  .describe('Sitting in which the debate took place.');

const speaker = z
  .strictObject({
    kind: z
      .enum(['deputy', 'government_member'])
      .describe('Capacity identified by the published intervention link.'),
    name: z.string().describe('Speaker name from the published record.'),
    member_id: z.string().optional().describe('Deputy member ID, where linked in the record.'),
    intervention_id: z.string().describe('Official RDF URI of the intervention.'),
    url: z.string().optional().describe('Official transcript anchor or committee bulletin link.'),
  })
  .describe('A published Camera intervention with an identified speaker.');

const common = {
  key: z.string().describe('Stable chamber-qualified key for this discussion or intervention.'),
  legislature: legislatureSchema.describe('Legislature in which the debate took place.'),
  sitting,
  speaker_count: z
    .int()
    .nonnegative()
    .describe(
      'Distinct published speaker identities before filtering the speaker list. A Senate intervention counts as one.',
    ),
  bill_key: z
    .string()
    .optional()
    .describe(
      'Matched bill phase when filtered by bill_key, or the lowest-numbered linked bill phase.',
    ),
  bill_keys: z
    .array(z.string().describe('Linked bill phase key.'))
    .optional()
    .describe(
      'All linked bill phases in bill-number order when a debate links more than one bill.',
    ),
};

export const debateOutput = z.strictObject({
  items: z
    .array(
      z
        .discriminatedUnion('chamber', [
          z
            .strictObject({
              ...common,
              chamber: z.literal('camera').describe('Camera dei deputati.'),
              title: z.string().describe('Published discussion title.'),
              speakers: z
                .array(speaker)
                .describe('Identified interventions selected by the speakers input.'),
            })
            .describe('A Camera plenary or committee discussion.'),
          z
            .strictObject({
              ...common,
              chamber: z.literal('senato').describe('Senato della Repubblica.'),
              senator: z
                .strictObject({
                  member_id: z.string().describe('Chamber-qualified senator ID.'),
                  name: z.string().optional().describe('Published senator name, where present.'),
                })
                .describe('Senator who made this intervention.'),
              agenda_item: z
                .strictObject({
                  key: z.string().describe('Chamber-qualified key of the published agenda item.'),
                  title: z.string().optional().describe('Agenda item title, where published.'),
                })
                .optional()
                .describe('Agenda item to which this intervention relates.'),
            })
            .describe('A Senate intervention.'),
        ])
        .describe('A discussion or intervention from an official chamber graph.'),
    )
    .describe('Debates in reverse chronological order.'),
  limit_applied: z.int().positive().describe('Maximum number of records in this page.'),
  next_cursor: z
    .string()
    .nullable()
    .describe('Continuation for the same filters, or null at the end.'),
  notices: z.array(noticeSchema).describe('Coverage, filter, and pagination information.'),
  sources: z.array(sourceSchema).describe('Official sources that completed the debate search.'),
  legislature_applied: legislatureSchema
    .optional()
    .describe('Legislature selected explicitly or by the bill key.'),
});

export type DebateInput = z.infer<typeof debateInput>;
export type DebateRow = z.infer<typeof debateOutput>['items'][number];
