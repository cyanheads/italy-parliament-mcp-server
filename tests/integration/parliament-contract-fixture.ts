/** @fileoverview HTTP fixtures and text parity checks for curated Parliament tools. */
import type { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, vi } from 'vitest';
import { z } from 'zod';
import { cameraBlockPage, cameraGatewayRefusals } from './camera-gateway-guard.js';

vi.mock('@/services/parliament/upstream-fetch.js', () => ({
  fetchUpstream: (url: URL, init: RequestInit) => fetch(url, init),
}));

/** Camera queries the gateway would refuse, sent during the running test. */
const gatewayRefusals: { forms: string[]; query: string }[] = [];

/** The gateway's reply to a Camera query it refuses, recorded so the test fails; else undefined. */
function cameraGateway(query: string) {
  const forms = cameraGatewayRefusals(query);
  if (!forms.length) return;
  gatewayRefusals.push({ forms, query });
  return cameraBlockPage();
}

/** Remove and return the refusals recorded so far, for a test that sends one on purpose. */
export function takeGatewayRefusals() {
  return gatewayRefusals.splice(0);
}

// A refusal fails the test even when the code under test absorbs the block page as a degraded result.
afterEach(() => {
  const refused = takeGatewayRefusals();
  if (refused.length)
    throw new Error(
      `The Camera gateway refuses ${refused.length} curated ${refused.length === 1 ? 'query' : 'queries'}:\n${refused.map(({ forms, query }) => `- ${forms.join(', ')}: ${query}`).join('\n')}`,
    );
});

export const camera = 'http://dati.camera.it/ocd/';
export const senate = 'http://dati.senato.it/';
export const dc = 'http://purl.org/dc/elements/1.1/';

export const uri = (value: string) => ({ type: 'uri', value });
export const literal = (value: string) => ({ type: 'literal', value });
type Binding = Record<string, ReturnType<typeof uri>>;
type Fixture = (query: string, chamber: 'camera' | 'senato') => Binding[] | Response;

/**
 * Stub only the fixed endpoint, retaining the request queries for predicate assertions. A Camera
 * query the gateway refuses gets its block page and fails the test.
 */
export function installSparqlFixture(fixture: Fixture) {
  const requests: { query: string; chamber: 'camera' | 'senato' }[] = [];
  vi.stubGlobal('fetch', (input: URL, init: RequestInit) => {
    const endpoint = new URL(input);
    expect(endpoint.pathname).toBe('/sparql');
    expect(endpoint.protocol).toBe('https:');
    const chamber = endpoint.hostname === 'dati.camera.it' ? 'camera' : 'senato';
    expect(endpoint.hostname).toBe(`dati.${chamber}.it`);
    const query = (
      chamber === 'camera' && init.body instanceof URLSearchParams
        ? init.body
        : endpoint.searchParams
    ).get('query');
    if (query === null) throw new Error('SPARQL request omitted the query');
    requests.push({ query, chamber });
    const refused = chamber === 'camera' && cameraGateway(query);
    if (refused) return Promise.resolve(refused);
    const reply = fixture(query, chamber);
    if (reply instanceof Response) return Promise.resolve(reply);
    const vars = [...new Set(reply.flatMap((row) => Object.keys(row)))];
    return Promise.resolve(Response.json({ head: { vars }, results: { bindings: reply } }));
  });
  return requests;
}

/**
 * Stall selected queries and expose their active transport deadlines to the test. A Camera query
 * the gateway refuses gets its block page and fails the test.
 */
export async function withStalledSparql(
  shouldStall: (query: string) => boolean,
  count: number,
  check: (started: Promise<number[]>, expire: () => void) => Promise<void>,
) {
  const started = Promise.withResolvers<number[]>();
  const deadlines: { timeout: number; controller: AbortController }[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    deadlines.push({ timeout: ms, controller });
    return controller.signal;
  });
  let stalled = 0;
  const expire = () => {
    for (const { controller } of deadlines)
      controller.abort(new DOMException('Fixture deadline expired', 'TimeoutError'));
  };
  vi.stubGlobal('fetch', (url: URL, init: RequestInit) => {
    const query = (init.body instanceof URLSearchParams ? init.body : url.searchParams).get(
      'query',
    );
    const refused = query && new URL(url).hostname === 'dati.camera.it' && cameraGateway(query);
    if (refused) return Promise.resolve(refused);
    if (!query || !shouldStall(query))
      return Promise.resolve(Response.json({ head: { vars: [] }, results: { bindings: [] } }));
    const signal = init.signal;
    if (!signal) throw new Error('Expected a transport signal');
    if (++stalled === count) started.resolve(deadlines.slice(-count).map(({ timeout }) => timeout));
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  try {
    await check(started.promise, expire);
  } finally {
    expire();
    timeout.mockRestore();
  }
}

export function resultText(result: Awaited<ReturnType<typeof runToolContract>>) {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

/** Parse the published JSON text and compare the complete tree with structured content. */
export function expectParity(result: Awaited<ReturnType<typeof runToolContract>>) {
  const text = resultText(result);
  expect(result.isError, text).not.toBe(true);
  const match = /^Source data\n\n```json\n([\s\S]*?)\n```(?:\n|$)/u.exec(text);
  expect(match?.[1]).toBeDefined();
  const data = JSON.parse(match?.[1] ?? '');
  const { totalCount, ...structured } = z
    .record(z.string(), z.unknown())
    .parse(result.structuredContent);
  expect(structured).toEqual(data);
  if (totalCount !== undefined) expect(text).toContain(`${totalCount} total`);
  return structured;
}

export function continuation(data: Record<string, unknown>) {
  return z.string().min(1).parse(data.next_cursor);
}

/** Match the current-legislature discovery query sent to either chamber. */
export function isCurrentTermDiscovery(query: string) {
  return (
    query.includes('SELECT (MAX(?leg) AS ?term)') || query.includes('SELECT ?term WHERE { GRAPH')
  );
}
