/** @fileoverview Wire contracts for bill search and legislative iter records. */
import { z } from 'zod';
import { legislatureSchema } from './identifiers.js';
import { noticeSchema, pageInputShape } from './pagination.js';
import { chamberSchema, sourceSchema } from './sparql-client.js';
import { voteRowSchema } from './vote-schema.js';

const optionalText = (description: string) => z.string().optional().describe(description);
const optionalDate = (description: string) => z.iso.date().optional().describe(description);
const dateFilter = (description: string) =>
  z
    .union([z.literal(''), z.iso.date().describe(description)])
    .optional()
    .describe(description);

export const searchBillsInput = z
  .strictObject({
    query: optionalText('Italian title terms, matched together on any phase.'),
    legislature: legislatureSchema
      .optional()
      .describe('Published legislature. Defaults to the current term.'),
    origin: chamberSchema.optional().describe('Chamber of the first phase.'),
    nature: z
      .enum(['ordinaria', 'conversione_di_decreto_legge', 'bilancio', 'costituzionale'])
      .optional()
      .describe(
        'Category of legislative act. Camera only publishes ordinary and constitutional categories, starting with legislature 16.',
      ),
    status: optionalText(
      'Exact published status. Consult bill_statuses for the legislature, using Senate from legislature 13 and Camera for earlier terms.',
    ),
    date_from: dateFilter('Earliest first-phase presentation date, inclusive.'),
    date_to: dateFilter('Latest first-phase presentation date, inclusive.'),
    initiative: z
      .enum(['government', 'parliamentary', 'regional', 'popular', 'cnel'])
      .optional()
      .describe('Initiative category: government, parliamentary, regional, popular, or CNEL.'),
    member_id: optionalText('Signatory key or official member URI.'),
    ...pageInputShape,
  })
  .refine(({ date_from, date_to }) => !date_from || !date_to || date_from <= date_to, {
    path: ['date_to'],
    message: 'date_to must be on or after date_from.',
  });

const record = z.strictObject({
  key: z.string().describe('Canonical phase key, such as 19:C.3189.'),
  uri: z.string().describe('Official source record URI.'),
  page_url: optionalText('Official bill page URL.'),
});
const published = {
  title: z.string().describe('Published bill title.'),
  nature: optionalText('Published nature of the act.'),
  initiative: optionalText('Published initiative or initiative description.'),
  presented_on: optionalDate('Published presentation or transmission date.'),
  status: optionalText('Published status.'),
  status_on: optionalDate('Published status date.'),
};
const notes = {
  notices: z.array(noticeSchema).describe('Coverage and pagination notices.'),
  sources: z.array(sourceSchema).describe('Official contributing sources.'),
};
const lawSchema = z
  .strictObject({
    number: z.string().regex(/^\d+$/u).describe('Published law number.'),
    date: z.iso.date().describe('Published law date.'),
  })
  .optional()
  .describe('Enacted law identified by the Senate index.');
export type EnactedLaw = NonNullable<z.infer<typeof lawSchema>>;
const billVoteCursor = z
  .string()
  .nullable()
  .describe('Continuation cursor for all_votes, or null when there is no further vote page.');
export const searchBillsOutput = z.strictObject({
  items: z
    .array(
      z
        .strictObject({
          ...published,
          legislature: legislatureSchema.describe('Published legislature.'),
          short_title: optionalText('Published short title.'),
          law: lawSchema,
          iter_id: z
            .string()
            .describe('Senate iter URI or the Camera act URI for a Camera-only result.'),
          phase_keys: z
            .array(record.shape.key)
            .describe('Canonical keys in order within the covered source data.'),
          records: z
            .array(record.describe('Published phase record.'))
            .describe('Source records in iter order.'),
        })
        .describe('One legislative iter or one Camera act on a Camera-only page.'),
    )
    .describe('Matching legislative records.'),
  legislature_applied: legislatureSchema.describe('Applied legislature.'),
  next_cursor: z.string().nullable().describe('Continuation cursor, or null on the final page.'),
  limit_applied: z.int().positive().describe('Effective page size.'),
  ...notes,
});

export const getBillInput = z.strictObject({
  key: z
    .string()
    .trim()
    .min(1)
    .describe('Bill phase key, C.3189, AC 3189, S. 2053, DDL S.2053, or official phase URI.'),
  legislature: legislatureSchema
    .optional()
    .describe('Published legislature for an unqualified key. Defaults to the current term.'),
  include: z
    .array(z.literal('all_votes').describe('Include a page of associated votes.'))
    .optional()
    .describe('Additional related records to return.'),
  ...pageInputShape,
});

const billPhaseSchema = record.extend({
  ...published,
  chamber: chamberSchema,
  number: z.string().describe('Published phase number, including suffixes.'),
  order: z.int().positive().describe('Phase order in the legislative iter.'),
  stage: z
    .enum(['presented', 'transmitted'])
    .optional()
    .describe('Whether presented in or transmitted to this chamber.'),
  texts: z
    .array(
      z
        .strictObject({
          kind: z.string().describe('Kind of published text.'),
          label: optionalText('Published text label.'),
          url: optionalText('Published document URL.'),
          urn: optionalText('Published document URN.'),
        })
        .describe('Reference to a legislative text.'),
    )
    .optional()
    .describe('Published text references.'),
  signatories: z
    .array(
      z
        .strictObject({
          member_id: optionalText('Chamber-qualified member key.'),
          name: z.string().describe('Published signatory name.'),
          first_signatory: z
            .boolean()
            .optional()
            .describe('The publisher identifies this person as a first signatory.'),
          added_on: optionalDate('Date the signature was added.'),
          withdrawn_on: optionalDate('Date the signature was withdrawn.'),
        })
        .describe('Published signature.'),
    )
    .optional()
    .describe('Signatories identified in the source.'),
  rapporteurs: z
    .array(
      z
        .strictObject({
          member_id: optionalText('Chamber-qualified member key.'),
          name: z.string().describe('Published rapporteur name.'),
          role: optionalText('Published appointment role.'),
          committee_id: optionalText('Official committee URI.'),
          date: optionalDate('Published appointment date.'),
        })
        .describe('Published rapporteur appointment.'),
    )
    .optional()
    .describe('Published rapporteurs.'),
  referrals: z
    .array(
      z
        .strictObject({
          committee_id: optionalText('Official committee URI or published committee identifier.'),
          committee_name: optionalText('Published committee name.'),
          sede: optionalText('Published assignment capacity.'),
          date: optionalDate('Published assignment date.'),
        })
        .describe('Committee assignment.'),
    )
    .optional()
    .describe('Published committee referrals.'),
  iter_states: z
    .array(
      z
        .strictObject({
          status: z.string().describe('Published iter status.'),
          date: optionalDate('Published date of this iter event.'),
        })
        .describe('Published state transition.'),
    )
    .optional()
    .describe('Timeline of Camera iter states.'),
});

const foundBill = z.strictObject({
  found: z.literal(true).describe('A phase matched the selector.'),
  legislature_applied: legislatureSchema.describe('Applied legislature.'),
  iter_id: optionalText('Official Senate iter URI.'),
  law: lawSchema,
  phases: z
    .array(billPhaseSchema.describe('Published legislative phase.'))
    .describe('Phases in official iter order.'),
  key_votes: z
    .array(voteRowSchema)
    .describe('Published final and confidence votes in the covered phases and sources.'),
  next_cursor: billVoteCursor,
  all_votes: z
    .strictObject({
      items: z.array(voteRowSchema).describe('Associated votes, including amendment votes.'),
      limit_applied: z.int().positive().describe('Effective vote page size.'),
      next_cursor: billVoteCursor,
    })
    .optional()
    .describe('Associated votes when all_votes was requested.'),
  ...notes,
});
const billLookupResult = z.discriminatedUnion('found', [
  foundBill,
  z.strictObject({
    found: z.literal(false).describe('No phase matched the selector.'),
    key: record.shape.key,
    next_cursor: z.null().describe('No vote page for an empty lookup.'),
    ...notes,
  }),
]);
export const getBillOutput = foundBill
  .partial()
  .extend({
    found: z.boolean().describe('Whether a phase matched the selector.'),
    key: optionalText('Canonical requested phase selector on an empty lookup.'),
    next_cursor: billVoteCursor,
    ...notes,
  })
  .refine((value) => billLookupResult.safeParse(value).success, {
    message: 'A bill lookup must contain a complete found result or the requested key.',
  });

export type SearchBillsInput = z.infer<typeof searchBillsInput>;
export type SearchBillsResult = z.infer<typeof searchBillsOutput>;
export type BillPhase = z.infer<typeof billPhaseSchema>;
export type BillSelector = Pick<z.infer<typeof getBillInput>, 'key' | 'legislature'>;
