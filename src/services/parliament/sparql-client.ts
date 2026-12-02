/** @fileoverview Fixed Camera and Senate SPARQL transports with independent pacing. */

import { Buffer } from 'node:buffer';
import { setTimeout as delay } from 'node:timers/promises';
import {
  internalError,
  rateLimited,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createPacer } from '@cyanheads/mcp-ts-core/utils';
import { z } from 'zod';

export const chamberSchema = z.enum(['camera', 'senato']).describe('Italian Parliament chamber.');
export type Chamber = z.infer<typeof chamberSchema>;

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
const rdfTermSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('uri'), value: iri }),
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
  raw?: boolean;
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
const cacheMaxBytes = 16 * 1024 * 1024;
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

function invalidResponse(chamber: Chamber) {
  return serviceUnavailable(`The ${chamber} endpoint returned invalid SPARQL JSON.`, {
    chamber,
    reason: 'upstream_invalid_response',
  });
}

function unavailable(chamber: Chamber, status?: number) {
  return serviceUnavailable(`The ${chamber} SPARQL endpoint is unavailable.`, {
    chamber,
    reason: 'upstream_unavailable',
    ...(status !== undefined && { status }),
  });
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
  readonly status: number | undefined;

  constructor(retryAfterMs: number, status?: number) {
    super('SPARQL request can be retried.');
    this.retryAfterMs = retryAfterMs;
    this.status = status;
  }
}

function retryAfter(response: Response): number | undefined {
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
): Promise<unknown> {
  const endpoint = new URL(endpoints[chamber]);
  const headers = new Headers({ Accept: jsonMime, 'User-Agent': 'italy-parliament-mcp-server' });
  const params = new URLSearchParams({ query: text });
  const init: RequestInit = { headers, credentials: 'omit', redirect: 'manual', signal };
  if (chamber === 'camera') {
    init.method = 'POST';
    headers.set('Content-Type', 'application/x-www-form-urlencoded');
    init.body = params;
  } else {
    params.set('format', jsonMime);
    endpoint.search = params.toString();
  }

  let response: Response;
  try {
    response = await fetch(endpoint, init);
  } catch {
    signal.throwIfAborted();
    throw new RetryableRequest(300);
  }

  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const status = response.status;
  const readBody =
    response.ok ||
    (mime === 'text/plain' && (status === 400 || status === 500)) ||
    (chamber === 'senato' && status === 403 && mime === 'text/html');
  let body = '';
  if (readBody) {
    try {
      body = await response.text();
    } catch {
      signal.throwIfAborted();
      if (response.ok) throw new RetryableRequest(300);
      throw unavailable(chamber, status);
    }
  } else {
    await response.body?.cancel();
  }
  if (status === 429) {
    const retryAfterMs = retryAfter(response);
    throw rateLimited(`The ${chamber} SPARQL endpoint is rate limited.`, {
      chamber,
      reason: 'upstream_rate_limited',
      ...(retryAfterMs !== undefined && { retryAfter: Math.ceil(retryAfterMs / 1000) }),
    });
  }
  if (status === 502 || status === 504) throw timedOut(chamber);
  if (status === 503) throw new RetryableRequest(retryAfter(response) ?? 300, status);
  if (mime === 'text/plain' && status === 400 && /^\s*Virtuoso 37000 Error SP030\b/u.test(body)) {
    throw rejected(chamber, raw, 'query_syntax', 'Virtuoso SP030 syntax error.');
  }
  if (mime === 'text/plain' && status === 500 && /^\s*Virtuoso 22023 Error SR353\b/u.test(body)) {
    throw rejected(
      chamber,
      raw,
      'query_sort_window',
      'Virtuoso SR353 sorted window exceeds 10,000 rows.',
    );
  }
  if (
    chamber === 'senato' &&
    status === 403 &&
    mime === 'text/html' &&
    /\bUNION\s*\{\s*SELECT\b/iu.test(text) &&
    (/Pagina non accessibile/iu.test(body) ||
      /cloudfront/i.test(response.headers.get('x-cache') ?? ''))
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
  if (!response.ok || mime === 'text/html') throw unavailable(chamber, status);
  if (mime !== jsonMime && mime !== 'application/json') throw invalidResponse(chamber);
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
  const { raw = false, ttlMs = oneHourMs } = options;
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = AbortSignal.any([caller, deadline]);
  const startedAt = performance.now();
  const key = raw || ttlMs <= 0 ? undefined : JSON.stringify([chamber, form, ttlMs, text]);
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
            const payload = await fetchQuery(chamber, text, raw, attemptSignal);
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
        if (attempt || error.retryAfterMs >= deadlineMs - (performance.now() - startedAt)) {
          throw unavailable(chamber, error.status);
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
  return query(chamber, 'select', text, signal, options, parseSelect);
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
