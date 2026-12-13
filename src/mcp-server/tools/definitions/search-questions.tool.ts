/**
 * @fileoverview Search parliamentary questions, interpellations, motions and inspection acts.
 * @module mcp-server/tools/definitions/search-questions
 */
import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runSearchWithBlankFilterNotice } from '../../../services/parliament/blank-filters.js';
import { questionInput, questionOutput } from '../../../services/parliament/question-schema.js';
import { searchQuestions } from '../../../services/parliament/questions.js';
import { formatResult } from '../../../services/parliament/result-format.js';

export const searchQuestionsTool = tool('itparl_search_questions', {
  title: 'Search parliamentary questions',
  description:
    'Find Italian parliamentary oversight acts by chamber, legislature, published act number, act type, signatory, or presentation date. Recipient office and completion filters search Camera only. Match full act types from the question_types reference case-insensitively.',
  annotations: { readOnlyHint: true },
  input: questionInput,
  output: questionOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A date interval, legislature, or chamber selector conflicts with the source coverage.',
      recovery:
        'Check the legislature and date interval. Select Camera when filtering by recipient office or completion.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A continuation is malformed or belongs to different filters.',
      recovery: 'Repeat the previous search with its original filters and next_cursor.',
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
  handler: (input, ctx) =>
    runSearchWithBlankFilterNotice(input, ['addressee', 'member_id', 'number', 'type'], (filters) =>
      searchQuestions(filters, ctx.signal),
    ),
  format: formatResult,
});
