/** @fileoverview Fixed Camera and Senate SPARQL transports with independent pacing. */

import { Buffer } from 'node:buffer';
import { setTimeout as delay } from 'node:timers/promises';
import {
  internalError,
  McpError,
  rateLimited,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { z } from 'zod';
import { referencePrefixes } from './reference-data.js';
import { fetchUpstream, type ParliamentRequest } from './upstream-fetch.js';

export const chamberSchema = z.enum(['camera', 'senato']).describe('Italian Parliament chamber.');
export type Chamber = z.infer<typeof chamberSchema>;

/** Upstream failures eligible for partial coverage when another contributor can answer. */
export const upstreamPartialReason = z.enum([
  'upstream_rate_limited',
  'upstream_unavailable',
  'upstream_timeout',
  'upstream_invalid_response',
  'upstream_response_too_large',
]);
export type UpstreamPartialReason = z.infer<typeof upstreamPartialReason>;

/** Read the failure reason without swallowing cancellation or query errors. */
export function partialFailureReason(error: unknown, signal: AbortSignal) {
  if (signal.aborted || !(error instanceof McpError)) return;
  return upstreamPartialReason.safeParse(error.data?.reason).data;
}

/** Identify a recoverable failure of an optional Senate source. */
export function senateFallbackReason(error: unknown, signal: AbortSignal) {
  if (!(error instanceof McpError) || error.data?.chamber !== 'senato') return;
  return partialFailureReason(error, signal);
}

const endpoints = {
  camera: 'https://dati.camera.it/sparql',
  senato: 'https://dati.senato.it/sparql',
} as const;

export const sourceSchema = z
  .strictObject({
    name: z.string().describe('Official publisher name.'),
    chamber: chamberSchema,
    url: z
      .string()
      .regex(/^https:\/\/[^\s]+$/u)
      .describe('Official HTTPS source URL.'),
    license: z.string().describe('Published source data license.'),
  })
  .describe('Attribution for a contributing Parliament source.');

const sourceMetadata = {
  camera: { name: 'Camera dei deputati', license: 'CC BY-SA 4.0' },
  senato: { name: 'Senato della Repubblica', license: 'CC BY 3.0' },
} as const;

/** Attribute only the sources that contributed to a result. */
export function sourcesFor(chambers: readonly Chamber[]): z.infer<typeof sourceSchema>[] {
  return [...new Set(chambers)].map((chamber) => ({
    chamber,
    url: endpoints[chamber],
    ...sourceMetadata[chamber],
  }));
}

const iri = z.string().regex(/^[A-Za-z][A-Za-z0-9+.-]*:[^\s<>"{}|^\\`]*$/u);
const spacedWebLink = /^https?:\/\/[^\s/?#]+[/?#]/iu;

/** Encode the literal spaces found in published web links, retaining the published URL spelling. */
export function encodePublishedLinkSpaces(value: string): string {
  return spacedWebLink.test(value) ? value.replaceAll(' ', '%20') : value;
}

const rdfTermSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('uri'), value: z.string() }),
  z.strictObject({ type: z.literal('bnode'), value: z.string().min(1) }),
  z.strictObject({
    type: z.literal('literal'),
    value: z.string(),
    datatype: iri.optional(),
    'xml:lang': z
      .string()
      .regex(/^[A-Za-z]+(?:-[A-Za-z0-9]+)*$/u)
      .optional(),
  }),
  z.strictObject({ type: z.literal('typed-literal'), value: z.string(), datatype: iri }),
]);

export interface RdfTerm {
  datatype?: string;
  language?: string;
  type: 'uri' | 'bnode' | 'literal' | 'typed-literal';
  value: string;
}

export interface SelectResult {
  rows: Record<string, RdfTerm>[];
  variables: string[];
}

export interface AskResult {
  boolean: boolean;
}

export interface QueryOptions {
  /**
   * Extra cache-key material for a query whose answer depends on an earlier read, such as an
   * OFFSET page keyed to the row the previous page ended on.
   */
  cacheScope?: string;
  maxResponseBytes?: number;
  raw?: boolean;
  timeoutMs?: number;
  ttlMs?: number;
}

const head = z.object({ vars: z.array(z.string().min(1)) });
const selectEnvelope = z.object({
  head,
  results: z.object({ bindings: z.array(z.unknown()) }),
  boolean: z.never().optional(),
});
const askEnvelope = z
  .object({
    head: z.object({ vars: z.never().optional() }),
    boolean: z.boolean(),
    results: z.never().optional(),
  })
  .transform(({ boolean }) => ({ boolean }));

function parseSelect(payload: unknown): SelectResult | undefined {
  const parsed = selectEnvelope.safeParse(payload);
  if (!parsed.success) return;
  const variables = parsed.data.head.vars;
  const expected = new Set(variables);
  if (expected.size !== variables.length) return;
  const rows: SelectResult['rows'] = [];
  for (const binding of parsed.data.results.bindings) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return;
    const row: Record<string, RdfTerm> = Object.create(null);
    for (const [variable, term] of Object.entries(binding)) {
      if (!expected.has(variable)) return;
      const parsedTerm = rdfTermSchema.safeParse(term);
      if (!parsedTerm.success) return;
      const { type, value } = parsedTerm.data;
      if (type === 'uri' && !iri.safeParse(value).success) {
        const encoded = encodePublishedLinkSpaces(value);
        if (encoded === value || !iri.safeParse(encoded).success || !URL.canParse(encoded)) return;
      }
      const datatype = 'datatype' in parsedTerm.data ? parsedTerm.data.datatype : undefined;
      const language = 'xml:lang' in parsedTerm.data ? parsedTerm.data['xml:lang'] : undefined;
      if (datatype && language) return;
      row[variable] = { type, value, ...(datatype && { datatype }), ...(language && { language }) };
    }
    rows.push(row);
  }
  return { variables, rows };
}

const pacing = {
  camera: createPacer({ name: 'itparl_camera', maxConcurrent: 2 }),
  senato: createPacer({ name: 'itparl_senato', maxConcurrent: 2 }),
};

const oneHourMs = 3_600_000;
const deadlineMs = 25_000;
/** Optional vocabulary must leave a usable primary search result after at most a short wait. */
export const vocabularyTimeoutMs = 2_000;
const cacheMaxBytes = 16 * 1024 * 1024;
// A single upstream result may be as large as the entire serialized result cache.
const responseMaxBytes = cacheMaxBytes;
const cache = new Map<string, { json: string; expiresAt: number; sizeBytes: number }>();
let cachedBytes = 0;

function removeCached(key: string, sizeBytes: number) {
  cache.delete(key);
  cachedBytes -= sizeBytes;
}

function storeCached(key: string, json: string, ttlMs: number) {
  const sizeBytes = Buffer.byteLength(key) + Buffer.byteLength(json);
  if (sizeBytes > cacheMaxBytes) return;
  const previous = cache.get(key);
  if (previous) removeCached(key, previous.sizeBytes);
  for (const [oldKey, entry] of cache) {
    if (cachedBytes + sizeBytes <= cacheMaxBytes) break;
    removeCached(oldKey, entry.sizeBytes);
  }
  cache.set(key, { json, sizeBytes, expiresAt: Date.now() + ttlMs });
  cachedBytes += sizeBytes;
}

const jsonMime = 'application/sparql-results+json';
/** Safe serialized full-URL ceiling for Senate GET requests (gateway rejects past ~2,048 bytes). */
export const senateGetUrlMaxBytes = 1_900;

/** Exact serialized URL length of a Senate SPARQL GET request. */
export function senateGetUrlLength(text: string): number {
  const endpoint = new URL(endpoints.senato);
  endpoint.search = new URLSearchParams({ query: text, format: jsonMime }).toString();
  return endpoint.toString().length;
}

/** Partition items into consecutive batches whose built Senate GET URLs stay within maxBytes. */
export function batchSenateQuery<T>(
  items: readonly T[],
  build: (batch: readonly T[]) => string,
  maxBytes = senateGetUrlMaxBytes,
): { items: T[]; query: string }[] {
  const batches: { items: T[]; query: string }[] = [];
  let current: T[] = [];
  let currentQuery = '';
  for (const item of items) {
    const candidate = [...current, item];
    const query = build(candidate);
    if (current.length > 0 && senateGetUrlLength(query) > maxBytes) {
      batches.push({ items: current, query: currentQuery });
      current = [item];
      currentQuery = build(current);
    } else {
      current = candidate;
      currentQuery = query;
    }
  }
  if (current.length > 0) batches.push({ items: current, query: currentQuery });
  return batches;
}

/** Partition items into URL-budgeted GET batches on Senate or fixed-size POST batches on Camera. */
export function batchByChamber<T>(
  chamber: Chamber,
  items: readonly T[],
  cameraBatchSize: number,
  buildSenateQuery: (batch: readonly T[]) => string,
): T[][] {
  if (chamber === 'senato') {
    return batchSenateQuery(items, buildSenateQuery).map(({ items: batch }) => batch);
  }
  const batches: T[][] = [];
  for (let start = 0; start < items.length; start += cameraBatchSize) {
    batches.push(items.slice(start, start + cameraBatchSize));
  }
  return batches;
}

export interface PrefixDeclaration {
  declaration: string;
  pattern: RegExp;
}

/** Pre-compile a SPARQL PREFIX declaration and boundary matcher for repeated query builds. */
export function prefixDeclaration(prefix: string, namespace: string): PrefixDeclaration {
  return {
    declaration: `PREFIX ${prefix}:<${namespace}>`,
    pattern: new RegExp(`(?<![A-Za-z0-9_:])${prefix}:(?![/])`, 'u'),
  };
}

const standardPrefixes: readonly PrefixDeclaration[] = referencePrefixes.map(
  ({ prefix, namespace }) => prefixDeclaration(prefix, namespace),
);

/** Emit only the PREFIX declarations referenced in a SPARQL query body. */
export function sparqlPrefixes(body: string, extra: readonly PrefixDeclaration[] = []): string {
  const declarations: string[] = [];
  for (const { pattern, declaration } of standardPrefixes) {
    if (pattern.test(body)) declarations.push(declaration);
  }
  for (const { pattern, declaration } of extra) {
    if (pattern.test(body)) declarations.push(declaration);
  }
  return declarations.join(' ');
}

const diagnosticMaxBytes = 256;
export const responseTooLargeRecovery =
  'Use a smaller LIMIT, narrower filters or fewer projected fields. For paginated tools, use a smaller limit and continue with next_cursor.';

function responseTooLarge(chamber: Chamber, limitBytes: number) {
  return serviceUnavailable(
    `The ${chamber} endpoint returned more than ${limitBytes} bytes of SPARQL data.`,
    {
      chamber,
      reason: 'upstream_response_too_large',
      recovery: { hint: responseTooLargeRecovery },
    },
  );
}

async function discardBody(body: ReadableStream<Uint8Array> | null) {
  try {
    await body?.cancel();
  } catch {
    // Cleanup must preserve the error already determined from response headers.
  }
}

/** Fetch decodes Content-Encoding before exposing bytes through the response stream. */
async function readBody(
  body: ReadableStream<Uint8Array> | null,
  limitBytes: number,
  mode: 'complete' | 'prefix',
): Promise<string | undefined> {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let remaining = limitBytes;
  let text = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      const { value } = part;
      if (mode === 'complete' && value.byteLength > remaining) return undefined;
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.byteLength;
      if (mode === 'prefix' && remaining <= 0) return text;
    }
  } finally {
    reader.releaseLock();
    await discardBody(body);
  }
}

function invalidResponse(chamber: Chamber) {
  return serviceUnavailable(`The ${chamber} endpoint returned invalid SPARQL JSON.`, {
    chamber,
    reason: 'upstream_invalid_response',
  });
}

function unavailable(chamber: Chamber, raw: boolean, status?: number, retryAfterMs?: number) {
  return serviceUnavailable(`The ${chamber} SPARQL endpoint is unavailable.`, {
    chamber,
    reason: 'upstream_unavailable',
    ...(!raw && {
      retryable: true,
      recovery: {
        hint: 'Retry when the chamber endpoint is available or select the other chamber where supported.',
      },
    }),
    ...(status !== undefined && { status }),
    ...(retryAfterMs !== undefined && { retryAfter: Math.ceil(retryAfterMs / 1000) }),
  });
}

/**
 * The F5 gateway in front of the Camera endpoint answers some valid SPARQL with HTTP 200 and a
 * `Request Rejected` HTML page. The refusal is deterministic for the query text, so it is never
 * retried: raw queries get `upstream_rejected_query`, and curated queries report the chamber as
 * unavailable so a two-chamber first page can still degrade to its other half.
 */
const gatewayBlockPage = /<title>\s*Request Rejected\s*<\/title>/iu;
const gatewayRefusals = new WeakSet<McpError>();

/** Whether a curated read failed on a gateway refusal, which repeats for the same query. */
export function isGatewayRefusal(error: unknown): boolean {
  return error instanceof McpError && gatewayRefusals.has(error);
}

function gatewayRefused(chamber: Chamber, raw: boolean) {
  const diagnostic = `The ${chamber} endpoint’s gateway refused the query with a Request Rejected page.`;
  if (raw) return rejected(chamber, raw, 'upstream_rejected_query', diagnostic);
  const refusal = serviceUnavailable(diagnostic, {
    chamber,
    reason: 'upstream_unavailable',
    recovery: {
      hint: 'The gateway refuses this query each time. Select the other chamber where supported.',
    },
  });
  gatewayRefusals.add(refusal);
  return refusal;
}

function timedOut(chamber: Chamber) {
  return timeout(`The ${chamber} SPARQL request timed out.`, {
    chamber,
    reason: 'upstream_timeout',
    recovery: { hint: 'Narrow the query by legislature or date, or query one chamber.' },
  });
}

function rejected(
  chamber: Chamber,
  raw: boolean,
  reason: 'query_syntax' | 'query_sort_window' | 'upstream_rejected_query',
  diagnostic: string,
) {
  const message = `The ${chamber} SPARQL endpoint refused the query. ${diagnostic}`;
  if (!raw) return internalError(message, { chamber, reason: 'template_error' });
  return validationError(message, {
    chamber,
    reason,
    recovery: {
      hint:
        reason === 'query_sort_window'
          ? 'Use a continuation filter and see the query_constraints reference topic.'
          : 'See the query_constraints reference topic for accepted SPARQL syntax.',
    },
  });
}

class RetryableRequest extends Error {
  readonly retryAfterMs: number;
  /** The wait the publisher sent in Retry-After, reported on the final error. */
  readonly publishedRetryAfterMs: number | undefined;
  readonly status: number | undefined;

  constructor(status?: number, publishedRetryAfterMs?: number) {
    super('SPARQL request can be retried.');
    this.retryAfterMs = publishedRetryAfterMs ?? 300;
    this.publishedRetryAfterMs = publishedRetryAfterMs;
    this.status = status;
  }
}

function retryAfter(response: Awaited<ReturnType<typeof fetchUpstream>>): number | undefined {
  const value = response.headers.get('retry-after');
  if (!value) return;
  if (/^\d+$/u.test(value)) {
    const seconds = Number(value);
    if (Number.isSafeInteger(seconds) && Number.isSafeInteger(seconds * 1000))
      return seconds * 1000;
    return;
  }
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(value)) return;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

async function fetchQuery(
  chamber: Chamber,
  text: string,
  raw: boolean,
  signal: AbortSignal,
  maxResponseBytes: number,
): Promise<unknown> {
  const endpoint = new URL(endpoints[chamber]);
  const headers = new Headers({ Accept: jsonMime, 'User-Agent': 'italy-parliament-mcp-server' });
  const params = new URLSearchParams({ query: text });
  const init: ParliamentRequest = { headers, credentials: 'omit', redirect: 'manual', signal };
  if (chamber === 'camera') {
    init.method = 'POST';
    headers.set('Content-Type', 'application/x-www-form-urlencoded');
    init.body = params;
  } else {
    params.set('format', jsonMime);
    endpoint.search = params.toString();
  }

  let response: Awaited<ReturnType<typeof fetchUpstream>>;
  try {
    response = await fetchUpstream(endpoint, init);
  } catch {
    signal.throwIfAborted();
    throw new RetryableRequest();
  }

  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const status = response.status;
  const json = mime === jsonMime || mime === 'application/json';
  const gatewayPage =
    chamber === 'camera' && status === 200 && (mime === 'text/plain' || mime === 'text/html');
  const diagnostic = gatewayPage || (mime === 'text/plain' && (status === 400 || status === 500));
  if (!(response.ok && json) && !diagnostic) await discardBody(response.body);
  if (status === 429) {
    const retryAfterMs = retryAfter(response);
    throw rateLimited(`The ${chamber} SPARQL endpoint is rate limited.`, {
      chamber,
      reason: 'upstream_rate_limited',
      ...(retryAfterMs !== undefined && { retryAfter: Math.ceil(retryAfterMs / 1000) }),
    });
  }
  if (status === 502 || status === 504) throw timedOut(chamber);
  if (status === 503) throw new RetryableRequest(status, retryAfter(response));
  if (diagnostic) {
    let prefix: string | undefined;
    try {
      prefix = await readBody(response.body, diagnosticMaxBytes, 'prefix');
    } catch {
      signal.throwIfAborted();
      throw unavailable(chamber, raw, status);
    }
    if (gatewayPage && gatewayBlockPage.test(prefix ?? '')) throw gatewayRefused(chamber, raw);
    if (status === 400 && /^\s*Virtuoso 37000 Error SP030\b/u.test(prefix ?? '')) {
      throw rejected(chamber, raw, 'query_syntax', 'Virtuoso SP030 syntax error.');
    }
    if (status === 400 && /^\s*Virtuoso 37000 Error SP031\b/u.test(prefix ?? '')) {
      throw rejected(
        chamber,
        raw,
        'upstream_rejected_query',
        'Virtuoso SP031 query compilation error.',
      );
    }
    if (status === 500 && /^\s*Virtuoso 22023 Error SR353\b/u.test(prefix ?? '')) {
      throw rejected(
        chamber,
        raw,
        'query_sort_window',
        'Virtuoso SR353 sorted window exceeds 10,000 rows.',
      );
    }
  }
  if (
    chamber === 'senato' &&
    status === 403 &&
    mime === 'text/html' &&
    /\bUNION\s*\{\s*SELECT\b/iu.test(text) &&
    /cloudfront/i.test(response.headers.get('x-cache') ?? '')
  ) {
    throw rejected(
      chamber,
      raw,
      'upstream_rejected_query',
      'The Senate gateway refused a SELECT in a UNION branch.',
    );
  }
  if (status === 414) {
    const factory = raw ? validationError : internalError;
    throw factory(`The ${chamber} endpoint rejected the request URL as too long.`, {
      chamber,
      reason: raw ? 'upstream_rejected_query' : 'template_error',
      recovery: { hint: 'Narrow the query or split its selectors into smaller batches.' },
    });
  }
  if (!response.ok || mime === 'text/html') throw unavailable(chamber, raw, status);
  if (!json) throw invalidResponse(chamber);
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  const length = response.headers.get('content-length');
  if (
    (!encoding || encoding === 'identity') &&
    length &&
    /^\d+$/u.test(length) &&
    Number(length) > maxResponseBytes
  ) {
    await discardBody(response.body);
    throw responseTooLarge(chamber, maxResponseBytes);
  }
  let body: string | undefined;
  try {
    body = await readBody(response.body, maxResponseBytes, 'complete');
  } catch {
    signal.throwIfAborted();
    throw new RetryableRequest();
  }
  if (body === undefined) throw responseTooLarge(chamber, maxResponseBytes);
  try {
    return JSON.parse(body);
  } catch {
    throw invalidResponse(chamber);
  }
}

async function query<T>(
  chamber: Chamber,
  form: 'select' | 'ask',
  text: string,
  caller: AbortSignal,
  options: QueryOptions,
  parse: (payload: unknown) => T | undefined,
): Promise<T> {
  const {
    cacheScope = '',
    raw = false,
    ttlMs = oneHourMs,
    maxResponseBytes = responseMaxBytes,
    timeoutMs = deadlineMs,
  } = options;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([caller, deadline]);
  const startedAt = performance.now();
  const key =
    raw || ttlMs <= 0
      ? undefined
      : JSON.stringify([chamber, form, ttlMs, maxResponseBytes, text, cacheScope]);
  try {
    signal.throwIfAborted();
    if (key !== undefined) {
      const entry = cache.get(key);
      if (entry) {
        removeCached(key, entry.sizeBytes);
        if (entry.expiresAt > Date.now()) {
          cache.set(key, entry);
          cachedBytes += entry.sizeBytes;
          return JSON.parse(entry.json, (field, value) => {
            if (field === 'rows' && Array.isArray(value)) {
              for (const row of value) Object.setPrototypeOf(row, null);
            }
            return value;
          });
        }
      }
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await pacing[chamber].run(
          async (attemptSignal) => {
            const payload = await fetchQuery(chamber, text, raw, attemptSignal, maxResponseBytes);
            const parsed = parse(payload);
            if (parsed === undefined) throw invalidResponse(chamber);
            return parsed;
          },
          { signal },
        );
        signal.throwIfAborted();
        if (key !== undefined) storeCached(key, JSON.stringify(result), ttlMs);
        return result;
      } catch (error) {
        if (!(error instanceof RetryableRequest)) throw error;
        if (attempt || error.retryAfterMs >= timeoutMs - (performance.now() - startedAt)) {
          throw unavailable(chamber, raw, error.status, error.publishedRetryAfterMs);
        }
        await delay(error.retryAfterMs, undefined, { signal });
      }
    }
  } catch (error) {
    if (caller.aborted) throw requestCancelled('The SPARQL request was cancelled.', { chamber });
    if (deadline.aborted) throw timedOut(chamber);
    throw error;
  }
}

/** Retrieve a validated SPARQL SELECT result with unbound variables omitted. */
export function select(
  chamber: Chamber,
  text: string,
  signal: AbortSignal,
  options: QueryOptions = {},
): Promise<SelectResult> {
  return query(chamber, 'select', text, signal, options, (payload) => parseSelect(payload));
}

/** Retrieve a validated SPARQL ASK result, preserving false. */
export function ask(
  chamber: Chamber,
  text: string,
  signal: AbortSignal,
  options: QueryOptions = {},
): Promise<AskResult> {
  return query(
    chamber,
    'ask',
    text,
    signal,
    options,
    (payload) => askEnvelope.safeParse(payload).data,
  );
}
