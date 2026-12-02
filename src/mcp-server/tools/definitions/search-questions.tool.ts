/** @fileoverview Search parliamentary questions, interpellations, motions and inspection acts. */
import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { questionInput, questionOutput } from '../../../services/parliament/question-schema.js';
import { searchQuestions } from '../../../services/parliament/questions.js';
import { formatResult } from '../../../services/parliament/result-format.js';

export const searchQuestionsTool = tool('itparl_search_questions', {
  description:
    'Find Italian parliamentary oversight acts by chamber, legislature, act type, signatory, or presentation date. Camera acts can also be filtered by recipient office and completion. Returns source links and a cursor.',
  annotations: { readOnlyHint: true },
  input: questionInput,
  output: questionOutput,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A date interval, legislature, or chamber selector conflicts with the source coverage.',
      recovery: 'Choose a published legislature or question type and check the chamber and dates.',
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
  handler: (input, ctx) => searchQuestions(input, ctx.signal),
  format: formatResult,
});
