/** @fileoverview Report explicitly supplied blank filters without altering search state. */

import type { Notice } from './pagination.js';

/** Omit blank filter values before searching and add one notice to a successful result. */
export async function runSearchWithBlankFilterNotice<
  Input extends object,
  Result extends { notices: Notice[] },
>(
  input: Input,
  fields: readonly (keyof Input & string)[],
  search: (filters: Input) => Promise<Result>,
): Promise<Result> {
  const blank = fields.filter((field) => {
    const value = input[field];
    return typeof value === 'string' && value.trim() === '';
  });
  if (!blank.length) return search(input);

  const filters = { ...input };
  for (const field of blank) delete filters[field];
  const result = await search(filters);
  return {
    ...result,
    notices: [
      ...result.notices,
      { code: 'blank_filter_ignored', message: `Ignored blank filters: ${blank.join(', ')}.` },
    ],
  };
}
