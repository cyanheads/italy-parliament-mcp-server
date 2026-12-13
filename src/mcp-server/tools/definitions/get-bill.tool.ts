/**
 * @fileoverview Trace every phase of a bill and find its associated votes.
 * @module mcp-server/tools/definitions/get-bill
 */
import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getBill } from '../../../services/parliament/bill-index.js';
import { getBillInput, getBillOutput } from '../../../services/parliament/bill-schema.js';
import { formatResult } from '../../../services/parliament/result-format.js';

/** Trace an iter by canonical phase key, bill number, or official RDF URI. */
export const getBillTool = tool('itparl_get_bill', {
  title: 'Trace an Italian Parliament bill',
  description:
    'Trace a bill through its ordered chamber phases with published texts, signatures, rapporteurs, committee assignments, status history, final or confidence votes, and the enacted law number and date when published. Accepts a phase key such as 19:C.3189, an unqualified number such as S.2053, or an official phase URI. Pass include: ["all_votes"] to page through associated votes including amendment votes.',
  annotations: { readOnlyHint: true },
  input: getBillInput,
  output: getBillOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A bill selector is invalid or vote pagination is supplied without all_votes.',
      recovery:
        'Use a phase key from itparl_search_bills. Pass include: ["all_votes"] or omit limit and cursor.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The vote cursor is malformed or belongs to another bill.',
      recovery:
        'Pass all_votes.next_cursor as cursor with the same bill selector and include: ["all_votes"], or omit cursor to restart.',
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
    const { include, limit, cursor } = input;
    const all_votes = include?.includes('all_votes') ?? false;
    if (!all_votes && (limit !== undefined || cursor !== undefined))
      throw ctx.fail('invalid_selector', 'Vote pagination requires include: ["all_votes"].');
    return getBill(
      input,
      {
        all_votes,
        ...(limit !== undefined && { limit }),
        ...(cursor !== undefined && { cursor }),
      },
      ctx.signal,
    );
  },
  format: formatResult,
});
