/** @fileoverview Exercise parliamentary identifiers, keysets, and upstream source handling. */

import { Buffer } from 'node:buffer';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { readChambers } from '@/services/parliament/federation.js';
import {
  cameraBillUriVariants,
  compareBillPhaseKey,
  parseBillKey,
  parseMemberId,
  parseVoteKey,
} from '@/services/parliament/identifiers.js';
import { decodeCursor, encodeCursor, mergePages } from '@/services/parliament/pagination.js';
import {
  batchSenateQuery,
  select,
  senateGetUrlLength,
  senateGetUrlMaxBytes,
} from '@/services/parliament/sparql-client.js';

vi.mock('@/services/parliament/upstream-fetch.js', () => ({
  fetchUpstream: (url: URL, init: RequestInit) => fetch(url, init),
}));
const fetchFixture = vi.fn<typeof fetch>();
const signal = new AbortController().signal;
const query = 'SELECT ?id WHERE { ?id a <urn:example:Record> }';
const senateTerm = { type: 'uri', value: 'http://dati.senato.it/ddl/59945' };

function rows(...bindings: unknown[]) {
  return Response.json({ head: { vars: ['id'] }, results: { bindings } });
}

describe('federated SPARQL reads', () => {
  beforeEach(() => {
    fetchFixture.mockReset();
    fetchFixture.mockRejectedValue(new Error('Unexpected upstream call'));
    vi.stubGlobal('fetch', fetchFixture);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('counts decoded bytes across chunks, preserves exact-limit data, and cancels on overflow', async () => {
    const encoder = new TextEncoder();
    const payload = encoder.encode(
      JSON.stringify({
        head: { vars: ['id'] },
        results: { bindings: [{ id: { type: 'literal', value: 'Città' } }] },
      }),
    );
    const split = payload.indexOf(0xc3) + 1;
    const cancel = vi.fn();
    for (const close of [true, false]) {
      const chunks = [payload.subarray(0, split), payload.subarray(split)];
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = chunks.shift();
            if (!chunk) throw new Error('Read past the supplied chunks');
            controller.enqueue(chunk);
            if (close && chunks.length === 0) controller.close();
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      fetchFixture.mockResolvedValueOnce(
        new Response(body, {
          headers: {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'content-length': '10',
          },
        }),
      );
      const result = select('camera', query, signal, {
        ttlMs: 0,
        maxResponseBytes: payload.byteLength - Number(!close),
      });
      if (close) {
        await expect(result).resolves.toEqual({
          variables: ['id'],
          rows: [{ id: { type: 'literal', value: 'Città' } }],
        });
      } else {
        await expect(result).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_response_too_large', chamber: 'camera' },
        });
      }
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchFixture).toHaveBeenCalledTimes(2);
  });

  it.each([
    [404, 'upstream_unavailable'],
    [429, 'upstream_rate_limited'],
    [502, 'upstream_timeout'],
    [200, 'upstream_invalid_response'],
  ])('degrades on first-page Camera HTTP %i as %s', async (status, reason) => {
    fetchFixture.mockImplementation(async (url) =>
      String(url).startsWith('https://dati.camera.it/')
        ? new Response('{}', { status, headers: { 'content-type': 'application/json' } })
        : rows({ id: senateTerm }),
    );
    const result = await readChambers(['camera', 'senato'], true, signal, (chamber) =>
      select(chamber, query, signal, { ttlMs: 0 }),
    );
    expect(result.completed).toEqual([
      { chamber: 'senato', value: { variables: ['id'], rows: [{ id: senateTerm }] } },
    ]);
    expect(result.notices).toEqual([
      {
        code: 'partial_source_coverage',
        chamber: 'camera',
        reason,
        message: expect.stringContaining('restart without a cursor to retry both chambers'),
      },
    ]);
    expect(fetchFixture).toHaveBeenCalledTimes(2);
  });

  it('keeps the original source pinned across a keyset continuation and surfaces its failure', async () => {
    fetchFixture.mockImplementation(async (url) =>
      String(url).startsWith('https://dati.camera.it/')
        ? new Response(null, { status: 404 })
        : rows(),
    );
    const first = await readChambers(['camera', 'senato'], true, signal, (chamber) =>
      select(chamber, query, signal, { ttlMs: 0 }),
    );
    expect(first.completed).toEqual([
      { chamber: 'senato', value: { variables: ['id'], rows: [] } },
    ]);
    const pinned = first.completed.map(({ chamber }) => chamber);
    fetchFixture.mockResolvedValueOnce(new Response(null, { status: 504 }));
    await expect(
      readChambers(pinned, false, signal, (chamber) =>
        select(chamber, `${query} ORDER BY ?id LIMIT 2`, signal, { ttlMs: 0 }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { chamber: 'senato', reason: 'upstream_timeout' },
    });
    expect(fetchFixture).toHaveBeenCalledTimes(3);
    expect(String(fetchFixture.mock.calls[2]?.[0])).toMatch(/^https:\/\/dati\.senato\.it\//u);
  });

  it('surfaces a generated template failure even when the other chamber succeeded', async () => {
    fetchFixture.mockImplementation(async (url) =>
      String(url).startsWith('https://dati.camera.it/')
        ? new Response('Virtuoso 37000 Error SP030 confidential source text', {
            status: 400,
            headers: { 'content-type': 'text/plain' },
          })
        : rows({ id: senateTerm }),
    );
    await expect(
      readChambers(['camera', 'senato'], true, signal, (chamber) =>
        select(chamber, query, signal, { ttlMs: 0 }),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InternalError,
      message: 'The camera SPARQL endpoint refused the query. Virtuoso SP030 syntax error.',
      data: { chamber: 'camera', reason: 'template_error' },
    });
  });

  it('cancels an in-flight request and leaves that query uncached', async () => {
    const caller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    fetchFixture.mockImplementationOnce(async (_url, init) => {
      const requestSignal = init?.signal;
      if (!requestSignal) throw new Error('Fetch did not receive a cancellation signal');
      const pending = Promise.withResolvers<Response>();
      requestSignal.addEventListener('abort', () => pending.reject(requestSignal.reason), {
        once: true,
      });
      started.resolve(requestSignal);
      return pending.promise;
    });
    const cachedQuery = `${query} LIMIT 11`;
    const pending = select('camera', cachedQuery, caller.signal);
    const requestSignal = await started.promise;
    const outcome = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: 'The SPARQL request was cancelled.',
    });
    caller.abort();
    await outcome;
    expect(requestSignal.aborted).toBe(true);
    fetchFixture.mockResolvedValueOnce(rows({ id: senateTerm }));
    await expect(select('camera', cachedQuery, signal)).resolves.toEqual({
      variables: ['id'],
      rows: [{ id: senateTerm }],
    });
    await expect(select('camera', cachedQuery, signal)).resolves.toEqual({
      variables: ['id'],
      rows: [{ id: senateTerm }],
    });
    expect(fetchFixture).toHaveBeenCalledTimes(2);
  });

  const blockPage =
    "<html><head><title>Request Rejected</title></head>\n<body>The requested URL was rejected. Please consult with your administrator.<br/><br/>\nYour support ID is fixture-support-id<br/><br/><a href='javascript:history.back();'>[Go Back]</a></body></html>";
  const gatewayMessage =
    'The camera endpoint’s gateway refused the query with a Request Rejected page.';
  const rejectedReply = () =>
    new Response(blockPage, { status: 200, headers: { 'content-type': 'text/plain' } });

  it.each([
    [
      'a curated query',
      false,
      {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          chamber: 'camera',
          reason: 'upstream_unavailable',
          recovery: {
            hint: 'The gateway refuses this query each time. Select the other chamber where supported.',
          },
        },
      },
    ],
    [
      'a raw query',
      true,
      {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          chamber: 'camera',
          reason: 'upstream_rejected_query',
          recovery: {
            hint: 'See the query_constraints reference topic for accepted SPARQL syntax.',
          },
        },
      },
    ],
  ])(
    'reports a Camera gateway block page on %s as a refusal after one request',
    async (_label, raw, expected) => {
      fetchFixture.mockResolvedValueOnce(rejectedReply());
      const failure = await select('camera', query, signal, { ttlMs: 0, raw }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(McpError);
      const { code, message, data } = failure as McpError;
      expect({ code, data }).toEqual(expected);
      expect(message).toBe(
        raw ? `The camera SPARQL endpoint refused the query. ${gatewayMessage}` : gatewayMessage,
      );
      expect(fetchFixture).toHaveBeenCalledOnce();
    },
  );

  it('degrades a both-chamber first page to the Senate half on a Camera block page', async () => {
    fetchFixture.mockImplementation(async (url) =>
      String(url).startsWith('https://dati.camera.it/')
        ? rejectedReply()
        : rows({ id: senateTerm }),
    );
    const result = await readChambers(['camera', 'senato'], true, signal, (chamber) =>
      select(chamber, query, signal, { ttlMs: 0 }),
    );
    expect(result.completed).toEqual([
      { chamber: 'senato', value: { variables: ['id'], rows: [{ id: senateTerm }] } },
    ]);
    expect(result.notices).toEqual([
      {
        code: 'partial_source_coverage',
        chamber: 'camera',
        reason: 'upstream_unavailable',
        // A restart sends the same query, which the gateway refuses again.
        message: `${gatewayMessage} Continue with the available source; the gateway refuses this query each time, so a restart returns the same refusal.`,
      },
    ]);
    expect(fetchFixture).toHaveBeenCalledTimes(2);
  });

  it('keeps other plain-text 200 replies classified as invalid SPARQL JSON', async () => {
    fetchFixture.mockResolvedValueOnce(
      new Response('<html><head><title>Maintenance</title></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    );
    await expect(select('camera', query, signal, { ttlMs: 0 })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'The camera endpoint returned invalid SPARQL JSON.',
      data: { chamber: 'camera', reason: 'upstream_invalid_response' },
    });
  });

  it.each([
    [
      'a wait past the deadline',
      [new Response('maintenance', { status: 503, headers: { 'retry-after': '3600' } })],
      { retryAfter: 3600 },
    ],
    [
      'the retried reply',
      [
        new Response(null, { status: 503, headers: { 'retry-after': '0' } }),
        new Response(null, { status: 503, headers: { 'retry-after': '7' } }),
      ],
      { retryAfter: 7 },
    ],
    [
      'no header on the retried reply',
      [
        new Response(null, { status: 503, headers: { 'retry-after': '0' } }),
        new Response(null, { status: 503 }),
      ],
      {},
    ],
  ])('carries the published 503 Retry-After from %s', async (_label, replies, wait) => {
    for (const reply of replies) fetchFixture.mockResolvedValueOnce(reply);
    const failure = await select('camera', query, signal, { ttlMs: 0 }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(McpError);
    const { code, data } = failure as McpError;
    expect({ code, data }).toEqual({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        chamber: 'camera',
        reason: 'upstream_unavailable',
        retryable: true,
        recovery: {
          hint: 'Retry when the chamber endpoint is available or select the other chamber where supported.',
        },
        status: 503,
        ...wait,
      },
    });
    expect(fetchFixture).toHaveBeenCalledTimes(replies.length);
  });

  it.each([
    [false, JsonRpcErrorCode.InternalError, { chamber: 'camera', reason: 'template_error' }],
    [
      true,
      JsonRpcErrorCode.ValidationError,
      {
        chamber: 'camera',
        reason: 'upstream_rejected_query',
        recovery: { hint: 'See the query_constraints reference topic for accepted SPARQL syntax.' },
      },
    ],
  ])(
    'classifies Virtuoso SP031 with raw %s as a deterministic refusal',
    async (raw, code, data) => {
      fetchFixture.mockResolvedValueOnce(
        new Response('Virtuoso 37000 Error SP031: SPARQL compiler: confidential source text', {
          status: 400,
          headers: { 'content-type': 'text/plain' },
        }),
      );
      const failure = await select('camera', query, signal, { ttlMs: 0, raw }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(McpError);
      const error = failure as McpError;
      expect({ code: error.code, data: error.data }).toEqual({ code, data });
      expect(error.message).toBe(
        'The camera SPARQL endpoint refused the query. Virtuoso SP031 query compilation error.',
      );
      expect(fetchFixture).toHaveBeenCalledOnce();
    },
  );

  it('honors a zero-second Retry-After on 503 without retrying a 429', async () => {
    fetchFixture.mockResolvedValueOnce(
      new Response(null, { status: 503, headers: { 'retry-after': '0' } }),
    );
    fetchFixture.mockResolvedValueOnce(rows());
    fetchFixture.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { 'retry-after': '15' } }),
    );
    await expect(select('senato', query, signal, { ttlMs: 0 })).resolves.toEqual({
      variables: ['id'],
      rows: [],
    });
    await expect(select('senato', query, signal, { ttlMs: 0 })).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { chamber: 'senato', reason: 'upstream_rate_limited', retryAfter: 15 },
    });
    expect(fetchFixture).toHaveBeenCalledTimes(3);
  });
});

describe('shared keysets and identifiers', () => {
  it('matches legacy filter key order and omissions without sorting decoded cursor values', () => {
    const filters = { chamber: 'both', selector: { terms: [19, 18], omitted: undefined } };
    const makeCursor = (submitted: unknown) =>
      Buffer.from(
        JSON.stringify({ version: 1, tool: 'example', filters: submitted, after: 'next' }),
      ).toString('base64url');
    const legacy = makeCursor({ selector: { terms: [19, 18] }, chamber: 'both' });
    const changed = makeCursor({ chamber: 'both', selector: { terms: [18, 19] } });
    const extra = makeCursor({
      chamber: 'both',
      selector: { terms: [19, 18], extra: { label: 'x' } },
    });
    const sort = vi.spyOn(Array.prototype, 'sort');
    let calls: number;
    try {
      expect(decodeCursor(legacy, 'example', filters, z.string())).toBe('next');
      expect(() => decodeCursor(changed, 'example', filters, z.string())).toThrow('Invalid cursor');
      expect(() => decodeCursor(extra, 'example', filters, z.string())).toThrow('Invalid cursor');
      calls = sort.mock.calls.length;
    } finally {
      sort.mockRestore();
    }
    expect(calls).toBe(0);
  });

  it('merges across sources and continues after the last emitted ordering tuple', () => {
    const camera = [
      ['2026-11-30', 'camera:4'],
      ['2026-11-28', 'camera:2'],
      ['2026-11-27', 'camera:1'],
    ];
    const senato = [
      ['2026-11-30', 'senato:5'],
      ['2026-11-29', 'senato:3'],
    ];
    const compare = (left: string[], right: string[]) =>
      right.join('/').localeCompare(left.join('/'));
    const filters = { chamber: 'both', range: { from: '2026-11-01', to: '2026-11-30' } };
    const first = mergePages([camera, senato], compare, 2);
    expect(first).toEqual({
      items: [
        ['2026-11-30', 'senato:5'],
        ['2026-11-30', 'camera:4'],
      ],
      hasMore: true,
    });
    const cursor = encodeCursor('itparl_search_bills', filters, first.items.at(-1));
    const afterSchema = z.tuple([z.iso.date(), z.string().min(1)]);
    const after = decodeCursor(
      cursor,
      'itparl_search_bills',
      {
        range: { to: '2026-11-30', from: '2026-11-01' },
        chamber: 'both',
      },
      afterSchema,
    );
    expect(after).toEqual(['2026-11-30', 'camera:4']);
    const next = mergePages(
      [camera, senato].map((page) => page.filter((item) => compare(item, after) > 0)),
      compare,
      3,
    );
    expect(next).toEqual({
      items: [
        ['2026-11-29', 'senato:3'],
        ['2026-11-28', 'camera:2'],
        ['2026-11-27', 'camera:1'],
      ],
      hasMore: false,
    });
    expect(() =>
      decodeCursor(cursor, 'itparl_search_bills', { chamber: 'senato' }, afterSchema),
    ).toThrow(
      expect.objectContaining({
        data: expect.objectContaining({ reason: 'invalid_cursor', field: 'cursor' }),
      }),
    );
    expect(() => decodeCursor(cursor, 'itparl_search_votes', filters, afterSchema)).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
    );
    expect(() =>
      decodeCursor(
        encodeCursor('itparl_search_bills', filters, [1]),
        'itparl_search_bills',
        filters,
        afterSchema,
      ),
    ).toThrow(
      expect.objectContaining({ data: expect.objectContaining({ reason: 'invalid_cursor' }) }),
    );
  });

  it('keeps the textual width and namespace of existing member and vote identifiers', () => {
    expect(parseMemberId('camera:0004').uri).toBe('http://dati.camera.it/ocd/persona.rdf/p0004');
    expect(parseMemberId('http://dati.camera.it/ocd/deputato.rdf/d0004_k30').key).toBe(
      'camera:0004',
    );
    expect(parseVoteKey('camera:vs19_007_001').id).toBe('vs19_007_001');
    expect(parseBillKey('19:DDL S. 2053')).toMatchObject({ key: '19:S.2053' });
    expect(() => parseMemberId('0004')).toThrow(/Invalid parliamentary identifier/u);
    expect(() => parseVoteKey('senato:vs19_007_001')).toThrow(/Invalid parliamentary identifier/u);
    expect(() => parseVoteKey('https://dati.camera.it/ocd/votazione.rdf/VS19_007_001')).toThrow();
    expect(() => parseVoteKey('SENATO:19-469-6.html')).toThrow();
  });

  it('round-trips historical Camera identities without treating pr and p as aliases', () => {
    for (const selector of [
      'camera:pr4189',
      'https://dati.camera.it/ocd/persona.rdf/pr4189',
      'http://dati.camera.it/ocd/deputato.rdf/dr4189_13',
    ]) {
      expect(parseMemberId(selector)).toEqual({
        chamber: 'camera',
        id: 'pr4189',
        key: 'camera:pr4189',
        uri: 'http://dati.camera.it/ocd/persona.rdf/pr4189',
      });
    }
    expect(parseMemberId('camera:4189').uri).toBe('http://dati.camera.it/ocd/persona.rdf/p4189');
    expect(parseMemberId('http://dati.camera.it/ocd/deputato.rdf/dr1000168_08').key).toBe(
      'camera:pr1000168',
    );
    expect(() => parseMemberId('http://dati.camera.it/ocd/deputato.rdf/d4189_08')).toThrow();
    expect(() => parseMemberId('senato:pr4189')).toThrow();
    expect(() => parseMemberId('http://dati.camera.it/ocd/persona.rdf/PR4189')).toThrow();
  });

  it('accepts printed bill aliases and case-insensitive textual vote and member keys', () => {
    for (const alias of ['A.C. 3189', 'A.C.3189', 'AC3189', 'C 3189']) {
      expect(parseBillKey(alias)).toEqual({ chamber: 'camera', number: '3189' });
    }
    expect(parseBillKey('19:A.C. 3189')).toMatchObject({ key: '19:C.3189' });
    for (const alias of ['A.S. 2053', 'AS 2053']) {
      expect(parseBillKey(alias)).toEqual({ chamber: 'senato', number: '2053' });
    }
    for (const alias of ['vs19_753_001', 'camera:VS19_753_001', 'Camera:vs19_753_001']) {
      expect(parseVoteKey(alias).key).toBe('camera:vs19_753_001');
    }
    expect(parseMemberId('CAMERA:308932').key).toBe('camera:308932');
  });

  it('normalizes published identifiers without inventing a Senate phase URI', () => {
    expect(parseMemberId('https://dati.senato.it/senatore/32600.html')).toEqual({
      chamber: 'senato',
      id: '32600',
      key: 'senato:32600',
      uri: 'http://dati.senato.it/senatore/32600',
    });
    expect(parseVoteKey('https://dati.camera.it/ocd/votazione.rdf/vs19_753_001')).toEqual({
      chamber: 'camera',
      legislature: 19,
      id: 'vs19_753_001',
      key: 'camera:vs19_753_001',
      uri: 'http://dati.camera.it/ocd/votazione.rdf/vs19_753_001',
    });
    expect(parseBillKey('19:S.1822')).toEqual({
      chamber: 'senato',
      legislature: 19,
      number: '1822',
      key: '19:S.1822',
    });
    expect(parseBillKey('http://dati.camera.it/ocd/attocamera.rdf/ac19_1917-B')).toEqual({
      chamber: 'camera',
      legislature: 19,
      number: '1917-b',
      key: '19:C.1917-b',
      uri: 'http://dati.camera.it/ocd/attocamera.rdf/ac19_1917-b',
    });
    expect(parseBillKey('https://dati.senato.it/ddl/59945.html')).toEqual({
      chamber: 'senato',
      uri: 'http://dati.senato.it/ddl/59945',
    });
    expect(() => parseBillKey('unknown:S.1822')).toThrow(
      expect.objectContaining({
        data: expect.objectContaining({ field: 'key', reason: 'invalid_selector' }),
      }),
    );
  });

  it('expands per-segment Camera act URI suffix variants and orders bill phase keys', () => {
    expect(cameraBillUriVariants('http://dati.camera.it/ocd/attocamera.rdf/ac19_3189')).toEqual([
      'http://dati.camera.it/ocd/attocamera.rdf/ac19_3189',
    ]);
    expect(cameraBillUriVariants('https://dati.camera.it/ocd/attocamera.rdf/ac19_1917-b')).toEqual([
      'http://dati.camera.it/ocd/attocamera.rdf/ac19_1917-b',
      'http://dati.camera.it/ocd/attocamera.rdf/ac19_1917-B',
    ]);
    expect(
      cameraBillUriVariants('http://dati.camera.it/ocd/attocamera.rdf/ac17_2679-bis-b'),
    ).toEqual([
      'http://dati.camera.it/ocd/attocamera.rdf/ac17_2679-bis-b',
      'http://dati.camera.it/ocd/attocamera.rdf/ac17_2679-bis-B',
      'http://dati.camera.it/ocd/attocamera.rdf/ac17_2679-BIS-b',
      'http://dati.camera.it/ocd/attocamera.rdf/ac17_2679-BIS-B',
    ]);
    expect(cameraBillUriVariants('http://dati.camera.it/ocd/attocamera.rdf/ac12_21bis')).toEqual([
      'http://dati.camera.it/ocd/attocamera.rdf/ac12_21bis',
      'http://dati.camera.it/ocd/attocamera.rdf/ac12_21BIS',
    ]);
    expect(
      ['19:S.615', '19:C.62', '19:S.62', '19:S.62-B', '19:S.273'].toSorted(compareBillPhaseKey),
    ).toEqual(['19:C.62', '19:S.62', '19:S.62-B', '19:S.273', '19:S.615']);
  });

  it('batches Senate GET queries at the exact serialized URL ceiling', () => {
    expect(batchSenateQuery([], (batch) => `SELECT * WHERE { ${batch.join(',')} }`)).toEqual([]);
    const build = (batch: readonly string[]) =>
      `SELECT ?x WHERE { FILTER(?x IN (${batch.map((id) => `"${id}"`).join(',')})) }`;
    const exactTwo = senateGetUrlLength(build(['a', 'b']));
    expect(batchSenateQuery(['a', 'b'], build, exactTwo)).toHaveLength(1);
    const split = batchSenateQuery(['a', 'b', 'c'], build, exactTwo);
    expect(split.map((entry) => entry.items)).toEqual([['a', 'b'], ['c']]);
    for (const entry of split)
      expect(senateGetUrlLength(entry.query)).toBeLessThanOrEqual(exactTwo);
    expect(senateGetUrlMaxBytes).toBe(1_900);
    // Single item over budget still emits one batch instead of dropping or looping.
    const singleOver = batchSenateQuery(['oversized'], build, 50);
    expect(singleOver).toEqual([{ items: ['oversized'], query: build(['oversized']) }]);
  });
});
