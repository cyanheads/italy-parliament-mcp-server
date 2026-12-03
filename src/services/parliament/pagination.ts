/** @fileoverview Limit and keyset cursor conventions shared by Parliament tools. */

import { Buffer } from 'node:buffer';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import { chamberSchema } from './sparql-client.js';

export const pageInputShape = {
  limit: z
    .int()
    .positive()
    .optional()
    .describe('Maximum items to return. The tool applies its published cap.'),
  cursor: z.string().min(1).optional().describe('Continue from next_cursor with the same filters.'),
};

const noticeFields = {
  message: z.string().describe('Coverage, recovery, or pagination information.'),
  reference_topic: z.string().optional().describe('Topic to request with itparl_list_reference.'),
};

export const noticeSchema = z
  .union([
    z
      .strictObject({
        ...noticeFields,
        code: z
          .literal('partial_source_coverage')
          .describe('A required chamber did not contribute to this first page.'),
        chamber: chamberSchema,
        reason: z.string().describe('Machine-readable upstream failure reason.'),
      })
      .describe('A chamber omitted from the federated search.'),
    z
      .strictObject({
        ...noticeFields,
        code: z
          .string()
          .refine((code) => code !== 'partial_source_coverage')
          .describe('Machine-readable notice code.'),
      })
      .describe('Coverage or pagination notice.'),
  ])
  .describe('Information about the result or its coverage.');

export type Notice = z.infer<typeof noticeSchema>;

/** Resolve the effective page size and describe any cap applied. */
export function applyLimit(limit: number | undefined, max: number, defaultLimit = 25) {
  const requested = limit ?? defaultLimit;
  const limit_applied = Math.min(requested, max);
  const notices: Notice[] =
    requested > max
      ? [{ code: 'limit_clamped', message: `The requested limit was reduced to ${max}.` }]
      : [];
  return { limit_applied, notices };
}

const cursorSchema = z.strictObject({
  version: z.literal(1),
  tool: z.string(),
  filters: z.unknown(),
  after: z.unknown(),
});

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;
  const source: Record<string, unknown> = Object.create(null);
  for (const [key, entry] of Object.entries(value).sort(([a], [b]) =>
    a < b ? -1 : Number(a > b),
  )) {
    source[key] = sorted(entry);
  }
  return source;
}

/** Compare only the values present in the normalized filter shape. */
function matchesFilters(submitted: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    if (!Array.isArray(submitted) || submitted.length !== expected.length) return false;
    for (const [index, entry] of expected.entries()) {
      if (!matchesFilters(submitted[index], entry ?? null)) return false;
    }
    return true;
  }
  if (expected === null || typeof expected !== 'object') return submitted === expected;
  if (submitted === null || typeof submitted !== 'object' || Array.isArray(submitted)) return false;
  const actual: Record<string, unknown> = submitted as Record<string, unknown>;
  const entries = Object.entries(expected).filter(([, entry]) => entry !== undefined);
  return (
    Object.keys(actual).length === entries.length &&
    entries.every(
      ([key, entry]) => Object.hasOwn(actual, key) && matchesFilters(actual[key], entry),
    )
  );
}

/** Encode the normalized filters and continuation state for this tool. */
export function encodeCursor(tool: string, filters: unknown, after: unknown): string {
  return Buffer.from(
    JSON.stringify({ version: 1, tool, filters: sorted(filters), after }),
    'utf8',
  ).toString('base64url');
}

/** Peek at the unvalidated cursor envelope before reconstructing its normalized filters. */
export function peekCursor(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

function invalidCursor() {
  return validationError(
    'Invalid cursor for these search filters.',
    {
      reason: 'invalid_cursor',
      field: 'cursor',
      recovery: {
        hint: 'Pass the previous next_cursor with the same search filters or omit cursor to restart.',
      },
    },
    { literals: ['cursor', 'next_cursor'] },
  );
}

/** Assert that cursor state belongs to this tool and filter set, then parse its ordering tuple. */
export function decodeCursor<Schema extends z.ZodType>(
  cursor: string,
  tool: string,
  filters: unknown,
  afterSchema: Schema,
): z.infer<Schema> {
  const bytes = Buffer.from(cursor, 'base64url');
  if (bytes.toString('base64url') !== cursor) throw invalidCursor();
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalidCursor();
  }
  const envelope = cursorSchema.safeParse(value);
  if (
    !envelope.success ||
    envelope.data.tool !== tool ||
    !matchesFilters(envelope.data.filters, filters)
  ) {
    throw invalidCursor();
  }
  const after = afterSchema.safeParse(envelope.data.after);
  if (!after.success) throw invalidCursor();
  return after.data;
}

/** Merge source-ordered lookahead lists and leave the first extra item unconsumed. */
export function mergePages<T>(
  lists: readonly (readonly T[])[],
  compare: (left: T, right: T) => number,
  limit: number,
): { items: T[]; hasMore: boolean } {
  const iterators = lists.map((list) => list[Symbol.iterator]());
  const current = iterators.map((iterator) => iterator.next());
  const items: T[] = [];
  while (items.length < limit) {
    let best: { value: T; index: number } | undefined;
    for (const [index, candidate] of current.entries()) {
      if (!candidate.done && (!best || compare(candidate.value, best.value) < 0)) {
        best = { value: candidate.value, index };
      }
    }
    if (!best) break;
    items.push(best.value);
    const iterator = iterators[best.index];
    if (iterator) current[best.index] = iterator.next();
  }
  return { items, hasMore: current.some((entry) => !entry.done) };
}
