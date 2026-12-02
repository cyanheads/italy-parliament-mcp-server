/** @fileoverview Input and topic-specific row contracts for parliamentary reference data. */

import { z } from 'zod';
import { legislatureSchema } from './identifiers.js';
import { noticeSchema, pageInputShape } from './pagination.js';
import { chamberSchema, sourceSchema } from './sparql-client.js';

const organizationRow = z
  .strictObject({
    key: z.string().describe('Chamber-qualified organization identifier.'),
    chamber: chamberSchema.describe('Publishing chamber.'),
    legislature: legislatureField(
      'Applicable legislature. Unfiltered Senate rows use the term when the published name began.',
    ),
    name: z.string().describe('Published organization name.'),
    abbreviation: z.string().optional().describe('Published short name.'),
    start_on: z.iso.date().optional().describe('Start date of the published name.'),
    end_on: z.iso.date().optional().describe('End date of the published name.'),
  })
  .describe('Published political group or committee.');

const vocabularyRow = z
  .strictObject({
    chamber: chamberSchema.describe('Publishing chamber.'),
    value: z.string().describe('Exact value accepted as a search filter.'),
    legislature: legislatureField('Legislature when the list is term-filtered.').optional(),
    label: z.string().optional().describe('Separately published label, where available.'),
  })
  .describe('Published literal search value.');

function legislatureField(description: string) {
  const [republic, transition, kingdom] = legislatureSchema.options;
  return z
    .union([
      republic.describe('Republic legislature number.'),
      transition,
      kingdom.describe('Kingdom legislature key from k1 through k30.'),
    ])
    .describe(description);
}

export const referenceRows = {
  chambers: z
    .strictObject({
      chamber: chamberSchema.describe('Chamber identifier.'),
      name: z.string().describe('Official chamber name.'),
      endpoint: z.string().describe('Official SPARQL endpoint URL.'),
      documentation_url: z.string().describe('Official data documentation URL.'),
    })
    .describe('Source documentation and endpoint for a chamber.'),
  vote_positions: z
    .strictObject({
      chamber: chamberSchema.describe('Publishing chamber.'),
      published_position: z.string().describe('Official vote literal or predicate.'),
      published_reason: z
        .string()
        .optional()
        .describe('Official reason paired with the vote position.'),
      position: z
        .enum([
          'for',
          'against',
          'abstained',
          'leave_or_mission',
          'did_not_take_part',
          'presiding',
          'present_not_voting',
          'other',
        ])
        .describe('Position returned by vote tools.'),
    })
    .describe('Mapping from a published roll-call position.'),
  identifiers: z
    .strictObject({
      entity: z.string().describe('Kind of parliamentary record.'),
      chamber: chamberSchema.optional().describe('Chamber associated with the key.'),
      key_pattern: z.string().describe('Canonical key syntax.'),
      uri_pattern: z.string().optional().describe('Accepted Linked Data URI syntax.'),
      example: z.string().describe('Example of a canonical key.'),
      example_source_url: z.string().optional().describe('Published record for the example.'),
    })
    .describe('Canonical identifier format with a verified example.'),
  query_constraints: z
    .strictObject({
      chamber: chamberSchema.describe('Chamber to which the rule applies.'),
      constraint: z.string().describe('Name of the query constraint.'),
      detail: z.string().describe('Supported syntax or endpoint behavior.'),
    })
    .describe('Direct SPARQL API constraint.'),
  prefixes: z
    .strictObject({
      prefix: z.string().describe('Prefix implicitly available to direct queries.'),
      namespace: z.string().describe('Absolute namespace IRI.'),
      documentation_url: z.string().optional().describe('Ontology documentation URL.'),
    })
    .describe('Implicit direct-query prefix.'),
  search_syntax: z
    .strictObject({
      tool: z.string().describe('MCP tool accepting the selector.'),
      field: z.string().describe('Input field to set.'),
      match_mode: z.enum(['all_terms', 'exact']).describe('How the selector is matched.'),
      example: z.string().describe('Example input value.'),
      detail: z.string().describe('Search advice for the field.'),
    })
    .describe('Guidance for a curated search selector.'),
  legislatures: z
    .strictObject({
      legislature: legislatureField('Canonical legislature key.'),
      roman: z.string().optional().describe('Official Roman numeral.'),
      label: z.string().describe('Official Italian legislature name.'),
      start_on: z.iso.date().optional().describe('First day listed by the official calendar.'),
      end_on: z.iso.date().optional().describe('Last day listed by the official calendar.'),
      coverage: z
        .strictObject({
          camera: z
            .array(z.string().describe('Camera collection name.'))
            .describe('Camera collections with published records.'),
          senato: z
            .array(z.string().describe('Senate collection name.'))
            .describe('Senate collections with published records.'),
        })
        .describe('Known graph coverage by chamber.'),
    })
    .describe('Official legislature dates and datasets.'),
  groups: organizationRow,
  committees: organizationRow,
  bill_statuses: vocabularyRow,
  question_types: vocabularyRow,
};

type Topic = keyof typeof referenceRows;
const topics = z.enum(referenceRowsToTopics());

function referenceRowsToTopics(): Record<Topic, Topic> {
  return {
    chambers: 'chambers',
    vote_positions: 'vote_positions',
    identifiers: 'identifiers',
    query_constraints: 'query_constraints',
    prefixes: 'prefixes',
    search_syntax: 'search_syntax',
    legislatures: 'legislatures',
    groups: 'groups',
    committees: 'committees',
    bill_statuses: 'bill_statuses',
    question_types: 'question_types',
  };
}

export const referenceInputSchema = z.strictObject({
  topic: topics.describe('Reference table to list.'),
  chamber: z
    .enum(['camera', 'senato', 'both'])
    .optional()
    .describe('Publishing chamber for a sourced topic. Defaults to both.'),
  legislature: legislatureField('Restrict a sourced table to this legislature.').optional(),
  ...pageInputShape,
});

/** The MCP SDK requires an object at the output root. Keep the row alternatives inside items. */
export const referenceOutputSchema = z.strictObject({
  topic: topics.describe('Reference table returned.'),
  items: z
    .union([
      z.array(referenceRows.chambers).describe('Chamber directory.'),
      z.array(referenceRows.vote_positions).describe('Published vote positions.'),
      z.array(referenceRows.identifiers).describe('Identifier formats and examples.'),
      z.array(referenceRows.query_constraints).describe('SPARQL constraints.'),
      z.array(referenceRows.prefixes).describe('SPARQL prefix directory.'),
      z.array(referenceRows.search_syntax).describe('Search selector guidance.'),
      z.array(referenceRows.legislatures).describe('Official legislature calendar.'),
      z.array(organizationRow).describe('Groups or committees.'),
      z.array(vocabularyRow).describe('Bill statuses or question types.'),
    ])
    .describe('Rows for the requested reference topic.'),
  limit_applied: z
    .int()
    .nonnegative()
    .describe('Applied page size or number of rows in a bundled table.'),
  next_cursor: z.string().nullable().describe('Continuation token, or null on the last page.'),
  notices: z.array(noticeSchema).describe('Coverage and pagination notices.'),
  sources: z.array(sourceSchema).describe('Official documentation or contributing data endpoints.'),
});
