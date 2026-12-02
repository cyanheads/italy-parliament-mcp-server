/** @fileoverview Search debate metadata from the two chambers of the Italian Parliament. */

import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { debateInput, debateOutput } from '../../../services/parliament/debate-schema.js';
import { searchDebates } from '../../../services/parliament/debates.js';
import { formatResult } from '../../../services/parliament/result-format.js';

export const searchDebatesTool = tool('itparl_search_debates', {
  description:
    'Find Camera plenary or committee discussions and Senate interventions by legislature, sitting date, bill, or speaker. Camera also supports discussion title and sitting keys and returns every identified speaker with published record links when available. The source graphs provide debate metadata.',
  annotations: { readOnlyHint: true },
  input: debateInput,
  output: debateOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A filter is invalid or applies only to Camera discussions.',
      recovery:
        'Check the date interval and use the identifiers and legislatures reference topics.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A continuation is malformed or belongs to different filters.',
      recovery: 'Repeat the previous search with its original filters and next_cursor.',
      thrownBy: 'service',
    },
  ],
  handler: (input, ctx) => searchDebates(input, ctx.signal),
  format: formatResult,
});
