/** @fileoverview Exercise the raw SPARQL tool through its contract and fixed transport. */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { querySparqlTool } from '@/mcp-server/tools/definitions/query-sparql.tool.js';

const mime = 'application/sparql-results+json';
const query = 'SELECT ?value WHERE { ?item rdfs:label ?value }';
vi.mock('@/services/parliament/upstream-fetch.js', () => ({
  fetchUpstream: (url: URL, init: RequestInit) => fetch(url, init),
}));
const fetchFixture = vi.fn<typeof fetch>();

function json(payload: unknown) {
  return Response.json(payload, { headers: { 'content-type': mime } });
}

function textSurface(result: Awaited<ReturnType<typeof runToolContract>>) {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

function expectTextParity(result: Awaited<ReturnType<typeof runToolContract>>) {
  expect(result.isError).not.toBe(true);
  const text = textSurface(result);
  const block = /^Source data\n\n```json\n([\s\S]*?)\n```(?:\n|$)/u.exec(text);
  expect(block?.[1]).toBeDefined();
  const structured = result.structuredContent;
  if (typeof structured !== 'object' || structured === null)
    throw new Error('Expected structured SPARQL result');
  const { totalCount, ...data } =
    'totalCount' in structured ? structured : { ...structured, totalCount: undefined };
  expect(JSON.parse(block?.[1] ?? '')).toEqual(data);
  if (totalCount !== undefined) expect(text).toContain(`${totalCount} total`);
  return text;
}

describe('itparl_query_sparql', () => {
  beforeEach(() => {
    fetchFixture.mockReset();
    fetchFixture.mockRejectedValue(new Error('Unexpected upstream call'));
    vi.stubGlobal('fetch', fetchFixture);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('keeps Camera link terms as published alongside valid rows', async () => {
    const published = 'http://archivio.camera.it/resources/ad07/low/imageD/de renzi_e.jpg';
    const rows = [
      { value: { type: 'uri', value: published } },
      { value: { type: 'literal', value: 'another row' } },
    ];
    fetchFixture.mockResolvedValueOnce(
      json({ head: { vars: ['value'] }, results: { bindings: rows } }),
    );
    const result = await runToolContract(querySparqlTool, { chamber: 'camera', query });
    expect(result.structuredContent).toMatchObject({ rows, row_count: 2 });
    expectTextParity(result);
  });

  it.each([
    ['existing SAMPLE', 'SELECT (SAMPLE(?x) AS ?v) WHERE { VALUES ?x { 1 } }'],
    [
      'grouped expression',
      'SELECT (COUNT(*) AS ?n) WHERE { VALUES ?x { "a" } } GROUP BY (SUBSTR(?x,1,1))',
    ],
    [
      'strings and alternatives',
      'SELECT (IF(STRLEN(?x)>0,CONCAT(?x,"b"),COALESCE(?x,"c")) AS ?v) WHERE { VALUES ?x { "a" } }',
    ],
    [
      'calendar and membership',
      'SELECT ?x WHERE { ?s dc:date ?x FILTER(YEAR(?x) = 2020 && MONTH(?x) NOT IN (3,4)) }',
    ],
    [
      'nested patterns',
      'SELECT ?x WHERE { ?x rdfs:label ?label FILTER EXISTS { ?x a ?type FILTER NOT EXISTS { ?type rdfs:label ?name } } MINUS { ?x dc:title "excluded" } }',
    ],
    [
      'aggregate separator',
      'SELECT (GROUP_CONCAT(DISTINCT ?x; SEPARATOR=", ") AS ?v) WHERE { VALUES ?x { "a" "b" } }',
    ],
  ])('submits Camera %s and preserves output parity', async (_, input) => {
    fetchFixture.mockResolvedValueOnce(json({ head: { vars: ['v'] }, results: { bindings: [] } }));
    const result = await runToolContract(querySparqlTool, { chamber: 'camera', query: input });
    expect(result.isError).not.toBe(true);
    expect(fetchFixture).toHaveBeenCalledOnce();
    expect(result.structuredContent).toMatchObject({ rows: [], row_count: 0 });
    expectTextParity(result);
  });

  it.each([
    ['MINUS', 'SELECT ?s WHERE { ?s ?p ?o MINUS { ?s dc:title ?t } }'],
    ['NOT EXISTS', 'SELECT ?s WHERE { ?s ?p ?o FILTER NOT EXISTS { ?s dc:title ?t } }'],
    ['COALESCE', 'SELECT (COALESCE(1,2) AS ?v) WHERE {}'],
    ['GROUP_CONCAT', 'SELECT (GROUP_CONCAT(?x) AS ?v) WHERE { ?s ?p ?x }'],
  ])('names the unsupported Senate construct %s', async (name, input) => {
    const result = await runToolContract(querySparqlTool, { chamber: 'senato', query: input });
    expect(result.structuredContent).toMatchObject({
      error: { message: expect.stringContaining(name), data: { reason: 'unsupported_query' } },
    });
    expect(textSurface(result)).toContain(name);
    expect(fetchFixture).not.toHaveBeenCalled();
  });

  it('preserves Senate RDF bindings, sparse rows, and the canonical submitted query', async () => {
    const datatype = 'http://www.w3.org/2001/XMLSchema#string';
    const url = 'https://dati.senato.it/ddl/59945.html#iter';
    const value = 'Città\n<script>test</script>\n```\n**dato**';
    fetchFixture.mockResolvedValueOnce(
      json({
        head: { vars: ['value', 'document'] },
        results: {
          bindings: [
            {
              value: { type: 'typed-literal', value, datatype },
              document: { type: 'uri', value: url },
            },
            { value: { type: 'literal', value: 'Seduta', 'xml:lang': 'it' } },
            { document: { type: 'bnode', value: 'b42' } },
          ],
        },
      }),
    );
    const result = await runToolContract(querySparqlTool, {
      chamber: 'senato',
      query:
        'SELECT ?value ?document WHERE { { SELECT ?value ?document WHERE { ?document rdfs:label ?value } LIMIT 20 } }',
      limit: 2000,
    });
    const request = fetchFixture.mock.calls[0];
    expect(request?.[0]).toBeInstanceOf(URL);
    const endpoint = new URL(String(request?.[0]));
    const submitted = endpoint.searchParams.get('query');
    expect(endpoint.origin + endpoint.pathname).toBe('https://dati.senato.it/sparql');
    expect(endpoint.searchParams.get('format')).toBe(mime);
    expect(request?.[1]).toMatchObject({ credentials: 'omit', redirect: 'manual' });
    expect(new Headers(request?.[1]?.headers).get('accept')).toBe(mime);
    expect(submitted).toMatch(/PREFIX rdfs:/iu);
    expect(submitted).toMatch(/LIMIT 20\b/iu);
    expect(submitted).toMatch(/LIMIT 1000\s*$/iu);
    expect(result.structuredContent).toEqual({
      form: 'select',
      variables: ['value', 'document'],
      rows: [
        {
          value: { type: 'typed-literal', value, datatype },
          document: { type: 'uri', value: url },
        },
        { value: { type: 'literal', value: 'Seduta', language: 'it' } },
        { document: { type: 'bnode', value: 'b42' } },
      ],
      row_count: 3,
      totalCount: 3,
      possibly_truncated: false,
      executed_query: submitted,
      elapsed_ms: expect.any(Number),
      notices: [{ code: 'limit_clamped', message: 'The requested limit was reduced to 1000.' }],
      sources: [
        {
          name: 'Senato della Repubblica',
          chamber: 'senato',
          url: 'https://dati.senato.it/sparql',
          license: 'CC BY 3.0',
        },
      ],
    });
    expect(expectTextParity(result)).toContain(`[document 2 · dati.senato.it](<${url}>)`);
  });

  it('posts ASK to Camera, preserves false, and bypasses the application cache', async () => {
    fetchFixture.mockImplementation(async () => json({ head: {}, boolean: false }));
    const input = {
      chamber: 'camera' as const,
      query: 'ASK WHERE { GRAPH <http://dati.camera.it/ocd/> { ?item rdfs:label "Seduta" } }',
    };
    for (let i = 0; i < 2; i += 1) {
      const result = await runToolContract(querySparqlTool, input);
      const request = fetchFixture.mock.calls[i];
      expect(String(request?.[0])).toBe('https://dati.camera.it/sparql');
      expect(request?.[1]).toMatchObject({
        method: 'POST',
        redirect: 'manual',
        credentials: 'omit',
      });
      expect(new Headers(request?.[1]?.headers).get('content-type')).toBe(
        'application/x-www-form-urlencoded',
      );
      const body = request?.[1]?.body;
      expect(body).toBeInstanceOf(URLSearchParams);
      expect(result.structuredContent).toMatchObject({
        form: 'ask',
        boolean: false,
        executed_query: new URLSearchParams(String(body)).get('query'),
        notices: [],
      });
      expectTextParity(result);
      expect(result.structuredContent).not.toHaveProperty('totalCount');
    }
    expect(fetchFixture).toHaveBeenCalledTimes(2);
  });

  it('distinguishes a successful empty Camera page from a portal 404', async () => {
    fetchFixture.mockResolvedValueOnce(
      json({ head: { vars: ['value'] }, results: { bindings: [] } }),
    );
    fetchFixture.mockResolvedValueOnce(
      new Response('<html>Pagina non trovata</html>', {
        status: 404,
        headers: { 'content-type': 'text/html' },
      }),
    );
    const input = { chamber: 'camera' as const, query: `${query} OFFSET 200` };
    const empty = await runToolContract(querySparqlTool, input);
    expect(empty.structuredContent).toMatchObject({
      variables: ['value'],
      rows: [],
      row_count: 0,
      possibly_truncated: false,
      executed_query: expect.stringMatching(/LIMIT 100\b[\s\S]*OFFSET 200\b/iu),
      sources: [
        {
          name: 'Camera dei deputati',
          chamber: 'camera',
          url: 'https://dati.camera.it/sparql',
          license: 'CC BY-SA 4.0',
        },
      ],
    });
    expect(empty.structuredContent).not.toHaveProperty('totalCount');
    expectTextParity(empty);
    const failed = await runToolContract(querySparqlTool, input);
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unavailable', status: 404 },
        },
      },
    });
    expect(textSurface(failed)).toContain('Retry the selected chamber');
    expect(textSurface(failed)).not.toContain('Pagina non trovata');
  });

  it('preserves an explicit limit and flags a 10,000-row response as possibly truncated', async () => {
    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      value: { type: 'literal', value: String(i) },
    }));
    fetchFixture.mockResolvedValueOnce(
      json({ head: { vars: ['value'] }, results: { bindings: rows } }),
    );
    const result = await runToolContract(querySparqlTool, {
      chamber: 'senato',
      query: `${query} LIMIT 10000`,
    });
    expect(result.structuredContent).toMatchObject({
      rows,
      row_count: 10_000,
      possibly_truncated: true,
      executed_query: expect.stringMatching(/LIMIT 10000\s*$/iu),
      notices: [],
    });
    expectTextParity(result);
    expect(result.structuredContent).not.toHaveProperty('totalCount');
  });

  it.each([
    { chamber: 'camera', query: `${query} LIMIT 5`, limit: 4, reason: 'unsupported_query' },
    { chamber: 'senato', query: 'ASK WHERE { ?s ?p ?o }', limit: 1, reason: 'unsupported_query' },
    {
      chamber: 'senato',
      query: `${query} ORDER BY ?value LIMIT 2 OFFSET 9999`,
      reason: 'query_sort_window',
    },
    { chamber: 'camera', query: `${query} trailing`, reason: 'query_syntax' },
    { chamber: 'camera', query: 'DESCRIBE <urn:example:record>', reason: 'unsupported_query' },
    {
      chamber: 'senato',
      query: 'SELECT ?value WHERE { BIND("label" AS ?value) }',
      reason: 'unsupported_query',
    },
  ] as const)('rejects $query locally as $reason', async ({ reason, ...input }) => {
    const failed = await runToolContract(querySparqlTool, input);
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: { error: { code: JsonRpcErrorCode.ValidationError, data: { reason } } },
    });
    expect(textSurface(failed)).toContain('query_constraints');
    expect(fetchFixture).not.toHaveBeenCalled();
  });

  it('rejects a zero limit at the input schema', async () => {
    const failed = await runToolContract(querySparqlTool, { chamber: 'camera', query, limit: 0 });
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: { error: { code: JsonRpcErrorCode.InvalidParams } },
    });
    expect(textSurface(failed)).toContain('limit');
    expect(fetchFixture).not.toHaveBeenCalled();
  });

  it.each([
    ['text/html', 'upstream_unavailable', 'Retry the selected chamber', '10'],
    ['application/xml', 'upstream_invalid_response', 'valid SPARQL JSON', '10'],
    [mime, 'upstream_response_too_large', 'smaller LIMIT', String(16 * 1024 * 1024 + 1)],
  ])(
    'classifies %s before reading the body when headers suffice',
    async (contentType, reason, hint, length) => {
      const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
        controller.enqueue(new TextEncoder().encode('private upstream body'));
        controller.close();
      });
      const cancel = vi.fn();
      const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
      fetchFixture.mockResolvedValueOnce(
        new Response(stream, {
          headers: { 'content-type': contentType, 'content-length': length },
        }),
      );
      const result = await runToolContract(querySparqlTool, { chamber: 'senato', query });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          error: { data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
        },
      });
      expect(textSurface(result)).toContain(hint);
      expect(textSurface(result)).not.toContain('private upstream body');
      expect(pull).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it('publishes an exact zero total on both surfaces for a complete empty result', async () => {
    fetchFixture.mockResolvedValueOnce(
      json({ head: { vars: ['value'] }, results: { bindings: [] } }),
    );
    const result = await runToolContract(querySparqlTool, { chamber: 'senato', query });
    expect(result.structuredContent).toMatchObject({ rows: [], row_count: 0, totalCount: 0 });
    expect(expectTextParity(result)).toContain('0 total');
  });

  it('does not announce a full caller-written LIMIT', async () => {
    const rows = [{ value: { type: 'literal', value: 'Seduta' } }];
    fetchFixture.mockResolvedValueOnce(
      json({ head: { vars: ['value'] }, results: { bindings: rows } }),
    );
    const result = await runToolContract(querySparqlTool, {
      chamber: 'camera',
      query: `${query} LIMIT 1`,
    });
    expectTextParity(result);
    expect(result.structuredContent).toMatchObject({
      row_count: 1,
      possibly_truncated: false,
      notices: [],
    });
    expect(result.structuredContent).not.toHaveProperty('totalCount');
  });

  it.each([
    [undefined, 100, ['server_limit_reached']],
    [2, 2, ['server_limit_reached']],
    [1500, 1000, ['limit_clamped', 'server_limit_reached']],
  ] as const)(
    'reports filling an inserted LIMIT with argument %s',
    async (limit, effective, codes) => {
      const rows = Array.from({ length: effective }, (_, index) => ({
        value: { type: 'literal', value: String(index) },
      }));
      fetchFixture.mockResolvedValueOnce(
        json({ head: { vars: ['value'] }, results: { bindings: rows } }),
      );
      const result = await runToolContract(querySparqlTool, {
        chamber: 'senato',
        query: `${query} ORDER BY ?value OFFSET 10`,
        limit,
      });
      const text = expectTextParity(result);
      expect(result.structuredContent).toMatchObject({
        row_count: effective,
        possibly_truncated: false,
        notices: codes.map((code) => expect.objectContaining({ code })),
      });
      expect(result.structuredContent).not.toHaveProperty('totalCount');
      expect(text).toContain(`LIMIT ${effective}`);
      expect(text).toContain('more rows may exist');
    },
  );

  it.each([
    [
      414,
      '',
      'text/plain',
      'upstream_rejected_query',
      JsonRpcErrorCode.ValidationError,
      'smaller batches',
    ],
    [
      429,
      '',
      'text/plain',
      'upstream_rate_limited',
      JsonRpcErrorCode.RateLimited,
      'retry interval',
    ],
    [504, '', 'text/plain', 'upstream_timeout', JsonRpcErrorCode.Timeout, 'Narrow the query'],
    [
      200,
      '{}',
      mime,
      'upstream_invalid_response',
      JsonRpcErrorCode.ServiceUnavailable,
      'valid SPARQL JSON',
    ],
    [
      400,
      'Virtuoso 37000 Error SP030 fixture source text',
      'text/plain',
      'query_syntax',
      JsonRpcErrorCode.ValidationError,
      'query_constraints',
    ],
    [
      500,
      'Virtuoso 22023 Error SR353 fixture source text',
      'text/plain',
      'query_sort_window',
      JsonRpcErrorCode.ValidationError,
      'continuation filter',
    ],
  ])(
    'classifies upstream HTTP %i without echoing source diagnostics',
    async (status, body, contentType, reason, code, hint) => {
      fetchFixture.mockResolvedValueOnce(
        new Response(body, {
          status,
          headers: { 'content-type': contentType },
        }),
      );
      const result = await runToolContract(querySparqlTool, { chamber: 'senato', query });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            code,
            data: { reason, chamber: 'senato', recovery: { hint: expect.stringContaining(hint) } },
          },
        },
      });
      expect(textSurface(result)).toContain(hint);
      expect(textSurface(result)).not.toContain('fixture source text');
      expect(fetchFixture).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [
      'a gateway block page',
      200,
      "<html><head><title>Request Rejected</title></head>\n<body>The requested URL was rejected. Please consult with your administrator.<br/><br/>\nYour support ID is fixture source text<br/><br/><a href='javascript:history.back();'>[Go Back]</a></body></html>",
      'The camera endpoint’s gateway refused the query with a Request Rejected page.',
    ],
    [
      'a Virtuoso SP031 error',
      400,
      'Virtuoso 37000 Error SP031: SPARQL compiler: fixture source text',
      'Virtuoso SP031 query compilation error.',
    ],
  ])(
    'reports %s from Camera as a refused query after one request',
    async (_label, status, body, cause) => {
      fetchFixture.mockResolvedValueOnce(
        new Response(body, { status, headers: { 'content-type': 'text/plain' } }),
      );
      const result = await runToolContract(querySparqlTool, { chamber: 'camera', query });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            code: JsonRpcErrorCode.ValidationError,
            message: `The camera SPARQL endpoint refused the query. ${cause}`,
            data: {
              reason: 'upstream_rejected_query',
              chamber: 'camera',
              recovery: { hint: expect.stringContaining('query_constraints') },
            },
          },
        },
      });
      expect(result.structuredContent).not.toHaveProperty('error.data.retryable');
      expect(textSurface(result)).toContain(cause);
      expect(textSurface(result)).not.toContain('fixture source text');
      expect(fetchFixture).toHaveBeenCalledTimes(1);
    },
  );
});
