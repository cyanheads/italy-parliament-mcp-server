/**
 * @fileoverview Search legislative iters and historical Camera bills.
 * @module mcp-server/tools/definitions/search-bills
 */
import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { searchBills } from '../../../services/parliament/bill-index.js';
import { searchBillsInput, searchBillsOutput } from '../../../services/parliament/bill-schema.js';
import { runSearchWithBlankFilterNotice } from '../../../services/parliament/blank-filters.js';
import { formatResult } from '../../../services/parliament/result-format.js';

/** Look up legislative iters using title terms and structured bill filters. */
export const searchBillsTool = tool('itparl_search_bills', {
  title: 'Search Italian Parliament bills',
  description:
    'Find bills by Italian title terms, legislature, origin, nature, latest published status, first-phase presentation date, initiative, or signatory. From legislature 13 the Senate index groups phases into one legislative iter. Earlier terms and eligible searches during a Senate outage return Camera acts with a coverage notice. Pass a returned phase key to itparl_get_bill to trace the bill.',
  annotations: { readOnlyHint: true },
  input: searchBillsInput,
  output: searchBillsOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The title query has no word or number, or a member, legislature, or vocabulary filter is invalid.',
      recovery:
        'Enter Italian title terms and check the identifiers, legislatures, and bill_statuses topics in itparl_list_reference.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The bill cursor is malformed or belongs to a different search.',
      recovery:
        'Pass the previous next_cursor with the same search filters or omit cursor to restart.',
      thrownBy: 'service',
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
    return runSearchWithBlankFilterNotice(
      input,
      ['date_from', 'date_to', 'member_id', 'query', 'status'],
      (filters) => searchBills(filters, ctx.signal),
    );
  },
  format: formatResult,
});
