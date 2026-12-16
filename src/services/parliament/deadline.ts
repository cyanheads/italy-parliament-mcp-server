/** @fileoverview One deadline across every request, retry, and backoff a Parliament read chains. */

import { McpError, timeout } from '@cyanheads/mcp-ts-core/errors';
import { type Chamber, chamberSchema } from './sparql-client.js';

/** What a read reports when its deadline expires. */
interface DeadlineExpiry {
  /** The chamber the whole read covers. Without it, the chamber the interrupted request names. */
  chamber?: Chamber;
  message: string;
  recovery: string;
}

/**
 * Run `read` with a signal that also aborts after `budgetMs`. When the deadline expires and the
 * caller has not cancelled, fail upstream_timeout naming the chamber whose interrupted request
 * surfaced, which is either one when both were being read. Caller cancellation and earlier failures
 * propagate unchanged.
 */
export async function withinDeadline<T>(
  signal: AbortSignal,
  budgetMs: number,
  expiry: DeadlineExpiry,
  read: (bounded: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = AbortSignal.timeout(budgetMs);
  try {
    return await read(AbortSignal.any([signal, deadline]));
  } catch (error) {
    if (signal.aborted || !deadline.aborted) throw error;
    const chamber =
      expiry.chamber ??
      (error instanceof McpError ? chamberSchema.safeParse(error.data?.chamber).data : undefined);
    throw timeout(
      expiry.message,
      {
        ...(chamber && { chamber }),
        reason: 'upstream_timeout',
        recovery: { hint: expiry.recovery },
      },
      { cause: error },
    );
  }
}
