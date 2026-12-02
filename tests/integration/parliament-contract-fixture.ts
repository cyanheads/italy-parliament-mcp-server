/** @fileoverview HTTP fixtures and text parity checks for curated Parliament tools. */
import type { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, vi } from 'vitest';
import { z } from 'zod';

vi.mock('@/services/parliament/upstream-fetch.js', () => ({
  fetchUpstream: (url: URL, init: RequestInit) => fetch(url, init),
}));

export const camera = 'http://dati.camera.it/ocd/';
export const senate = 'http://dati.senato.it/';
export const dc = 'http://purl.org/dc/elements/1.1/';

export const uri = (value: string) => ({ type: 'uri', value });
export const literal = (value: string) => ({ type: 'literal', value });
type Binding = Record<string, ReturnType<typeof uri>>;
type Fixture = (query: string, chamber: 'camera' | 'senato') => Binding[] | Response;

/** Stub only the fixed endpoint, retaining the request queries for predicate assertions. */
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
    const reply = fixture(query, chamber);
    if (reply instanceof Response) return Promise.resolve(reply);
    const vars = [...new Set(reply.flatMap((row) => Object.keys(row)))];
    return Promise.resolve(Response.json({ head: { vars }, results: { bindings: reply } }));
  });
  return requests;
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
