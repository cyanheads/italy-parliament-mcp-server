/** @fileoverview Attribute the completed contributors to a federated Parliament read. */

import { McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import type { Notice } from './pagination.js';
import { type Chamber, chamberSchema } from './sparql-client.js';

/** Upstream failure reasons that let a both-chamber first page continue with one chamber. */
const partialReason = z.enum([
  'upstream_rate_limited',
  'upstream_unavailable',
  'upstream_timeout',
  'upstream_invalid_response',
  'upstream_response_too_large',
]);

/** Chamber omitted from a partial page, as pinned in continuation cursors. */
export const partialCoverageSchema = z.strictObject({
  code: z.literal('partial_source_coverage'),
  chamber: chamberSchema,
  reason: partialReason,
});

function partialNotice(chamber: Chamber, error: unknown): Notice | undefined {
  if (!(error instanceof McpError)) return;
  const reason = partialReason.safeParse(error.data?.reason).data;
  if (!reason) return;
  return {
    code: 'partial_source_coverage',
    chamber,
    reason,
    message: `${error.message} Continue with the available source or restart without a cursor to retry both chambers.`,
  };
}

/** Collect successful reads in chamber order and degrade only eligible first-page searches. */
export async function readChambers<T>(
  chambers: readonly Chamber[],
  allowPartial: boolean,
  signal: AbortSignal,
  read: (chamber: Chamber) => Promise<T>,
): Promise<{ completed: { chamber: Chamber; value: T }[]; notices: Notice[] }> {
  if (signal.aborted) throw requestCancelled('The Parliament read was cancelled.');
  const results = await Promise.allSettled(
    chambers.map(async (chamber) => ({ chamber, value: await read(chamber) })),
  );
  if (signal.aborted) throw requestCancelled('The Parliament read was cancelled.');

  const completed: { chamber: Chamber; value: T }[] = [];
  const notices: Notice[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      completed.push(result.value);
      continue;
    }
    const chamber = chambers[index];
    const notice = chamber && allowPartial && partialNotice(chamber, result.reason);
    if (!notice) throw result.reason;
    notices.push(notice);
  }
  const first = results[0];
  if (completed.length === 0 && first?.status === 'rejected') throw first.reason;
  return { completed, notices };
}
