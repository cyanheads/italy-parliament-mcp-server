/**
 * @fileoverview Search legislative iters and historical Camera bills.
 * @module mcp-server/tools/definitions/search-bills
 */
import { tool } from '@cyanheads/mcp-ts-core';
import { searchBills } from '../../../services/parliament/bill-index.js';
import { searchBillsInput, searchBillsOutput } from '../../../services/parliament/bill-schema.js';
import { formatResult } from '../../../services/parliament/result-format.js';

/** Look up legislative iters using title terms and structured bill filters. */
export const searchBillsTool = tool('itparl_search_bills', {
  title: 'Search Italian Parliament bills',
  description:
    'Find bills by Italian title terms, legislature, origin, nature, latest published status, first-phase presentation date, initiative, or signatory. Results group phases into one legislative iter from legislature 13 onward and return Camera acts for earlier terms. Pass a returned phase key to itparl_get_bill to trace the bill.',
  annotations: { readOnlyHint: true },
  input: searchBillsInput,
  output: searchBillsOutput,
  handler(input, ctx) {
    return searchBills(input, ctx.signal);
  },
  format: formatResult,
});
