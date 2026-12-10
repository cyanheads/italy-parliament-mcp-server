/** @fileoverview Attribute the completed contributors to a federated Parliament read. */

import { McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import { z } from 'zod';
import type { Notice } from './pagination.js';
import {
  type Chamber,
  chamberSchema,
  isGatewayRefusal,
  partialFailureReason,
  upstreamPartialReason,
} from './sparql-client.js';

/** Chamber omitted from a partial page, as pinned in continuation cursors. */
export const partialCoverageSchema = z.strictObject({
  code: z.literal('partial_source_coverage'),
  chamber: chamberSchema,
  reason: upstreamPartialReason,
});

function partialNotice(chamber: Chamber, error: unknown, signal: AbortSignal): Notice | undefined {
  if (!(error instanceof McpError)) return;
  const reason = partialFailureReason(error, signal);
  if (!reason) return;
  return {
    code: 'partial_source_coverage',
    chamber,
    reason,
    message: isGatewayRefusal(error)
      ? `${error.message} Continue with the available source; the gateway refuses this query each time, so a restart returns the same refusal.`
      : `${error.message} Continue with the available source or restart without a cursor to retry both chambers.`,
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
    const notice = chamber && allowPartial && partialNotice(chamber, result.reason, signal);
    if (!notice) throw result.reason;
    notices.push(notice);
  }
  const first = results[0];
  if (completed.length === 0 && first?.status === 'rejected') throw first.reason;
  return { completed, notices };
}
