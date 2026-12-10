/**
 * @fileoverview The contract fixture's Camera gateway guard: the forms it flags, its block-page
 * reply in both fetch stubs, and its linear scan time.
 * @module tests/integration/camera-gateway-guard.int.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { select } from '@/services/parliament/sparql-client.js';
import { cameraGatewayRefusals } from './camera-gateway-guard.js';
import probes from './camera-gateway-probes.json' with { type: 'json' };
import {
  installSparqlFixture,
  takeGatewayRefusals,
  withStalledSparql,
} from './parliament-contract-fixture.js';

afterEach(() => vi.unstubAllGlobals());

const chain = '&&/|| chain over a STR, REGEX, or cast result';

describe('cameraGatewayRefusals', () => {
  /*
   * Each probe was sent verbatim to https://dati.camera.it/sparql: `refused` drew the Request
   * Rejected page, `passed` reached the backend. The gateway scores the whole request, so a form
   * can pass in a query without PREFIX declarations; the guard flags it wherever it appears.
   */
  it.each(
    probes.map(({ verdict, label, forms, query }) => [verdict, label, forms, query] as const),
  )('%s: %s', (_verdict, _label, forms, query) => {
    expect(cameraGatewayRefusals(query)).toEqual(forms);
  });

  it.each([
    [
      'operators inside literals and IRIs',
      'FILTER(?t = "a && STR(b)" || ?u = <http://e.org/STR(a)>)',
      [],
    ],
    ['a comparison < that opens no IRI', 'FILTER(?n<20 && STR(?x) = "a")', [chain]],
    ['a prefixed cast', 'FILTER(?a = 1 || xsd:integer(?d) > 2)', [chain]],
    [
      'a STR result in another IF argument',
      'BIND(IF(!BOUND(?p) && isIRI(?s), STR(?s), "") AS ?m)',
      [],
    ],
    [
      'a STR result nested in a parenthesized operand',
      'FILTER(?k = "a" && (LCASE(STR(?x)) = "b"))',
      [chain],
    ],
    [
      'a STR result inside an EXISTS brace',
      'FILTER(?a || EXISTS { ?s ?p ?o FILTER(STR(?o) = "x") })',
      [],
    ],
    ['an unclosed parenthesis', 'FILTER((?a && STR(?b)', [chain]],
  ])('scans %s', (_label, query, forms) => {
    expect(cameraGatewayRefusals(query)).toEqual(forms);
  });
});

describe('the fixture gateway guard', () => {
  const refusedQuery =
    'SELECT ?person (COUNT(?m) AS ?n) WHERE { GRAPH <http://dati.camera.it/ocd/> { ?person ?role ?m . } } GROUP BY ?person';
  const post = (query: string) =>
    fetch(new URL('https://dati.camera.it/sparql'), {
      method: 'POST',
      body: new URLSearchParams({ query }),
    });

  it('answers a refused Camera query with the block page, records it, and leaves Senate alone', async () => {
    const fixture = vi.fn(() => []);
    const requests = installSparqlFixture(fixture);
    const reply = await post(refusedQuery);
    expect(reply.status).toBe(200);
    expect(reply.headers.get('content-type')).toBe('text/plain');
    expect(await reply.text()).toContain('<title>Request Rejected</title>');
    expect(fixture).not.toHaveBeenCalled();
    expect(requests).toEqual([{ query: refusedQuery, chamber: 'camera' }]);
    expect(takeGatewayRefusals()).toEqual([{ forms: ['COUNT'], query: refusedQuery }]);
    const senate = await fetch(
      new URL(`https://dati.senato.it/sparql?${new URLSearchParams({ query: refusedQuery })}`),
      {},
    );
    expect(await senate.json()).toEqual({ head: { vars: [] }, results: { bindings: [] } });
    expect(fixture).toHaveBeenCalledOnce();
    expect(takeGatewayRefusals()).toEqual([]);
  });

  it('serves a block page the transport classifies as a gateway refusal', async () => {
    installSparqlFixture(() => []);
    await expect(
      select('camera', refusedQuery, new AbortController().signal, { ttlMs: 0 }),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'The camera endpoint’s gateway refused the query with a Request Rejected page.',
      data: { chamber: 'camera', reason: 'upstream_unavailable' },
    });
    expect(takeGatewayRefusals()).toHaveLength(1);
  });

  it('answers a refused Camera query in the stalled fixture without stalling it', async () => {
    await withStalledSparql(
      () => true,
      1,
      async (_started, expire) => {
        const reply = await post(refusedQuery);
        expect(await reply.text()).toContain('Request Rejected');
        expect(takeGatewayRefusals()).toEqual([{ forms: ['COUNT'], query: refusedQuery }]);
        expire();
      },
    );
  });
});

describe('cameraGatewayRefusals scan time', () => {
  const baseSize = 5_000;
  const rounds = 5;
  /** Least CPU time per call over several batches, from the thread's own CPU clock. */
  const cpuMicros = (input: string, calls: number) => {
    let least = Number.POSITIVE_INFINITY;
    for (let round = 0; round < rounds; round += 1) {
      const start = process.threadCpuUsage();
      for (let call = 0; call < calls; call += 1) cameraGatewayRefusals(input);
      const { user, system } = process.threadCpuUsage(start);
      least = Math.min(least, (user + system) / calls);
    }
    return least;
  };
  const fill = (unit: string, size: number) =>
    unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  // Shapes stay below the size where Bun's regex engine changes mode; the digit run spans 64×.
  const shapes: readonly (readonly [
    name: string,
    build: (size: number) => string,
    maxSize: number,
  ])[] = [
    ['unclosed parentheses', (size) => fill('(', size), 80_000],
    ['unclosed braces', (size) => fill('{', size), 80_000],
    ['nested STR calls', (size) => fill('STR(', size), 80_000],
    ['a chain of STR operands', (size) => fill('?a && STR(?b) ', size), 80_000],
    ['an unclosed literal', (size) => `"${fill('a', size - 1)}`, 80_000],
    ['an unclosed IRI', (size) => `<${fill('a', size - 1)}`, 80_000],
    ['IRI openers', (size) => fill('<a', size), 80_000],
    ['an unclosed IF name', (size) => `IF(${fill('a', size - 3)}`, 80_000],
    ['an unclosed prefixed IF name', (size) => `IF(a:${fill('a', size - 5)}`, 80_000],
    ['repeated IF openers', (size) => fill('IF( ', size), 80_000],
    ['FROM before spaces', (size) => `FROM${fill(' ', size - 4)}`, 80_000],
    ['repeated FROM', (size) => fill('FROM ', size), 80_000],
    ['repeated COALESCE', (size) => fill('COALESCE ', size), 80_000],
    ['a section line ending in a break', (size) => `${fill('§1 x', size - 2)}\ny`, 80_000],
    ['breaks throughout', (size) => fill('  \r\n', size), 80_000],
    ['a digit run', (size) => fill('9', size), 320_000],
  ];

  it.each(shapes)(
    'grows linearly on %s',
    (name, build, maxSize) => {
      const base = build(baseSize);
      const baseCalls = 40;
      cpuMicros(base, baseCalls);
      for (let size = baseSize * 2; size <= maxSize; size *= 2) {
        const input = build(size);
        const calls = Math.max(1, Math.round((baseCalls * baseSize) / size));
        let growth = Number.POSITIVE_INFINITY;
        let largeUs = Number.POSITIVE_INFINITY;
        for (let pair = 0; pair < 3; pair += 1) {
          const baseUs = Math.max(cpuMicros(base, baseCalls), 1);
          const pairUs = cpuMicros(input, calls);
          largeUs = Math.min(largeUs, pairUs);
          growth = Math.min(growth, pairUs / baseUs);
        }
        const multiple = size / baseSize;
        expect(growth, `${name}: ${baseSize} → ${size} characters`).toBeLessThan(4 * multiple);
        expect(largeUs, `${name}: µs per call at ${size} characters`).toBeLessThan(size / 2);
      }
    },
    0,
  );
});
