/** @fileoverview Attribute the completed contributors to a federated Parliament read. */

import { McpError, requestCancelled } from '@cyanheads/mcp-ts-core/errors';
import type { Notice } from './pagination.js';
import type { Chamber } from './sparql-client.js';

function partialNotice(chamber: Chamber, error: unknown): Notice | undefined {
  if (!(error instanceof McpError)) return;
  const reason = error.data?.reason;
  switch (reason) {
    case 'upstream_rate_limited':
    case 'upstream_unavailable':
    case 'upstream_timeout':
    case 'upstream_invalid_response':
    case 'upstream_response_too_large':
      return {
        code: 'partial_source_coverage',
        chamber,
        reason,
        message: `${error.message} Continue with the available source or restart without a cursor to retry both chambers.`,
      };
  }
  return undefined;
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
  const failures: unknown[] = [];
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      completed.push(result.value);
      continue;
    }
    const chamber = chambers[index];
    const notice = chamber && allowPartial && partialNotice(chamber, result.reason);
    if (!notice) throw result.reason;
    notices.push(notice);
    failures.push(result.reason);
  }
  if (completed.length === 0 && failures.length > 0) throw failures[0];
  return { completed, notices };
}
