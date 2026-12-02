/**
 * @fileoverview Read-only direct SPARQL queries against one chamber.
 * @module mcp-server/tools/definitions/query-sparql.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { noticeSchema } from '../../../services/parliament/pagination.js';
import { querySparql } from '../../../services/parliament/raw-query.js';
import { formatResult } from '../../../services/parliament/result-format.js';
import {
  chamberSchema,
  responseTooLargeRecovery,
  sourceSchema,
} from '../../../services/parliament/sparql-client.js';

const rdfTerm = z.strictObject({
  value: z.string(),
  type: z.enum(['uri', 'bnode', 'literal', 'typed-literal']),
  datatype: z.string().optional(),
  language: z.string().optional(),
});

const rdfTermJsonSchema = z.toJSONSchema(rdfTerm);
delete rdfTermJsonSchema.$schema;

// Zod record parsing drops __proto__, which is a valid SPARQL variable name.
const row = z
  .unknown()
  .refine(
    (value) =>
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.values(value).every((term) => rdfTerm.safeParse(term).success),
  )
  .meta({ type: 'object', additionalProperties: rdfTermJsonSchema });

/** Run local SELECT or ASK syntax against Camera or Senate. */
export const querySparqlTool = tool('itparl_query_sparql', {
  title: 'Query parliamentary SPARQL',
  description:
    'Run a read-only SELECT or ASK against one chamber’s official RDF endpoint. See itparl_list_reference with query_constraints for supported syntax and prefixes for predeclared namespaces. SELECT defaults to 100 rows with a 1,000-row cap on the limit argument. Use an explicit LIMIT up to 10,000 when needed. The response includes the canonical query submitted to the source.',
  annotations: { readOnlyHint: true },
  input: z.strictObject({
    chamber: chamberSchema.describe('Official RDF endpoint to query.'),
    query: z
      .string()
      .min(1)
      .describe('A local SELECT or ASK query in the chamber’s supported SPARQL subset.'),
    limit: z
      .int()
      .positive()
      .optional()
      .describe(
        'Server-added SELECT limit, default 100 and capped at 1,000. Omit for ASK or when the query has an explicit LIMIT.',
      ),
  }),
  output: z.strictObject({
    form: z.enum(['select', 'ask']).describe('SPARQL query form.'),
    variables: z.array(z.string()).optional().describe('SELECT variable names in source order.'),
    rows: z
      .array(row)
      .optional()
      .describe('SELECT rows in source order, keyed by bound variable name.'),
    row_count: z.int().nonnegative().optional().describe('Number of SELECT rows returned.'),
    possibly_truncated: z
      .boolean()
      .optional()
      .describe('Whether SELECT reached the endpoint’s 10,000-row response ceiling.'),
    boolean: z.boolean().optional().describe('ASK answer.'),
    executed_query: z.string().describe('Exact canonical SPARQL text submitted to the chamber.'),
    elapsed_ms: z
      .number()
      .nonnegative()
      .describe('Elapsed time for the upstream query in milliseconds.'),
    notices: z.array(noticeSchema).describe('Information about applied query constraints.'),
    sources: z.array(sourceSchema).describe('Official endpoint and source attribution.'),
  }),
  enrichment: {
    totalCount: z
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Complete SELECT result count before the top-level LIMIT, available when OFFSET is absent or zero and the response falls below both the effective LIMIT and the source ceiling.',
      ),
  },
  errors: [
    {
      reason: 'unsupported_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The query uses syntax or pagination unsupported for that chamber.',
      recovery: 'Read the query_constraints reference for supported forms and modifiers.',
      thrownBy: 'service',
    },
    {
      reason: 'query_syntax',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The query could not be parsed or the endpoint rejected its syntax.',
      recovery: 'Check the query and its prefixes against the query_constraints reference.',
      thrownBy: 'service',
    },
    {
      reason: 'query_sort_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The query requests a sorted window larger than 10,000 rows.',
      recovery:
        'See query_constraints and continue from the last ordering value with a FILTER, or reduce OFFSET and LIMIT.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The selected endpoint refused the submitted query or its URL length.',
      recovery: 'Simplify the query using the selected chamber’s query_constraints reference.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The selected endpoint rate limited the request.',
      recovery: 'Wait for the reported retry interval before sending the query again.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The selected endpoint could not serve the query.',
      recovery: 'Retry the selected chamber after its endpoint is available.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'The selected endpoint did not complete the query in time.',
      recovery: 'Narrow the query by legislature or date and retry.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_response_too_large',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The selected endpoint exceeded the decoded response size limit.',
      recovery: responseTooLargeRecovery,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_invalid_response',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The selected endpoint returned an invalid SPARQL response.',
      recovery: 'Retry later when the selected endpoint serves valid SPARQL JSON.',
      thrownBy: 'service',
    },
  ],
  handler(input, ctx) {
    return querySparql(input, ctx.signal, (total) => ctx.enrich.total(total));
  },
  format: formatResult,
});
