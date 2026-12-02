/**
 * @fileoverview Trace every phase of a bill and find its associated votes.
 * @module mcp-server/tools/definitions/get-bill
 */
import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { hydrateBill, lookupBill } from '../../../services/parliament/bill-index.js';
import { getBillInput, getBillOutput } from '../../../services/parliament/bill-schema.js';
import { formatResult } from '../../../services/parliament/result-format.js';
import { sourcesFor } from '../../../services/parliament/sparql-client.js';
import { findBillVotes } from '../../../services/parliament/votes.js';

/** Trace an iter by canonical phase key, bill number, or official RDF URI. */
export const getBillTool = tool('itparl_get_bill', {
  title: 'Trace an Italian Parliament bill',
  description:
    'Trace a bill through its ordered chamber phases with published texts, signatures, rapporteurs, committee assignments, status history, and final or confidence votes. Accepts a phase key such as 19:C.3189, an unqualified number such as S.2053, or an official phase URI. Include all_votes to page through associated votes including amendment votes.',
  annotations: { readOnlyHint: true },
  input: getBillInput,
  output: getBillOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A bill selector is invalid or vote pagination is supplied without all_votes.',
      recovery:
        'Use a phase key from itparl_search_bills. Include all_votes or omit limit and cursor.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The vote cursor is malformed or belongs to another bill.',
      recovery:
        'Pass all_votes.next_cursor with the same bill selector and all_votes, or omit cursor to restart.',
      thrownBy: 'service',
    },
  ],
  async handler(input, ctx) {
    const { include, limit, cursor } = input;
    const all_votes = include?.includes('all_votes') ?? false;
    if (!all_votes && (limit !== undefined || cursor !== undefined))
      throw ctx.fail('invalid_selector', 'Vote pagination requires including all_votes.');
    const { key, identity, sources, notices } = await lookupBill(input, ctx.signal);
    if (!identity)
      return {
        found: false as const,
        key,
        next_cursor: null,
        sources: sourcesFor(sources),
        notices: [
          ...notices,
          {
            code: 'not_found',
            message:
              'No published record matches this bill phase. Call itparl_search_bills to find its canonical key.',
          },
        ],
      };
    const [details, votes] = await Promise.all([
      hydrateBill(identity, ctx.signal),
      findBillVotes(
        identity,
        { all_votes, ...(limit !== undefined && { limit }), ...(cursor && { cursor }) },
        ctx.signal,
      ),
    ]);
    const modern = typeof identity.legislature === 'number' && identity.legislature >= 13;
    return {
      ...details,
      ...votes,
      found: true as const,
      next_cursor: votes.all_votes?.next_cursor ?? null,
      notices: [...details.notices, ...votes.notices],
      sources: sourcesFor(modern ? ['camera', 'senato'] : details.sources),
    };
  },
  format: formatResult,
});
