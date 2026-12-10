/** @fileoverview Bill search and phase hydration contracts with publisher response fixtures. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBillTool } from '@/mcp-server/tools/definitions/get-bill.tool.js';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { searchBillsTool } from '@/mcp-server/tools/definitions/search-bills.tool.js';
import { searchDebatesTool } from '@/mcp-server/tools/definitions/search-debates.tool.js';
import { countSignedBills } from '@/services/parliament/bill-index.js';
import { parseMemberId } from '@/services/parliament/identifiers.js';
import { senateGetUrlLength, senateGetUrlMaxBytes } from '@/services/parliament/sparql-client.js';
import {
  camera,
  continuation,
  dc,
  expectParity,
  installSparqlFixture,
  literal,
  resultText,
  senate,
  uri,
  withStalledSparql,
} from './parliament-contract-fixture.js';

const iter = `${senate}iterDdl/60612`;
const house = `${camera}attocamera.rdf/ac19_3189`;
const senatePhase = `${senate}ddl/60612`;
const indexedHouse = `${senate}ddl/60613`;
const annex = 'https://documenti.camera.it/3189.pdf#page=2';
const phaseBindings = [
  {
    root: uri(iter),
    phase: uri(senatePhase),
    key: literal('S.2053'),
    orderRead: literal('1'),
    title: literal('Città **e** scuola\nDisposizioni'),
    stage: literal('presentato'),
    nature: literal('ordinaria'),
    presented: literal('2026-10-01'),
    status: literal('Presentato'),
    lawNumber: literal('219'),
    lawDate: literal('2026-11-27'),
  },
  {
    root: uri(iter),
    phase: uri(indexedHouse),
    key: literal('C.3189'),
    orderRead: literal('2'),
    title: literal('Titolo indicizzato'),
    stage: literal('trasmesso'),
    status: literal('Approvato'),
    statusDate: literal('2026-11-02'),
  },
];

afterEach(() => vi.unstubAllGlobals());

describe('itparl_search_bills', () => {
  it('returns generic status recovery at the optional vocabulary deadline', async () => {
    await withStalledSparql(
      (query) => query.includes('AS ?status'),
      1,
      async (started, expire) => {
        const pending = runToolContract(searchBillsTool, {
          legislature: 14,
          status: 'Stalled vocabulary',
        });
        const deadlines = await started;
        expire();
        expect(expectParity(await pending)).toMatchObject({
          items: [],
          next_cursor: null,
          notices: [{ code: 'no_matches', reference_topic: 'search_syntax' }],
        });
        expect(deadlines).toEqual([2000]);
      },
    );
  });

  it('preserves a generated status vocabulary template failure', async () => {
    installSparqlFixture((query) =>
      query.includes('AS ?status') ? new Response(null, { status: 414 }) : [],
    );
    const failed = await runToolContract(searchBillsTool, {
      legislature: 15,
      status: 'Invalid template fixture',
    });
    expect(failed.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'template_error',
          recovery: { hint: expect.stringContaining('smaller batches') },
        },
      },
    });
    expect(resultText(failed)).toContain('smaller batches');
  });

  it.each([200, 504])(
    'keeps an empty status search when its vocabulary returns HTTP %s',
    async (status) => {
      installSparqlFixture((query) => {
        if (query.includes('AS ?date')) return [];
        if (status !== 200) return new Response(null, { status });
        expect(query).toContain('osr:statoDdl');
        return ['Approvato', 'appr. definit. Legge'].map((value) => ({ status: literal(value) }));
      });
      const result = expectParity(
        await runToolContract(searchBillsTool, {
          legislature: status === 200 ? 16 : 17,
          status: 'Approvato definitivamente. Legge',
        }),
      );
      expect(result).toMatchObject({ items: [], next_cursor: null });
      if (status === 200) {
        expect(result.notices).toEqual([
          expect.objectContaining({
            code: 'status_not_published',
            reference_topic: 'bill_statuses',
            message: expect.stringContaining('Approvato, appr. definit. Legge'),
          }),
        ]);
      } else {
        expect(result.notices).toEqual([expect.objectContaining({ code: 'no_matches' })]);
      }
    },
  );

  it.each([
    [18, false],
    [16, true],
  ] as const)('reconciles law pairs for term %s', async (term, conflicting) => {
    const root = `${senate}iterDdl/609${term}`;
    installSparqlFixture((query) => {
      if (query.includes('AS ?date')) return [{ root: uri(root), date: literal('2026-10-01') }];
      if (query.includes('?orderRead ?key ?title')) {
        const phases = phaseBindings.map(({ lawNumber, lawDate, ...phase }) => ({
          ...phase,
          root: uri(root),
          ...(lawNumber &&
          lawDate &&
          query.includes('osr:numeroLegge') &&
          query.includes('osr:dataLegge')
            ? { lawNumber, lawDate }
            : {}),
        }));
        const first = phases[0]!;
        return [...phases, { ...first, lawNumber: literal(conflicting ? '220' : '219') }];
      }
      throw Error(`Unexpected query ${query}`);
    });
    const result = expectParity(await runToolContract(searchBillsTool, { legislature: term }));
    expect(result).toMatchObject({
      items: [{ phase_keys: [`${term}:S.2053`, `${term}:C.3189`] }],
    });
    if (conflicting) expect(result).not.toHaveProperty('items.0.law');
    else expect(result).toHaveProperty('items.0.law', { number: '219', date: '2026-11-27' });
  });

  it('reports an oversized curated response with recovery on both response surfaces', async () => {
    const requests = installSparqlFixture(() =>
      Response.json({}, { headers: { 'content-length': '16777217' } }),
    );
    const result = await runToolContract(searchBillsTool, { origin: 'senato', legislature: 19 });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          data: {
            reason: 'upstream_response_too_large',
            chamber: 'senato',
            recovery: { hint: expect.stringContaining('smaller limit') },
          },
        },
      },
    });
    expect(resultText(result)).toContain('smaller limit');
    expect(requests).toHaveLength(1);
  });

  it('matches both words on a published phase title without the full-text extension', async () => {
    const other = `${senate}iterDdl/70002`;
    const candidates = Array.from({ length: 500 }, (_, i) => ({
      root: uri(`${senate}iterDdl/${80000 - i}`),
      date: literal('2022-04-02'),
    }));
    const requests = installSparqlFixture((query) => {
      if (query.includes('bif:contains')) return new Response(null, { status: 403 });
      if (query.includes('?root ?title')) {
        if (!query.includes('STR(?root) >='))
          return Array.from({ length: 1000 }, (_, i) => ({
            root: uri(`${senate}iterDdl/${68001 + i}`),
            title: literal(`Disegno di legge ${i}`),
          }));
        return [
          { root: uri(other), title: literal('Intelligenza naturale') },
          { root: uri(other), title: literal('Illuminazione artificiale') },
          { root: uri(iter), title: literal("Disposizioni sull'intelligenza artificiale") },
        ];
      }
      if (query.includes('AS ?date')) {
        if (!query.includes('79501')) return candidates;
        return [
          { root: uri(other), date: literal('2022-04-01') },
          { root: uri(iter), date: literal('2022-03-31') },
        ];
      }
      if (query.includes('?orderRead ?key ?title')) return phaseBindings;
      throw Error(`Unexpected query ${query}`);
    });
    expect(
      expectParity(
        await runToolContract(searchBillsTool, {
          legislature: 18,
          query: 'intelligenza artificiale',
          limit: 1,
        }),
      ),
    ).toMatchObject({ items: [{ iter_id: iter }], next_cursor: null });
    expect(requests.some(({ query }) => query.includes('OFFSET'))).toBe(false);
    expect(
      requests.some(({ query }) => query.includes(`STR(?root) >= "${senate}iterDdl/69000"`)),
    ).toBe(true);
    expect(requests.some(({ query }) => query.includes('79501'))).toBe(true);
  });

  it('rejects punctuation-only searches before requesting phase titles', async () => {
    const requests = installSparqlFixture(() => {
      throw Error('Invalid search should not query the publisher');
    });
    const result = await runToolContract(searchBillsTool, { legislature: 19, query: '?!' });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_selector', field: 'query' } } },
    });
    expect(resultText(result)).toContain('The search text needs a word or number.');
    expect(requests).toHaveLength(0);
  });

  it('returns 100 hydrated iters and resumes at the next distinct iter', async () => {
    const records = Array.from({ length: 101 }, (_, i) => {
      const id = 80000 - i;
      return {
        root: uri(`${senate}iterDdl/${id}`),
        phase: uri(`${senate}ddl/${id}`),
        key: literal(`S.${id}`),
        orderRead: literal('1'),
        title: literal(`Disegno di legge ${id}`),
        presented: literal('2026-09-10'),
      };
    });
    installSparqlFixture((query) => {
      if (query.includes('AS ?date')) {
        return (query.includes('79901') ? records.slice(-1) : records).map(
          ({ root, presented }) => ({
            root,
            date: presented,
          }),
        );
      }
      if (query.includes('?orderRead ?key ?title')) {
        if (query.includes('FILTER(STR(?root) IN') && query.includes('80000'))
          return new Response(null, { status: 403 });
        return records.filter(({ root }) => query.includes(`iter:${root.value.split('/').at(-1)}`));
      }
      throw Error(`Unexpected query ${query}`);
    });
    const input = { origin: 'senato', legislature: 19, limit: 100 } as const;
    const data = expectParity(await runToolContract(searchBillsTool, input));
    expect(data.items).toHaveLength(100);
    expect(data.items).toEqual(
      records.slice(0, 100).map(({ root }) =>
        expect.objectContaining({
          iter_id: root.value,
        }),
      ),
    );
    expect(
      expectParity(
        await runToolContract(searchBillsTool, {
          ...input,
          cursor: continuation(data),
        }),
      ),
    ).toMatchObject({
      items: [{ iter_id: `${senate}iterDdl/79900` }],
      next_cursor: null,
    });
  });

  it('applies first-phase and latest-phase filters and hydrates only the emitted iter', async () => {
    const second = `${senate}iterDdl/60611`;
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('senato');
      if (query.includes('SELECT DISTINCT ?root ?title')) {
        return [
          { root: uri(iter), title: literal('Città e scuola') },
          { root: uri(second), title: literal('Città e scuola') },
        ];
      }
      if (query.includes('AS ?date')) {
        if (query.includes(`STR(?root)<"${iter}"`)) return [];
        return [
          { root: uri(iter), date: literal('2026-10-01') },
          { root: uri(second), date: literal('2026-10-01') },
        ];
      }
      if (query.includes('?orderRead ?key ?title')) return phaseBindings;
      throw Error(`Unexpected query ${query}`);
    });
    const input = {
      legislature: 19,
      limit: 1,
      query: ' Città   scuola ',
      origin: 'senato',
      nature: 'ordinaria',
      initiative: 'government',
      status: 'Approvato',
      date_from: '2026-09-01',
      date_to: '2026-11-01',
    } as const;
    const page = await runToolContract(searchBillsTool, input);
    const data = expectParity(page);
    expect(data).toMatchObject({
      legislature_applied: 19,
      limit_applied: 1,
      next_cursor: expect.any(String),
      items: [
        {
          iter_id: iter,
          title: 'Città **e** scuola\nDisposizioni',
          presented_on: '2026-10-01',
          status: 'Approvato',
          status_on: '2026-11-02',
          phase_keys: ['19:S.2053', '19:C.3189'],
          records: [
            { key: '19:S.2053', uri: senatePhase },
            { key: '19:C.3189', uri: indexedHouse },
            { key: '19:C.3189', uri: house },
          ],
        },
      ],
    });
    const selection = requests.find(({ query }) => query.includes('AS ?date'))?.query;
    expect(selection).toContain('?o1=1');
    expect(selection).toContain('?o3>?o2');
    expect(selection).toContain('osr:tipoIniziativa');
    expect(selection).toContain('"2026-11-01"');
    expect(requests.at(-1)?.query).not.toContain('iter:60611');
    const next = await runToolContract(searchBillsTool, {
      ...input,
      cursor: continuation(data),
    });
    expect(expectParity(next)).toMatchObject({
      items: [],
      next_cursor: null,
      notices: [expect.objectContaining({ reference_topic: 'search_syntax' })],
    });
  });

  it('returns Camera-only historical bills with a clamped limit and historical coverage', async () => {
    const root = uri(`${camera}attocamera.rdf/ac12_123`);
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('camera');
      if (query.includes('SELECT DISTINCT ?root ?date'))
        return [{ root, date: literal('1995-12-30') }];
      if (query.includes('SELECT DISTINCT ?root ?title')) {
        if (query.includes('FILTER NOT EXISTS')) return new Response(null, { status: 400 });
        return [
          {
            root,
            title: literal('Norme scolastiche (S. 77)'),
            published: literal('19951230'),
            event: uri(`${camera}statoIter.rdf/2`),
            status: literal('Approvato'),
            statusDate: literal('19951231'),
          },
          {
            root,
            title: literal('Norme scolastiche (S. 77)'),
            published: literal('19951230'),
            event: uri(`${camera}statoIter.rdf/1`),
            status: literal('Presentato'),
            statusDate: literal('19951230'),
          },
        ];
      }
      throw Error(`Unexpected query ${query}`);
    });
    expect(
      expectParity(
        await runToolContract(searchBillsTool, {
          legislature: 12,
          query: 'scolastiche',
          limit: 900,
        }),
      ),
    ).toMatchObject({
      limit_applied: 100,
      next_cursor: null,
      sources: [expect.objectContaining({ chamber: 'camera' })],
      items: [
        {
          title: 'Norme scolastiche (S. 77)',
          phase_keys: ['12:C.123'],
          presented_on: '1995-12-30',
          status: 'Approvato',
          status_on: '1995-12-31',
        },
      ],
      notices: expect.arrayContaining([expect.objectContaining({ code: 'legislature_coverage' })]),
    });
    expect(requests[0]?.query).toContain('LIMIT 101');
  });

  it.each([
    [
      'camera:301558',
      'FILTER(?signerKey IN ("http://dati.camera.it/ocd/persona.rdf/p301558", "http://dati.camera.it/ocd/deputato.rdf/d301558_12") || ?personKey = "http://dati.camera.it/ocd/persona.rdf/p301558")',
    ],
    [
      'camera:pr4189',
      'BIND(STRSTARTS(?signerKey, "http://dati.camera.it/ocd/deputato.rdf/dr4189_") AS ?deputySigner) FILTER(?signerKey = "http://dati.camera.it/ocd/persona.rdf/pr4189" || ?deputySigner || ?personKey = "http://dati.camera.it/ocd/persona.rdf/pr4189")',
    ],
  ])('searches Camera bills by latest status and signatory %s', async (member_id, signer) => {
    const root = uri(`${camera}attocamera.rdf/ac12_124`);
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('camera');
      if (query.includes('SELECT DISTINCT ?root ?date'))
        return [{ root, date: literal('1995-12-30') }];
      if (query.includes('SELECT DISTINCT ?root ?title'))
        return [
          {
            root,
            title: literal('Norme sulla scuola'),
            published: literal('19951230'),
            event: uri(`${camera}statoIter.rdf/9`),
            status: literal('Approvato'),
            statusDate: literal('19960110'),
          },
        ];
      return [];
    });
    expect(
      expectParity(
        await runToolContract(searchBillsTool, { legislature: 12, status: 'Approvato', member_id }),
      ),
    ).toMatchObject({
      items: [{ phase_keys: ['12:C.124'], status: 'Approvato', status_on: '1996-01-10' }],
      next_cursor: null,
    });
    const search =
      requests.find(({ query }) => query.includes('SELECT DISTINCT ?root ?date'))?.query ?? '';
    expect(search).toContain('FILTER(STR(?status) = "Approvato")');
    // Only the latest status event counts: no later event, or a later IRI on the same date.
    expect(search).toContain(
      'BIND(IF(!BOUND(?statusDate), "", STR(?statusDate)) AS ?statusDay) BIND(STR(?event) AS ?eventKey)',
    );
    expect(search).toContain(
      'FILTER(?newDay > ?statusDay || (?newDay = ?statusDay && ?newerKey > ?eventKey))',
    );
    expect(search).toContain('BIND(STR(?signer) AS ?signerKey) BIND(STR(?person) AS ?personKey)');
    expect(search).toContain(signer);
    // Each BIND follows the OPTIONAL pattern that binds its input.
    expect(search.indexOf('OPTIONAL { ?event dc:date ?statusDate }')).toBeLessThan(
      search.indexOf('AS ?statusDay)'),
    );
    expect(search.indexOf('OPTIONAL { ?signer ocd:rif_persona ?person }')).toBeLessThan(
      search.indexOf('AS ?personKey)'),
    );
  });

  it('returns the canonical phase for a bill joining several numbered proposals', async () => {
    const joined = `${senate}iterDdl/60173`;
    installSparqlFixture((query) => {
      if (query.includes('AS ?date')) return [{ root: uri(joined), date: literal('2026-09-01') }];
      if (query.includes('?orderRead ?key ?title'))
        return [
          {
            root: uri(joined),
            phase: uri(`${senate}ddl/60173`),
            key: literal('S.427-731-888-891-B'),
            orderRead: literal('1'),
            title: literal('Proposte riunite'),
          },
        ];
      throw Error(`Unexpected query ${query}`);
    });
    expect(
      expectParity(await runToolContract(searchBillsTool, { legislature: 19, origin: 'senato' })),
    ).toMatchObject({ items: [{ phase_keys: ['19:S.427-731-888-891-B'] }] });
  });

  it.each([
    ['government', 'Governativa'],
    ['parliamentary', 'Parlamentare'],
    ['regional', 'Regionale'],
    ['popular', 'Popolare'],
    ['cnel', 'CNEL'],
  ] as const)(
    'filters Senate first phases by exact osr:tipoIniziativa for %s initiative',
    async (initiative, published) => {
      const root = `${senate}iterDdl/54122`;
      const phase = `${senate}ddl/58677`;
      const requests = installSparqlFixture((query, chamber) => {
        expect(chamber).toBe('senato');
        if (query.includes('AS ?date')) {
          expect(query).toContain('osr:iniziativa ?in');
          expect(query).toContain('?in osr:tipoIniziativa ?ti');
          expect(query).toContain(`STR(?ti)="${published}"`);
          expect(query).not.toContain('OPTIONAL { ?f osr:iniziativa');
          return [{ root: uri(root), date: literal('2024-11-08') }];
        }
        if (query.includes('?orderRead ?key ?title')) {
          return [
            {
              root: uri(root),
              phase: uri(phase),
              orderRead: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#integer',
                value: '1',
              },
              key: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#string',
                value: 'C.2136',
              },
              title: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#string',
                value:
                  "Modifiche alla legge 26 giugno 2024, n. 86, recante disposizioni per l'attuazione dell'autonomia differenziata delle Regioni a statuto ordinario ai sensi dell'articolo 116, terzo comma, della Costituzione",
              },
              initiative: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#string',
                value: 'Regione Campania',
              },
              status: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#string',
                value: 'assegnato (no esame)',
              },
            },
          ];
        }
        throw Error(`Unexpected query ${query}`);
      });
      const result = expectParity(
        await runToolContract(searchBillsTool, {
          legislature: 19,
          initiative,
          status: 'assegnato (no esame)',
        }),
      );
      expect(result).toMatchObject({
        items: [
          {
            iter_id: root,
            phase_keys: ['19:C.2136'],
            initiative: 'Regione Campania',
            status: 'assegnato (no esame)',
          },
        ],
        notices: [],
      });
      expect(requests.some(({ query }) => query.includes('STR(?st)="assegnato (no esame)"'))).toBe(
        true,
      );
    },
  );

  it.each([
    ['government', 'govern', 'Mista (Governo, Parlamentare, Regioni)', 2131],
    ['parliamentary', 'parlament', 'Mista (Governo, Parlamentare)', 2132],
    ['regional', 'region', 'Regioni', 2136],
    ['popular', 'popolar', 'Popolare', 2137],
    ['cnel', 'cnel', 'CNEL', 2138],
  ] as const)(
    'filters Camera acts on ocd:iniziativa for %s in historical terms and Senate-outage fallback without a coverage gap notice',
    async (initiative, pattern, published, billNumber) => {
      const act12 = `${camera}attocamera.rdf/ac12_${billNumber}`;
      const act19 = `${camera}attocamera.rdf/ac19_${billNumber}`;
      const requests = installSparqlFixture((query, chamber) => {
        if (chamber === 'senato') return new Response(null, { status: 503 });
        if (query.includes('SELECT DISTINCT ?root ?date')) {
          expect(query).toContain('?root ocd:iniziativa ?i');
          expect(query).toContain(`FILTER(REGEX(STR(?i), "${pattern}", "i"))`);
          const isFallback = query.includes('repubblica_19');
          return [
            {
              root: uri(isFallback ? act19 : act12),
              date: literal(isFallback ? '2024-11-08' : '1995-05-01'),
            },
          ];
        }
        if (query.includes('SELECT DISTINCT ?root ?title')) {
          const isFallback = query.includes(act19);
          return [
            {
              root: uri(isFallback ? act19 : act12),
              title: literal(
                ' CONSIGLIO REGIONALE DELLA CAMPANIA: &quot;Modifiche alla legge 26 giugno 2024, n. 86&quot; (2136) ',
              ),
              published: literal(isFallback ? '20241108' : '19950501'),
              initiative: literal(published),
            },
          ];
        }
        throw Error(`Unexpected query ${query}`);
      });
      const historical = expectParity(
        await runToolContract(searchBillsTool, { legislature: 12, initiative }),
      );
      expect(historical).toMatchObject({
        items: [{ phase_keys: [`12:C.${billNumber}`], initiative: published }],
        notices: [{ code: 'legislature_coverage' }],
      });
      const fallback = expectParity(
        await runToolContract(searchBillsTool, { legislature: 19, initiative }),
      );
      expect(fallback).toMatchObject({
        items: [{ phase_keys: [`19:C.${billNumber}`], initiative: published }],
        sources: [{ chamber: 'camera' }],
        notices: [expect.objectContaining({ code: 'partial_source_coverage', chamber: 'senato' })],
      });
      expect(requests.some(({ chamber }) => chamber === 'camera')).toBe(true);
    },
  );
});

describe('historical Camera proposal identifiers', () => {
  it.each([
    [{ date_from: '1996-04-18' }, '>='],
    [{ date_to: '1996-04-18' }, '<='],
    [{ date_from: '1996-04-18', date_to: '1996-04-18' }, '='],
  ] as const)('applies inclusive historical presentation dates %o', async (dates, operator) => {
    const root = uri(`${camera}attocamera.rdf/ac12_3980`);
    installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('camera');
      if (query.includes('SELECT DISTINCT ?root ?date')) {
        const predicate = `STR(?published) ${operator} "19960418"`;
        if (!query.includes(predicate)) return [];
        return [{ root, date: literal('1996-04-18') }];
      }
      if (query.includes('SELECT DISTINCT ?root ?title')) {
        return [
          {
            root,
            title: literal('Interventi urgenti a favore del settore portuale e marittimo'),
            published: literal('19960418'),
          },
        ];
      }
      throw Error(`Unexpected query ${query}`);
    });
    expect(
      expectParity(
        await runToolContract(searchBillsTool, {
          legislature: 12,
          limit: 2,
          ...dates,
        }),
      ),
    ).toMatchObject({
      items: [{ phase_keys: ['12:C.3980'], presented_on: '1996-04-18' }],
      next_cursor: null,
    });
  });

  it('pages proposals and resolves a printed suffix without including commission reports', async () => {
    const report = uri(`${camera}attocamera.rdf/ac12_r_175827`);
    const proposal = uri(`${camera}attocamera.rdf/ac12_3982`);
    const suffixed = uri(`${camera}attocamera.rdf/ac12_1365-bis-b`);
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('camera');
      if (query.includes('SELECT DISTINCT ?root ?date')) {
        if (!query.includes('REGEX(STR(?root)'))
          return [{ root: report, date: literal('2009-02-04') }];
        if (query.includes(`STR(?root) < "${proposal.value}"`))
          return new Response('<html><title>Request Rejected</title></html>', {
            headers: { 'content-type': 'text/plain' },
          });
        if (query.includes('FILTER(?date <=')) return [];
        if (query.includes('OFFSET 2')) return [];
        return [
          { root: proposal, date: literal('1996-05-04') },
          { root: suffixed, date: literal('1995-02-08') },
        ];
      }
      if (query.includes('SELECT DISTINCT ?root ?title')) {
        if (query.includes(suffixed.value))
          return [
            {
              root: suffixed,
              title: literal('Misure di razionalizzazione della finanza pubblica'),
              number: literal('1365-bis-B'),
            },
          ];
        if (query.includes(proposal.value))
          return [
            {
              root: proposal,
              title: literal('Adeguamento dei canoni per le stazioni di radioamatore'),
            },
          ];
        return [];
      }
      if (query.includes('SELECT DISTINCT ?root')) return [];
      throw Error(`Unexpected query ${query}`);
    });
    const input = { legislature: 12, limit: 1 };
    const page = expectParity(await runToolContract(searchBillsTool, input));
    expect(page.items).toMatchObject([{ phase_keys: ['12:C.3982'] }]);
    const next = expectParity(
      await runToolContract(searchBillsTool, {
        ...input,
        cursor: continuation(page),
      }),
    );
    expect(next).toMatchObject({
      items: [{ phase_keys: ['12:C.1365-bis-b'], records: [{ uri: suffixed.value }] }],
      next_cursor: null,
    });
    const reference = expectParity(
      await runToolContract(listReferenceTool, { topic: 'identifiers' }),
    );
    const source = suffixed.value.replace('http:', 'https:');
    expect(reference.items).toContainEqual(
      expect.objectContaining({
        entity: 'bill',
        chamber: 'camera',
        example: '12:C.1365-bis-b',
        example_source_url: source,
      }),
    );
    for (const key of ['12:C.1365-bis-B', source]) {
      expect(expectParity(await runToolContract(getBillTool, { key }))).toMatchObject({
        found: true,
        phases: [{ key: '12:C.1365-bis-b', number: '1365-bis-B', uri: suffixed.value }],
        key_votes: [],
      });
    }
    expect(requests.every(({ query }) => !query.includes(report.value))).toBe(true);
    expect(
      requests.some(({ query }) =>
        query.includes(
          'BIND(STR(?published) AS ?publishedDay) FILTER(!BOUND(?published) || ?publishedDay <= "19960504")',
        ),
      ),
    ).toBe(true);
  });
});

/** SPARQL ENCODE_FOR_URI: percent-encode everything outside the RFC 3986 unreserved set. */
const encodeForUri = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * Answer one Camera bill collection page as the endpoint does: each projected field keyed as
 * `?kN` (ENCODE_FOR_URI, "" when unbound), rows after the query's key-tuple continuation, ordered
 * by the keys, 500 at most.
 */
function cameraCollectionPage(
  query: string,
  fields: readonly string[],
  rows: readonly Record<string, ReturnType<typeof uri>>[],
) {
  const previous = [...query.matchAll(/\?k(\d+) > "([^"]*)"/gu)].map(([, , value]) => value ?? '');
  const compare = (left: readonly string[], right: readonly string[]) => {
    for (const [index, value] of left.entries()) {
      const other = right[index] ?? '';
      if (value !== other) return value < other ? -1 : 1;
    }
    return 0;
  };
  return rows
    .map((row) => ({ row, keys: fields.map((field) => encodeForUri(row[field]?.value ?? '')) }))
    .filter(({ keys }) => previous.length === 0 || compare(keys, previous) > 0)
    .sort((left, right) => compare(left.keys, right.keys))
    .slice(0, 500)
    .map(({ row, keys }) => ({
      ...row,
      ...Object.fromEntries(keys.map((key, index) => [`k${index}`, literal(key)])),
    }));
}

describe('Camera bill collections', () => {
  const signatureFields = [
    'root',
    'role',
    'member',
    'given',
    'family',
    'label',
    'added',
    'withdrawn',
  ] as const;
  const signatures = 'SELECT DISTINCT ?root ?role ?member ?given ?family ?label ?added ?withdrawn';

  it.each([
    ['ascending', 200],
    ['descending', 201],
  ])(
    'walks 601 signatures tied on bill and role across the page boundary in %s upstream order',
    async (upstreamOrder, number) => {
      const root = uri(`${camera}attocamera.rdf/ac12_${number}`);
      const members = Array.from({ length: 601 }, (_, index) => 300_000 + index);
      const published = members.map((id) => ({
        root,
        role: uri(`${camera}altro_firmatario`),
        member: uri(`${camera}persona.rdf/p${id}`),
        given: literal(`Nome${id}`),
        family: literal('Rossi'),
      }));
      if (upstreamOrder === 'descending') published.reverse();
      let pages = 0;
      installSparqlFixture((query, chamber) => {
        expect(chamber).toBe('camera');
        if (query.includes('SELECT DISTINCT ?root ?title'))
          return [{ root, title: literal('Norme sulle firme') }];
        if (query.includes(signatures)) {
          pages += 1;
          if (pages > 2) throw new Error('The signature walk did not end after its last page');
          expect(query).toContain('ORDER BY ?k0 ?k1 ?k2 ?k3 ?k4 ?k5 ?k6 ?k7 LIMIT 500');
          return cameraCollectionPage(query, signatureFields, published);
        }
        return [];
      });
      const bill = expectParity(await runToolContract(getBillTool, { key: `12:C.${number}` }));
      expect(pages).toBe(2);
      expect(getBillTool.output.parse(bill).phases?.[0]?.signatories).toEqual(
        members.map((id) => ({
          name: `Nome${id} Rossi`,
          first_signatory: false,
          member_id: `camera:${id}`,
        })),
      );
    },
  );

  it('keeps the published order when a key component is a prefix followed by -', async () => {
    const root = uri(`${camera}attocamera.rdf/ac12_202`);
    const signer = {
      root,
      role: uri(`${camera}altro_firmatario`),
      member: uri(`${camera}persona.rdf/p301558`),
      family: literal('Rossi'),
    };
    installSparqlFixture((query) => {
      if (query.includes('SELECT DISTINCT ?root ?title'))
        return [{ root, title: literal('Norme sulle firme') }];
      if (query.includes(signatures))
        return cameraCollectionPage(query, signatureFields, [
          { ...signer, given: literal('Anna') },
          { ...signer, given: literal('Anna-Maria') },
        ]);
      return [];
    });
    const bill = expectParity(await runToolContract(getBillTool, { key: '12:C.202' }));
    // The former single key joined components with "/", which sorts after "-": Anna-Maria/… < Anna/….
    expect(
      getBillTool.output.parse(bill).phases?.[0]?.signatories?.map(({ name }) => name),
    ).toEqual(['Anna-Maria Rossi', 'Anna Rossi']);
  });
});

describe('countSignedBills distinct signed bills across merged Senate iters (#46)', () => {
  /** A Senate-index signature row; `first` absent is the published co-signature shape. */
  type Signed = { iter: number; key: string; first?: true };
  const merged = [52019, 52731, 53104, 53107];
  const onAll = (key: string, first?: true): Signed[] =>
    merged.map((iter) => ({ iter, key, ...(first && { first }) }));
  // Distinct members per case keep the module's SPARQL result cache from answering across cases.
  let member = 0;
  const signedBills = async ({
    senateSignatures,
    cameraActs,
    cameraLinks = [],
  }: {
    senateSignatures?: Signed[];
    cameraActs?: { act: string; first: boolean }[];
    cameraLinks?: { iter: number; key: string }[];
  }) => {
    member += 1;
    const senator = parseMemberId(`senato:${95000 + member}`);
    const deputy = parseMemberId(`camera:${395000 + member}`);
    installSparqlFixture((query, chamber) => {
      if (chamber === 'camera')
        return (cameraActs ?? []).map(({ act, first }) => ({
          root: uri(`${camera}attocamera.rdf/ac19_${act}`),
          first: literal(first ? '1' : '0'),
        }));
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('osr:senatore ?senator'))
        return (senateSignatures ?? []).map(({ iter: id, key, first }) => ({
          root: uri(`${senate}iterDdl/${id}`),
          key: literal(key),
          ...(first && { first: literal('1') }),
        }));
      if (query.includes('?signedKey'))
        return cameraLinks.map(({ iter: id, key }) => ({
          root: uri(`${senate}iterDdl/${id}`),
          key: literal(key),
        }));
      throw new Error(`Unexpected signed-bill request ${query}`);
    });
    return countSignedBills(
      {
        requested: cameraActs ? deputy : senator,
        ...(cameraActs && { camera: deputy }),
        ...(senateSignatures && { senato: senator }),
        notices: [],
      },
      19,
      AbortSignal.timeout(1000),
    );
  };

  it.each<{
    name: string;
    senateSignatures?: Signed[];
    cameraActs?: { act: string; first: boolean }[];
    cameraLinks?: { iter: number; key: string }[];
    expected: { first_signatory: number; co_signatory: number };
  }>([
    {
      name: 'separate first-signed iters count once each, and two signed phases of one iter stay one bill',
      senateSignatures: [
        { iter: 60001, key: 'S.100', first: true },
        { iter: 60001, key: 'S.100-B', first: true },
        { iter: 60002, key: 'S.200', first: true },
      ],
      expected: { first_signatory: 2, co_signatory: 0 },
    },
    {
      name: 'the first signatory of one merged bill signs the shared phases: one first-signatory bill',
      senateSignatures: [
        { iter: 52019, key: 'S.427', first: true },
        ...onAll('C.2197', true),
        ...onAll('S.427-731-888-891-B', true),
        ...onAll('C.2197-B', true),
        { iter: 61000, key: 'S.900' },
      ],
      expected: { first_signatory: 1, co_signatory: 1 },
    },
    {
      name: 'the first signatory of another merged bill joins it to the shared phase',
      senateSignatures: [{ iter: 52731, key: 'S.731', first: true }, ...onAll('C.2197', true)],
      expected: { first_signatory: 1, co_signatory: 0 },
    },
    {
      name: 'a co-signer of the shared phase who presented none of the merged bills',
      senateSignatures: [...onAll('C.2197'), ...onAll('C.2197-B')],
      expected: { first_signatory: 0, co_signatory: 1 },
    },
    {
      name: 'signatures only on unshared phases keep one count per iter',
      senateSignatures: [
        { iter: 52019, key: 'S.427', first: true },
        { iter: 52731, key: 'S.731' },
        { iter: 53104, key: 'S.888' },
      ],
      expected: { first_signatory: 1, co_signatory: 2 },
    },
    {
      name: 'two shared phases chain three iters into one bill',
      senateSignatures: [
        { iter: 70001, key: 'C.10' },
        { iter: 70002, key: 'C.10' },
        { iter: 70002, key: 'C.20', first: true },
        { iter: 70003, key: 'C.20', first: true },
        { iter: 70004, key: 'S.40' },
      ],
      expected: { first_signatory: 1, co_signatory: 1 },
    },
    {
      name: 'shared phases forming a cycle make one bill',
      senateSignatures: [
        { iter: 70001, key: 'C.10' },
        { iter: 70002, key: 'C.10' },
        { iter: 70002, key: 'C.20' },
        { iter: 70003, key: 'C.20' },
        { iter: 70003, key: 'C.30', first: true },
        { iter: 70001, key: 'C.30', first: true },
      ],
      expected: { first_signatory: 1, co_signatory: 0 },
    },
    {
      name: 'a Camera act linked to several iters is one bill',
      cameraActs: [
        { act: '2197', first: true },
        { act: '3000', first: false },
      ],
      cameraLinks: merged.map((iter) => ({ iter, key: 'C.2197' })),
      expected: { first_signatory: 1, co_signatory: 1 },
    },
    {
      name: 'a Camera co-signature and a Senate first signature join through their iters',
      senateSignatures: [{ iter: 52019, key: 'S.427', first: true }],
      cameraActs: [{ act: '2197', first: false }],
      cameraLinks: merged.map((iter) => ({ iter, key: 'C.2197' })),
      expected: { first_signatory: 1, co_signatory: 0 },
    },
  ])('$name', async ({ expected, ...signed }) => {
    await expect(signedBills(signed)).resolves.toEqual(expected);
  });
});

describe('itparl_get_bill', () => {
  it('hydrates both phases, deduplicates nested texts, and pages amendment votes separately', async () => {
    const final = `${camera}votazione.rdf/vs19_801_002`;
    const amendment = `${camera}votazione.rdf/vs19_801_001`;
    const fullPage = [
      final,
      amendment,
      ...Array.from({ length: 99 }, (_, index) => `${camera}votazione.rdf/vs19_800_${999 - index}`),
    ];
    let expanded = false;
    const requests = installSparqlFixture((query, chamber) => {
      if (query.includes('AS ?orderDate')) {
        expect(query).toContain(chamber === 'senato' ? '2053' : '3189');
        if (chamber === 'senato')
          return new URLSearchParams({ query }).toString().length > 1940
            ? new Response(null, { status: 403 })
            : [];
        const after = fullPage.findIndex((key) => query.includes(`?voteKey < "${key}"`));
        const votes = query.includes('ocd:votazioneFinale')
          ? [final]
          : expanded
            ? fullPage.slice(after + 1)
            : query.includes(`?voteKey < "${final}"`)
              ? [amendment]
              : [final, amendment];
        return votes.map((vote) => ({ v: uri(vote), orderDate: literal('20261102') }));
      }
      if (query.includes('SELECT DISTINCT ?v ?property')) {
        return fullPage
          .filter((key) => query.includes(`<${key}>`))
          .map((key) => ({
            v: uri(key),
            property: uri(`${camera}votazioneFinale`),
            value: literal(key === final ? '1' : '0'),
          }));
      }
      if (query.includes('SELECT DISTINCT ?v ?linked')) return [];
      if (chamber === 'senato') {
        if (query.includes('SELECT DISTINCT ?root ?term'))
          return [{ root: uri(iter), term: literal('19') }];
        if (query.includes('?orderRead ?key ?title')) return phaseBindings;
        if (query.includes('SELECT DISTINCT ?root ?kind ?text')) {
          const text = {
            root: uri(senatePhase),
            kind: uri(`${senate}osr/testoPresentato`),
            text: uri('urn:senato:ddl:19:2053'),
          };
          return [text, text];
        }
        if (query.includes('SELECT DISTINCT ?root ?m ?n'))
          return [{ root: uri(senatePhase), n: literal('Governo'), p: literal('1') }];
        if (
          query.includes('SELECT DISTINCT ?root ?member ?given') ||
          query.includes('SELECT DISTINCT ?root ?committee ?type')
        )
          return [];
      }
      if (query.includes('SELECT DISTINCT ?root ?title'))
        return [
          {
            root: uri(house),
            title: literal('Titolo Camera'),
            page: uri('https://www.camera.it/3189'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?root ?link')) {
        if (query.includes('REGEX(STR(?link)'))
          return new Response('<html><title>Request Rejected</title></html>', {
            headers: { 'content-type': 'text/html' },
          });
        return [
          { root: uri(house), link: uri(annex), label: literal('Testo A') },
          { root: uri(house), link: uri('https://www.camera.it/information') },
          {
            root: uri(house),
            link: uri('https://www.camera.it/version'),
            version: uri(`${camera}versioneTestoAtto.rdf/1234`),
            type: literal('html'),
          },
        ];
      }
      if (query.includes('SELECT DISTINCT ?root ?status ?statusDate'))
        return [
          { root: uri(house), status: literal('Approvato'), statusDate: literal('20261102') },
          { root: uri(house), status: literal('Trasmesso'), statusDate: literal('20261009') },
        ];
      if (query.includes('SELECT DISTINCT ?root ?role ?name'))
        return [{ root: uri(house), role: uri(`${dc}creator`), name: literal('Ada Rossi') }];
      if (
        query.includes('SELECT DISTINCT ?root ?role ?member') ||
        query.includes('SELECT DISTINCT ?root ?member ?name') ||
        query.includes('SELECT DISTINCT ?root ?committee ?name') ||
        query.includes('SELECT DISTINCT ?root ?provenance')
      )
        return [];
      throw Error(`Unexpected query ${query}`);
    });
    const defaults = await runToolContract(getBillTool, { key: `${senatePhase}` });
    expect(expectParity(defaults)).toMatchObject({
      found: true,
      iter_id: iter,
      next_cursor: null,
      key_votes: [{ key: 'camera:vs19_801_002' }],
    });
    expect(defaults.structuredContent).not.toHaveProperty('all_votes');
    const input = { key: 'AC 3189', legislature: 19, include: ['all_votes' as const], limit: 1 };
    const page = await runToolContract(getBillTool, input);
    const data = expectParity(page);
    expect(data).toMatchObject({
      law: { number: '219', date: '2026-11-27' },
      found: true,
      legislature_applied: 19,
      iter_id: iter,
      phases: [
        {
          key: '19:S.2053',
          order: 1,
          texts: [{ kind: 'testoPresentato', urn: 'urn:senato:ddl:19:2053' }],
          signatories: [{ name: 'Governo', first_signatory: true }],
        },
        {
          key: '19:C.3189',
          order: 2,
          uri: house,
          title: 'Titolo Camera',
          stage: 'transmitted',
          texts: [
            { kind: 'pdf', label: 'Testo A', url: annex },
            { kind: 'html', url: 'https://www.camera.it/version' },
          ],
          signatories: [{ name: 'Ada Rossi', first_signatory: true }],
          iter_states: [
            { status: 'Approvato', date: '2026-11-02' },
            { status: 'Trasmesso', date: '2026-10-09' },
          ],
        },
      ],
      all_votes: {
        items: [{ key: 'camera:vs19_801_002' }],
        limit_applied: 1,
        next_cursor: expect.any(String),
      },
    });
    expect(resultText(page)).toContain(`](<${annex}>)`);
    const cursor = continuation(data);
    expect(data.all_votes).toHaveProperty('next_cursor', cursor);
    const next = await runToolContract(getBillTool, {
      ...input,
      cursor,
    });
    expect(expectParity(next)).toMatchObject({
      next_cursor: null,
      all_votes: { items: [{ key: 'camera:vs19_801_001', kinds: [] }], next_cursor: null },
      key_votes: [{ key: 'camera:vs19_801_002', kinds: ['final'] }],
    });
    expect(requests.some(({ query }) => query.includes('LCASE(STR(?key)) = "c.3189"'))).toBe(true);
    expanded = true;
    const max = expectParity(await runToolContract(getBillTool, { ...input, limit: 100 }));
    expect(max).toMatchObject({
      all_votes: {
        items: fullPage.slice(0, 100).map((key) => ({ key: `camera:${key.split('/').at(-1)}` })),
        limit_applied: 100,
      },
    });
    const maxNext = expectParity(
      await runToolContract(getBillTool, {
        ...input,
        limit: 100,
        cursor: continuation(max),
      }),
    );
    expect(maxNext).toMatchObject({
      all_votes: { items: [{ key: 'camera:vs19_800_901' }], next_cursor: null },
      next_cursor: null,
    });
  });

  it('keeps Camera fallback pages on the same source after the Senate recovers', async () => {
    const acts = [865, 634, 32].map((number) => `${camera}attocamera.rdf/ac17_${number}`);
    let unavailable = true;
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') {
        return unavailable ? new Response(null, { status: 502 }) : [];
      }
      if (query.includes('SELECT DISTINCT ?root ?date')) {
        expect(query).toContain('?root ocd:iniziativa ?publishedInitiative');
        expect(query).toContain('FILTER NOT EXISTS { ?root ocd:rif_trasmissione ?incoming');
        expect(query).toContain(
          'BIND(LCASE(STR(?from)) AS ?fromChamber) FILTER(!BOUND(?from) || ?fromChamber = "senato")',
        );
        const offset = Number(query.match(/OFFSET (\d+)/u)?.[1] ?? 0);
        const remaining = query.includes('20230102') ? acts.slice(1) : acts;
        return remaining.slice(offset, offset + 2).map((value) => ({
          root: uri(value),
          date: literal(
            value === acts[0] ? '2023-01-03' : value === acts[1] ? '2023-01-02' : '2023-01-01',
          ),
        }));
      }
      return acts
        .filter((value) => query.includes(value))
        .map((value) => ({ root: uri(value), title: literal('Bilancio') }));
    });
    const args = { legislature: 17, origin: 'camera' as const, query: 'bilancio', limit: 1 };
    const first = expectParity(await runToolContract(searchBillsTool, args));
    expect(first).toMatchObject({
      items: [{ phase_keys: ['17:C.865'] }],
      notices: [
        expect.objectContaining({
          code: 'partial_source_coverage',
          chamber: 'senato',
          reason: 'upstream_timeout',
        }),
      ],
      sources: [expect.objectContaining({ chamber: 'camera' })],
    });
    const mismatched = await runToolContract(searchBillsTool, {
      ...args,
      query: 'scuola',
      cursor: continuation(first),
    });
    expect(mismatched).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
    });
    unavailable = false;
    const senateReads = requests.filter(({ chamber }) => chamber === 'senato').length;
    const second = expectParity(
      await runToolContract(searchBillsTool, { ...args, cursor: continuation(first) }),
    );
    expect(second).toMatchObject({
      items: [{ phase_keys: ['17:C.634'] }],
      notices: [
        expect.objectContaining({
          code: 'partial_source_coverage',
          chamber: 'senato',
          reason: 'upstream_timeout',
        }),
      ],
    });
    const third = expectParity(
      await runToolContract(searchBillsTool, { ...args, cursor: continuation(second) }),
    );
    expect(third).toMatchObject({ items: [{ phase_keys: ['17:C.32'] }], next_cursor: null });
    expect(requests.filter(({ chamber }) => chamber === 'senato')).toHaveLength(senateReads);
    const healthy = expectParity(await runToolContract(searchBillsTool, args));
    expect(healthy.sources).toMatchObject([{ chamber: 'senato' }]);
  });

  it('keeps bill details and associated votes on Camera during fallback and continuation', async () => {
    const act = `${camera}attocamera.rdf/ac19_3201`;
    const final = `${camera}votazione.rdf/vs19_753_001`;
    const confidence = `${camera}votazione.rdf/vs19_752_111`;
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') return new Response(null, { status: 504 });
      if (query.includes('SELECT DISTINCT ?root ?title'))
        return [{ root: uri(act), title: literal('Conversione in legge') }];
      if (query.includes('AS ?orderDate'))
        return (query.includes(`?voteKey < "${final}"`) ? [confidence] : [final, confidence]).map(
          (v) => ({ v: uri(v), orderDate: literal('20261126') }),
        );
      if (query.includes('SELECT DISTINCT ?v ?property'))
        return [final, confidence]
          .filter((v) => query.includes(v))
          .map((v) => ({
            v: uri(v),
            property: uri(`${camera}votazioneFinale`),
            value: literal('1'),
          }));
      return [];
    });
    const args = { key: '19:C.3201', include: ['all_votes' as const], limit: 1 };
    const first = expectParity(await runToolContract(getBillTool, args));
    expect(first).toMatchObject({
      found: true,
      phases: [{ key: '19:C.3201' }],
      sources: [{ chamber: 'camera' }],
      all_votes: { items: [{ key: 'camera:vs19_753_001' }] },
      notices: [
        expect.objectContaining({
          code: 'partial_source_coverage',
          chamber: 'senato',
          reason: 'upstream_timeout',
        }),
      ],
    });
    expect(first).not.toHaveProperty('iter_id');
    const before = requests.filter(({ chamber }) => chamber === 'senato').length;
    const second = expectParity(
      await runToolContract(getBillTool, { ...args, cursor: continuation(first) }),
    );
    expect(second).toMatchObject({
      next_cursor: null,
      sources: [{ chamber: 'camera' }],
      notices: [
        expect.objectContaining({
          code: 'partial_source_coverage',
          chamber: 'senato',
          reason: 'upstream_timeout',
        }),
      ],
      all_votes: { items: [{ key: 'camera:vs19_752_111' }] },
    });
    expect(requests.filter(({ chamber }) => chamber === 'senato')).toHaveLength(before);
  });

  it('uses the Camera phase if Senate requests fail after the index resolves', async () => {
    const index = `${senate}iterDdl/90123`;
    const indexed = `${senate}ddl/90123`;
    const act = `${camera}attocamera.rdf/ac19_3204`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') {
        if (query.includes('LCASE(STR(?key)) = "c.3204"'))
          return [{ root: uri(index), term: literal('19') }];
        if (query.includes('?orderRead ?key ?title'))
          return [
            {
              root: uri(index),
              phase: uri(indexed),
              orderRead: literal('1'),
              key: literal('C.3204'),
              title: literal('Proposta di legge'),
            },
          ];
        return new Response(null, { status: 403 });
      }
      if (query.includes('SELECT DISTINCT ?root ?title'))
        return [{ root: uri(act), title: literal('Proposta di legge') }];
      return [];
    });
    const result = expectParity(await runToolContract(getBillTool, { key: '19:C.3204' }));
    expect(result).toMatchObject({
      found: true,
      phases: [{ key: '19:C.3204', uri: act }],
      key_votes: [],
      sources: [{ chamber: 'camera' }],
      notices: [expect.objectContaining({ code: 'partial_source_coverage' })],
    });
    expect(result).not.toHaveProperty('iter_id');
  });

  it('explains unavailable Camera nature data without returning unfiltered matches', async () => {
    const requests = installSparqlFixture(() => []);
    expect(
      expectParity(
        await runToolContract(searchBillsTool, {
          legislature: 12,
          nature: 'conversione_di_decreto_legge',
          limit: 200,
        }),
      ),
    ).toMatchObject({
      items: [],
      limit_applied: 100,
      notices: expect.arrayContaining([expect.objectContaining({ code: 'bill_nature_coverage' })]),
      next_cursor: null,
    });
    expect(requests).toHaveLength(0);
  });

  it('propagates caller cancellation without starting a Camera fallback', async () => {
    const controller = new AbortController();
    const requests = installSparqlFixture(() => {
      controller.abort();
      return new Response(null, { status: 403 });
    });
    const result = await runToolContract(
      searchBillsTool,
      { legislature: 14, origin: 'camera', query: 'bilancio' },
      { context: { signal: controller.signal } },
    );
    expect(result).toMatchObject({ isError: true, structuredContent: { error: {} } });
    expect(resultText(result)).toContain('cancelled');
    expect(requests.map(({ chamber }) => chamber)).toEqual(['senato']);
  });

  it('requires the Senate for Senate-origin or full-iter status filters', async () => {
    const requests = installSparqlFixture(() => new Response(null, { status: 403 }));
    const base = { legislature: 15, limit: 1 };
    for (const filter of [
      { origin: 'senato' as const },
      { origin: 'camera' as const, status: 'Approvato' },
    ]) {
      const result = await runToolContract(searchBillsTool, { ...base, ...filter });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {
          error: { data: { chamber: 'senato', reason: 'upstream_unavailable' } },
        },
      });
    }
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every(({ chamber }) => chamber === 'senato')).toBe(true);
  });

  it.each([
    ['ordinaria', 'proposta_legge_ordinaria', 'disegno_legge_ordinario', '_costituzionale'],
    [
      'costituzionale',
      'proposta_legge_costituzionale',
      'disegno_legge_costituzionale',
      '_ordinari',
    ],
  ] as const)(
    'matches both Camera nature IRIs for %s during Senate unavailability',
    async (nature, proposal, government, excluded) => {
      const acts = [41, 42].map((number) => `${camera}attocamera.rdf/ac16_${number}`);
      let searched = false;
      installSparqlFixture((query, chamber) => {
        if (chamber === 'senato') return new Response(null, { status: 403 });
        if (query.includes('SELECT DISTINCT ?root ?date')) {
          searched = true;
          expect(query).toContain(`<${camera}natura.rdf/${proposal}>`);
          expect(query).toContain(`<${camera}natura.rdf/${government}>`);
          expect(query).not.toContain(excluded);
          return acts.map((value) => ({ root: uri(value), date: literal('2010-01-01') }));
        }
        return acts.map((value) => ({ root: uri(value), title: literal('Disegno di legge') }));
      });
      const result = expectParity(
        await runToolContract(searchBillsTool, { legislature: 16, nature }),
      );
      expect(result.items).toMatchObject([
        { phase_keys: ['16:C.41'] },
        { phase_keys: ['16:C.42'] },
      ]);
      expect(searched).toBe(true);
    },
  );

  it('reports typed recovery, rejects conflicting keys, and distinguishes missing records from publisher failure', async () => {
    const requests = installSparqlFixture((query) => {
      if (query.includes('LCASE(STR(?key)) = "s.804"')) return [];
      if (query.includes('LCASE(STR(?key)) = "s.805"')) return new Response(null, { status: 404 });
      throw Error(`Unexpected query ${query}`);
    });
    const invalid = await runToolContract(getBillTool, { key: '19:S.804', limit: 1 });
    expect(invalid).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_selector' } } },
    });
    expect(invalid.structuredContent).toMatchObject({
      error: {
        data: { recovery: { hint: expect.stringContaining('Pass include: ["all_votes"]') } },
      },
    });
    expect(resultText(invalid)).toContain(
      'Pass include: \\["all_votes"\\] or omit limit and cursor',
    );
    const conflict = await runToolContract(getBillTool, { key: '19:S.804', legislature: 18 });
    expect(conflict).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_selector', field: 'legislature' } } },
    });
    expect(requests).toHaveLength(0);
    expect(expectParity(await runToolContract(getBillTool, { key: '19:S.804' }))).toMatchObject({
      found: false,
      key: '19:S.804',
      next_cursor: null,
      notices: [expect.objectContaining({ code: 'not_found' })],
    });
    const failed = await runToolContract(getBillTool, { key: '19:S.805' });
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          data: {
            reason: 'upstream_unavailable',
            retryable: true,
            recovery: { hint: expect.stringContaining('Retry when') },
          },
        },
      },
    });
    expect(resultText(failed)).toContain('senato SPARQL endpoint is unavailable');
    expect(resultText(failed)).toContain('Retry when');
  });

  it('includes multi-bill Senate votes in key_votes and all_votes with bill matched to the bill iter', async () => {
    const iter615 = `${senate}iterDdl/56845`;
    const ddl615 = `${senate}ddl/56845`;
    const vote148 = `${senate}votazione/19-148-1`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') return [];
      if (query.includes('SELECT DISTINCT ?root ?term'))
        return [{ root: uri(iter615), term: literal('19') }];
      if (query.includes('?orderRead ?key ?title'))
        return [
          {
            root: uri(iter615),
            phase: uri(ddl615),
            orderRead: literal('1'),
            key: literal('S.615'),
            title: literal('Disposizioni in materia di sicurezza'),
          },
        ];
      if (query.includes('AS ?orderDate')) {
        expect(query).not.toContain('otherPhase');
        return [{ v: uri(vote148), orderDate: literal('2024-01-23') }];
      }
      if (query.includes('SELECT DISTINCT ?v ?label'))
        return [
          {
            v: uri(vote148),
            label: literal('Votazione finale.'),
            esito: literal('approvato'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?v ?linked'))
        return [
          {
            v: uri(vote148),
            linked: uri(`${senate}ddl/55934`),
            phase: literal('S.273'),
            phaseTerm: literal('19'),
          },
          {
            v: uri(vote148),
            linked: uri(`${senate}ddl/55214`),
            phase: literal('S.62'),
            phaseTerm: literal('19'),
          },
          { v: uri(vote148), linked: uri(`${senate}documento/45990`), phaseTerm: literal('19') },
          {
            v: uri(vote148),
            linked: uri(ddl615),
            phase: literal('S.615'),
            phaseTerm: literal('19'),
          },
        ];
      return [];
    });
    const result = expectParity(
      await runToolContract(getBillTool, { key: '19:S.615', include: ['all_votes'] }),
    );
    const expectedVote = {
      key: 'senato:19-148-1',
      bill: { key: '19:S.615', basis: 'agenda_item' },
      bills: [
        { key: '19:S.62', basis: 'agenda_item' },
        { key: '19:S.273', basis: 'agenda_item' },
        { key: '19:S.615', basis: 'agenda_item' },
      ],
    };
    expect(result).toMatchObject({
      found: true,
      key_votes: [expectedVote],
      all_votes: { items: [expectedVote] },
    });
  });

  it('keeps every Senate GET URL within budget for a 3-phase bill including collection continuation (#32)', async () => {
    const iter495 = `${senate}iterDdl/55707`;
    const ddl1 = `${senate}ddl/55707`;
    const ddl2 = `${senate}ddl/56614`;
    const ddl3 = `${senate}ddl/57801`;
    const act1 = `${camera}attocamera.rdf/ac19_338`;
    const act3 = `${camera}attocamera.rdf/ac19_338-B`;
    const sigPage1 = Array.from({ length: 500 }, (_, i) => {
      const id = String(10000 + i);
      const member = `${senate}senatore/${id}`;
      return {
        root: uri(ddl2),
        m: uri(member),
        g: literal('Mario'),
        f: literal(`Rossi${id}`),
        l: literal(`Mario Rossi${id}`),
        p: literal(i === 0 ? '1' : '0'),
        sort: literal(
          `${ddl2}|${member}||Mario|Rossi${id}|Mario Rossi${id}|${i === 0 ? '1' : '0'}||`,
        ),
      };
    });
    const sigPage2 = [
      {
        root: uri(ddl2),
        m: uri(`${senate}senatore/19999`),
        g: literal('Lucia'),
        f: literal('Bianchi'),
        l: literal('Lucia Bianchi'),
        p: literal('0'),
        sort: literal(`${ddl2}|${senate}senatore/19999||Lucia|Bianchi|Lucia Bianchi|0||`),
      },
    ];
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') {
        expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
        if (query.includes('SELECT DISTINCT ?root ?term'))
          return [{ root: uri(iter495), term: literal('19') }];
        if (query.includes('?orderRead ?key ?title'))
          return [
            {
              root: uri(iter495),
              phase: uri(ddl1),
              orderRead: literal('1'),
              key: literal('C.338'),
              title: literal('Modifiche al codice penale'),
            },
            {
              root: uri(iter495),
              phase: uri(ddl2),
              orderRead: literal('2'),
              key: literal('S.495'),
              title: literal('Modifiche al codice penale'),
            },
            {
              root: uri(iter495),
              phase: uri(ddl3),
              orderRead: literal('3'),
              key: literal('C.338-B'),
              title: literal('Modifiche al codice penale'),
            },
          ];
        if (query.includes('SELECT DISTINCT ?root ?m ?n')) {
          return query.endsWith(' OFFSET 500') ? sigPage2 : sigPage1;
        }
        return [];
      }
      if (query.includes('SELECT DISTINCT ?root ?title'))
        return [
          { root: uri(act1), title: literal('Modifiche al codice penale'), number: literal('338') },
          {
            root: uri(act3),
            title: literal('Modifiche al codice penale (B)'),
            number: literal('338-B'),
          },
        ];
      return [];
    });
    const result = expectParity(await runToolContract(getBillTool, { key: '19:S.495' }));
    expect(result).toMatchObject({
      found: true,
      iter_id: iter495,
      phases: [
        { key: '19:C.338', uri: act1 },
        { key: '19:S.495', uri: ddl2 },
        { key: '19:C.338-b', uri: act3 },
      ],
    });
    expect(result.notices).not.toContainEqual(
      expect.objectContaining({ code: 'camera_phase_unpublished' }),
    );
    expect(result.notices).not.toContainEqual(
      expect.objectContaining({ code: 'multiple_senate_iters' }),
    );
    const senatePhaseResult = (result.phases as { signatories?: unknown[] }[])[1];
    expect(senatePhaseResult?.signatories).toHaveLength(501);
    const senateRequests = requests.filter(({ chamber }) => chamber === 'senato');
    expect(senateRequests.some(({ query }) => query.endsWith(' OFFSET 500'))).toBe(true);
    expect(
      senateRequests.every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes),
    ).toBe(true);
  });

  it('resolves mixed-case Camera and Senate suffixed bill keys and preserves published Camera URIs (#33)', async () => {
    const cases = [
      {
        input: '19:C.1917-B',
        iterUri: `${senate}iterDdl/59100`,
        senateDdl: `${senate}ddl/59101`,
        senateKey: 'C.1917-B',
        cameraUri: `${camera}attocamera.rdf/ac19_1917-B`,
        canonicalKey: '19:C.1917-b',
      },
      {
        input: '19:C.643-BIS',
        iterUri: `${senate}iterDdl/59200`,
        senateDdl: `${senate}ddl/59201`,
        senateKey: 'C.643-BIS',
        cameraUri: `${camera}attocamera.rdf/ac19_643-bis`,
        canonicalKey: '19:C.643-bis',
      },
      {
        input: '17:C.2679-bis-B',
        iterUri: `${senate}iterDdl/47200`,
        senateDdl: `${senate}ddl/47201`,
        senateKey: 'C.2679-bis-B',
        cameraUri: `${camera}attocamera.rdf/ac17_2679-bis-B`,
        canonicalKey: '17:C.2679-bis-b',
      },
      {
        input: '19:S.1184-bis-b',
        iterUri: `${senate}iterDdl/59300`,
        senateDdl: `${senate}ddl/59301`,
        senateKey: 'S.1184-bis-B',
        cameraUri: undefined,
        canonicalKey: '19:S.1184-bis-B',
      },
    ] as const;
    for (const c of cases) {
      const term = c.input.split(':')[0]!;
      const lowerPhase = c.senateKey.toLowerCase();
      installSparqlFixture((query, chamber) => {
        if (chamber === 'senato') {
          expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
          if (query.includes('SELECT DISTINCT ?root ?term')) {
            return query.includes(`LCASE(STR(?key)) = "${lowerPhase}"`)
              ? [{ root: uri(c.iterUri), term: literal(term) }]
              : [];
          }
          if (query.includes('?orderRead ?key ?title')) {
            return [
              {
                root: uri(c.iterUri),
                phase: uri(c.senateDdl),
                orderRead: literal('1'),
                key: literal(c.senateKey),
                title: literal('Titolo prova'),
              },
            ];
          }
          return [];
        }
        if (c.cameraUri && query.includes('SELECT DISTINCT ?root ?title')) {
          return query.includes(`<${c.cameraUri}>`)
            ? [
                {
                  root: uri(c.cameraUri),
                  title: literal('Titolo Camera'),
                  number: literal(c.senateKey.slice(2)),
                },
              ]
            : [];
        }
        return [];
      });
      const result = expectParity(await runToolContract(getBillTool, { key: c.input }));
      expect(result).toMatchObject({
        found: true,
        iter_id: c.iterUri,
        phases: [
          {
            key: c.canonicalKey,
            uri: c.cameraUri ?? c.senateDdl,
          },
        ],
      });
      expect(result.notices).not.toContainEqual(
        expect.objectContaining({ code: 'camera_phase_unpublished' }),
      );
      expect(result.notices).not.toContainEqual(
        expect.objectContaining({ code: 'multiple_senate_iters' }),
      );
    }
  });

  it('joins mixed-case Camera acts in countSignedBills without throwing invalidBillData (#33)', async () => {
    const mixedCameraAct = `${camera}attocamera.rdf/ac19_1917-B`;
    const otherCameraAct = `${camera}attocamera.rdf/ac19_2001-BIS`;
    const iter1917 = `${senate}iterDdl/59100`;
    const cameraMember = parseMemberId('camera:300001');
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') {
        return [
          { root: uri(mixedCameraAct), first: literal('1') },
          { root: uri(otherCameraAct), first: literal('0') },
        ];
      }
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('osr:senatore ?senator')) {
        return [{ root: uri(iter1917), key: literal('S.1353'), first: literal('0') }];
      }
      if (query.includes('LCASE(STR(?signedKey))')) {
        return [{ root: uri(iter1917), key: literal('C.1917-B') }];
      }
      return [];
    });
    const activity = await countSignedBills(
      {
        requested: cameraMember,
        camera: cameraMember,
        senato: parseMemberId('senato:32600'),
        notices: [],
      },
      19,
      AbortSignal.timeout(1000),
    );
    expect(activity).toEqual({ first_signatory: 1, co_signatory: 1 });
    expect(requests.some(({ query }) => query.includes('LCASE(STR(?signedKey))'))).toBe(true);
  });

  it('reads Senate referral committee URIs from osr:organo, decodes HTML labels, and drops dead osr:commissione (#34)', async () => {
    const iter616 = `${senate}iterDdl/56846`;
    const ddl616 = `${senate}ddl/56846`;
    const ddl339 = `${senate}ddl/55708`;
    const act339 = `${camera}attocamera.rdf/ac19_339`;
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') {
        expect(query).not.toContain('osr:commissione');
        if (query.includes('SELECT DISTINCT ?root ?term'))
          return [{ root: uri(iter616), term: literal('19') }];
        if (query.includes('?orderRead ?key ?title'))
          return [
            {
              root: uri(iter616),
              phase: uri(ddl616),
              orderRead: literal('1'),
              key: literal('S.616'),
              title: literal('Disposizioni in materia di sicurezza'),
            },
            {
              root: uri(iter616),
              phase: uri(ddl339),
              orderRead: literal('2'),
              key: literal('C.339'),
              title: literal('Disposizioni in materia di sicurezza'),
            },
          ];
        if (query.includes('SELECT DISTINCT ?root ?committee ?type')) {
          expect(query).toContain('osr:organo');
          return [
            {
              root: uri(ddl616),
              committee: uri(`${senate}commissione/0-1`),
              type: literal('primaria'),
              label: literal('1&ordf; (Affari Costituzionali)'),
              sede: literal('referente'),
              date: literal('2023-04-26'),
            },
            {
              root: uri(ddl616),
              committee: uri(`${senate}commissione/0-2`),
              type: literal('consultiva'),
              label: literal('2&ordf; (Giustizia)'),
              date: literal('2023-04-26'),
            },
            {
              root: uri(ddl616),
              committee: uri(`${senate}commissione/4-40`),
              type: literal('consultiva'),
              label: literal(' Questioni regionali '),
              date: literal('2023-09-14'),
            },
            {
              root: uri(ddl616),
              committee: literal('commissione'),
              type: literal('consultiva'),
              date: literal('2023-09-15'),
            },
            {
              root: uri(ddl339),
              type: literal('primaria'),
              label: literal('2&ordf; (Giustizia)'),
              sede: literal('referente'),
              date: literal('2023-10-01'),
            },
          ];
        }
        if (query.includes('SELECT DISTINCT ?root ?member ?given')) {
          return [
            {
              root: uri(ddl616),
              member: uri(`${senate}senatore/32600`),
              given: literal('Giulia'),
              family: literal('Bongiorno'),
              role: literal('relatore'),
              date: literal('2023-05-02'),
            },
          ];
        }
        return [];
      }
      if (query.includes('SELECT DISTINCT ?root ?title'))
        return [{ root: uri(act339), title: literal('Disposizioni in materia di sicurezza') }];
      return [];
    });
    const result = expectParity(await runToolContract(getBillTool, { key: '19:S.616' }));
    expect(result).toMatchObject({
      found: true,
      phases: [
        {
          key: '19:S.616',
          rapporteurs: [
            {
              name: 'Giulia Bongiorno',
              member_id: 'senato:32600',
              role: 'relatore',
              date: '2023-05-02',
            },
          ],
          referrals: [
            {
              committee_id: `${senate}commissione/0-1`,
              committee_name: '1ª (Affari Costituzionali)',
              sede: 'referente',
              date: '2023-04-26',
            },
            {
              committee_id: `${senate}commissione/0-2`,
              committee_name: '2ª (Giustizia)',
              date: '2023-04-26',
            },
            {
              committee_id: `${senate}commissione/4-40`,
              committee_name: 'Questioni regionali',
              date: '2023-09-14',
            },
            {
              committee_name: 'consultiva',
              date: '2023-09-15',
            },
          ],
        },
        {
          key: '19:C.339',
          referrals: [
            {
              committee_name: '2ª (Giustizia)',
              sede: 'referente',
              date: '2023-10-01',
            },
          ],
        },
      ],
    });
    const senateReferrals = (result.phases as { referrals: Record<string, unknown>[] }[])[0]!
      .referrals;
    expect(senateReferrals[3]).not.toHaveProperty('committee_id');
    expect(
      (result.phases as { referrals: Record<string, unknown>[] }[])[1]!.referrals[0],
    ).not.toHaveProperty('committee_id');
    expect(requests.every(({ query }) => !query.includes('osr:commissione'))).toBe(true);
  });

  it('uses CONTAINS prefilters, root-only keyset paging without OFFSET, and caps long Senate title queries (#35)', async () => {
    const boundaryRoot = `${senate}iterDdl/11000`;
    const matchedRoot = `${senate}iterDdl/11500`;
    const accentedRoot = `${senate}iterDdl/11600`;
    const page1 = Array.from({ length: 1000 }, (_, i) => ({
      root: uri(`${senate}iterDdl/${10001 + i}`),
      title: literal(i === 999 ? 'Bilanciamento delle spese' : `Bilanciamento atto ${i}`),
    }));
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('senato');
      expect(query).not.toContain('OFFSET');
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('SELECT DISTINCT ?root ?title')) {
        if (query.includes('CONTAINS(LCASE(STR(?title)),"bilancio")')) {
          if (query.includes(`STR(?root) >= "${boundaryRoot}"`)) {
            return [
              { root: uri(boundaryRoot), title: literal('Bilanciamento delle spese') },
              { root: uri(boundaryRoot), title: literal('Legge di bilancio dello Stato') },
              { root: uri(matchedRoot), title: literal('Bilancio annuale') },
            ];
          }
          return page1;
        }
        if (query.includes('CONTAINS(LCASE(STR(?title)),"è")')) {
          return [{ root: uri(accentedRoot), title: literal('È ora di bilancio') }];
        }
        return [];
      }
      if (query.includes('AS ?date')) {
        return [
          { root: uri(accentedRoot), date: literal('1999-05-03') },
          { root: uri(matchedRoot), date: literal('1999-05-02') },
          { root: uri(boundaryRoot), date: literal('1999-05-01') },
        ];
      }
      if (query.includes('?orderRead ?key ?title')) {
        return [
          {
            root: uri(boundaryRoot),
            phase: uri(`${senate}ddl/11000`),
            orderRead: literal('1'),
            key: literal('S.1100'),
            title: literal('Legge di bilancio dello Stato'),
          },
          {
            root: uri(matchedRoot),
            phase: uri(`${senate}ddl/11500`),
            orderRead: literal('1'),
            key: literal('S.1150'),
            title: literal('Bilancio annuale'),
          },
          {
            root: uri(accentedRoot),
            phase: uri(`${senate}ddl/11600`),
            orderRead: literal('1'),
            key: literal('S.1160'),
            title: literal('È ora di bilancio'),
          },
        ].filter(({ root }) => query.includes(`iter:${root.value.split('/').at(-1)}`));
      }
      throw Error(`Unexpected query ${query}`);
    });
    const selective = expectParity(
      await runToolContract(searchBillsTool, {
        legislature: 13,
        origin: 'senato',
        query: 'bilancio bilancio',
        limit: 5,
      }),
    );
    expect(selective.items).toMatchObject([{ iter_id: matchedRoot }, { iter_id: boundaryRoot }]);
    const titleQueries = requests.filter(({ query }) =>
      query.includes('SELECT DISTINCT ?root ?title'),
    );
    expect(titleQueries).toHaveLength(2);
    expect(titleQueries[1]?.query).toContain(`STR(?root) >= "${boundaryRoot}"`);
    expect(titleQueries[1]?.query).not.toContain('Bilanciamento');

    const accented = expectParity(
      await runToolContract(searchBillsTool, {
        legislature: 13,
        origin: 'senato',
        query: 'è ora',
        limit: 5,
      }),
    );
    expect(accented.items).toMatchObject([{ iter_id: accentedRoot }]);

    const partialRoot = `${senate}iterDdl/11700`;
    const fullRoot = `${senate}iterDdl/11701`;
    const longWords = Array.from({ length: 60 }, (_, i) => `parolaMoltoLunga${i}`);
    const partialTitle = longWords.slice(10).join(' ');
    const fullTitle = longWords.join(' ');
    const longQuery = longWords.join(' ');
    const cappedRequests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('senato');
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('SELECT DISTINCT ?root ?title')) {
        return [
          { root: uri(partialRoot), title: literal(partialTitle) },
          { root: uri(fullRoot), title: literal(fullTitle) },
        ];
      }
      if (query.includes('AS ?date')) {
        return [
          { root: uri(fullRoot), date: literal('1999-05-05') },
          { root: uri(partialRoot), date: literal('1999-05-04') },
        ];
      }
      if (query.includes('?orderRead ?key ?title')) {
        return [
          {
            root: uri(partialRoot),
            phase: uri(`${senate}ddl/11700`),
            orderRead: literal('1'),
            key: literal('S.1170'),
            title: literal(partialTitle),
          },
          {
            root: uri(fullRoot),
            phase: uri(`${senate}ddl/11701`),
            orderRead: literal('1'),
            key: literal('S.1171'),
            title: literal(fullTitle),
          },
        ].filter(({ root }) => query.includes(`iter:${root.value.split('/').at(-1)}`));
      }
      throw Error(`Unexpected query ${query}`);
    });
    const capped = expectParity(
      await runToolContract(searchBillsTool, {
        legislature: 14,
        origin: 'senato',
        query: longQuery,
        limit: 5,
      }),
    );
    expect(capped.items).toMatchObject([{ iter_id: fullRoot }]);
    expect(
      cappedRequests.every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes),
    ).toBe(true);
    expect(requests.every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes)).toBe(
      true,
    );
  });

  it('fails cleanly when Senate title keyset paging does not advance (#35)', async () => {
    const stuckRoot = `${senate}iterDdl/12000`;
    const stuckPage = Array.from({ length: 1000 }, (_, i) => ({
      root: uri(stuckRoot),
      title: literal(`Stallo variante ${i}`),
    }));
    let calls = 0;
    installSparqlFixture(() => {
      if (++calls > 3)
        return new Response('Virtuoso 22023 Error SR353', {
          status: 500,
          headers: { 'content-type': 'text/plain' },
        });
      return stuckPage;
    });
    const failed = await runToolContract(searchBillsTool, {
      legislature: 13,
      origin: 'senato',
      query: 'stallo',
    });
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: {
        error: { data: { chamber: 'senato', reason: 'upstream_invalid_response' } },
      },
    });
    expect(calls).toBe(2);
  });

  it('resolves shared-phase bills to the lowest iter with multiple_senate_iters notice in get_bill and search_debates (#42)', async () => {
    const iter52019 = `${senate}iterDdl/52019`;
    const iter52731 = `${senate}iterDdl/52731`;
    const iter53104 = `${senate}iterDdl/53104`;
    const iter53107 = `${senate}iterDdl/53107`;
    const ddlShared = `${senate}ddl/58900`;
    const ddlCamera = `${senate}ddl/58901`;
    const act2197 = `${camera}attocamera.rdf/ac19_2197`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') {
        if (query.includes('SELECT DISTINCT ?root ?term') && query.includes('osr:progrIter')) {
          return [iter53107, iter53104, iter52019, iter52731].map((root) => ({
            root: uri(root),
            term: literal('19'),
          }));
        }
        if (query.includes('?orderRead ?key ?title')) {
          return [
            {
              root: uri(iter52019),
              phase: uri(`${senate}ddl/52019`),
              orderRead: literal('1'),
              key: literal('S.427'),
              title: literal('Disegno riunito'),
            },
            {
              root: uri(iter52019),
              phase: uri(ddlCamera),
              orderRead: literal('2'),
              key: literal('C.2197'),
              title: literal('Disegno riunito'),
            },
            {
              root: uri(iter52019),
              phase: uri(ddlShared),
              orderRead: literal('3'),
              key: literal('S.427-731-888-891-B'),
              title: literal('Disegno riunito'),
            },
          ];
        }
        return [];
      }
      if (query.includes('SELECT DISTINCT ?root ?title'))
        return [{ root: uri(act2197), title: literal('Disegno riunito') }];
      return [];
    });
    for (const key of ['19:S.427-731-888-891-B', '19:C.2197']) {
      const bill = expectParity(await runToolContract(getBillTool, { key }));
      expect(bill).toMatchObject({
        found: true,
        iter_id: iter52019,
      });
      const notices = bill.notices as { code: string; message: string }[];
      const notice = notices.find(({ code }) => code === 'multiple_senate_iters');
      expect(notice).toBeDefined();
      expect(Object.keys(notice!).sort()).toEqual(['code', 'message']);
      expect(notice!.message).toContain(iter52019);
      expect(notice!.message).toContain(iter52731);
      expect(notice!.message).toContain(iter53104);
      expect(notice!.message).toContain(iter53107);
    }
    const debates = expectParity(
      await runToolContract(searchDebatesTool, {
        bill_key: '19:S.427-731-888-891-B',
        chamber: 'senato',
      }),
    );
    expect(debates.notices).toContainEqual(
      expect.objectContaining({
        code: 'multiple_senate_iters',
        message: expect.stringContaining(iter52731),
      }),
    );
  });

  it('batches large Camera signatory phase lists within the Senate GET URL budget during bill search (#32)', async () => {
    const acts = Array.from({ length: 90 }, (_, i) => `${camera}attocamera.rdf/ac19_${1900 + i}-B`);
    const matchedIter = `${senate}iterDdl/60900`;
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') {
        if (query.includes('MAX(IF(?role')) {
          return acts.map((act, i) => ({ root: uri(act), first: literal(i === 0 ? '1' : '0') }));
        }
        return [];
      }
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('AS ?date')) {
        return query.includes('"c.1900-b"')
          ? [{ root: uri(matchedIter), date: literal('2025-02-01') }]
          : [];
      }
      if (query.includes('?orderRead ?key ?title')) {
        return [
          {
            root: uri(matchedIter),
            phase: uri(`${senate}ddl/60900`),
            orderRead: literal('1'),
            key: literal('C.1900-B'),
            title: literal('Proposta firmata'),
          },
        ];
      }
      return [];
    });
    const result = expectParity(
      await runToolContract(searchBillsTool, {
        legislature: 19,
        member_id: 'camera:300099',
        limit: 5,
      }),
    );
    expect(result.items).toMatchObject([{ iter_id: matchedIter, phase_keys: ['19:C.1900-b'] }]);
    const senateSearchRequests = requests.filter(
      ({ chamber, query }) => chamber === 'senato' && query.includes('AS ?date'),
    );
    expect(senateSearchRequests.length).toBeGreaterThan(1);
    expect(
      requests
        .filter(({ chamber }) => chamber === 'senato')
        .every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes),
    ).toBe(true);
  });

  it('keeps Senate bill search with all filters, long status, member or cameraPhases, and cursor within the GET URL budget (#32)', async () => {
    const iter1 = `${senate}iterDdl/60910`;
    const iter2 = `${senate}iterDdl/60909`;
    const cameraActs = Array.from(
      { length: 25 },
      (_, i) => `${camera}attocamera.rdf/ac19_${2100 + i}-quater-B`,
    );
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') {
        if (query.includes('MAX(IF(?role')) {
          return cameraActs.map((act, i) => ({
            root: uri(act),
            first: literal(i === 0 ? '1' : '0'),
          }));
        }
        return [];
      }
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
      if (query.includes('SELECT DISTINCT ?person ?target')) return [];
      if (query.includes('AS ?date')) {
        if (query.includes(iter1)) {
          return query.includes('"c.2100-quater-b"') || query.includes('senatore/32600')
            ? [{ root: uri(iter2), date: literal('2025-02-01') }]
            : [];
        }
        return query.includes('"c.2100-quater-b"') || query.includes('senatore/32600')
          ? [
              { root: uri(iter1), date: literal('2025-02-02') },
              { root: uri(iter2), date: literal('2025-02-01') },
            ]
          : [];
      }
      if (query.includes('?orderRead ?key ?title')) {
        return [
          {
            root: uri(iter1),
            phase: uri(`${senate}ddl/60910`),
            orderRead: literal('1'),
            key: literal('S.2100'),
            title: literal('Conversione in legge primo atto'),
            presented: literal('2025-02-02'),
            status: literal('In corso di esame in commissione'),
          },
          {
            root: uri(iter2),
            phase: uri(`${senate}ddl/60909`),
            orderRead: literal('1'),
            key: literal('S.2099'),
            title: literal('Conversione in legge secondo atto'),
            presented: literal('2025-02-01'),
            status: literal('In corso di esame in commissione'),
          },
        ].filter(({ root }) => query.includes(`iter:${root.value.split('/').at(-1)}`));
      }
      return [];
    });

    const baseFilters = {
      legislature: 19,
      origin: 'senato' as const,
      nature: 'conversione_di_decreto_legge' as const,
      initiative: 'parliamentary' as const,
      status: 'In corso di esame in commissione',
      date_from: '2024-01-01',
      date_to: '2026-12-31',
      limit: 1,
    };
    for (const member_id of ['senato:32600', 'camera:300199']) {
      const page1 = expectParity(
        await runToolContract(searchBillsTool, { ...baseFilters, member_id }),
      );
      expect(page1).toMatchObject({
        items: [{ iter_id: iter1 }],
        next_cursor: expect.any(String),
      });
      const page2 = expectParity(
        await runToolContract(searchBillsTool, {
          ...baseFilters,
          member_id,
          cursor: continuation(page1),
        }),
      );
      expect(page2).toMatchObject({
        items: [{ iter_id: iter2 }],
        next_cursor: null,
      });
    }
    const senateRequests = requests.filter(({ chamber }) => chamber === 'senato');
    expect(senateRequests.length).toBeGreaterThan(0);
    expect(
      senateRequests.every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes),
    ).toBe(true);
  });

  it('keeps Senate signature page-2 continuations with long Italian presenter labels within the GET URL budget (#32)', async () => {
    const iterMulti = `${senate}iterDdl/60950`;
    const ddls = Array.from({ length: 7 }, (_, i) => `${senate}ddl/${60950 + i}`);
    const longPresenter =
      "Presidente del Consiglio dei ministri (MELONI), Ministro dell'economia e delle finanze (GIORGETTI) e Ministro della giustizia (NORDIO)";
    expect(longPresenter.length).toBeGreaterThan(120);
    const sigPage1 = Array.from({ length: 500 }, (_, i) => {
      const name = i === 499 ? longPresenter : `Firmatario ${String(i).padStart(3, '0')}`;
      return {
        root: uri(ddls[0]!),
        n: literal(name),
        p: literal(i === 0 ? '1' : '0'),
        sort: literal(`${ddls[0]}||${name}||||${i === 0 ? '1' : '0'}|2026-10-01|2026-10-02`),
      };
    });
    const regional = 'Presidente della Regione Siciliana';
    const sigPage2 = [
      {
        root: uri(ddls[0]!),
        n: literal(regional),
        p: literal('0'),
        sort: literal(`${ddls[0]}||${regional}||||0|2026-10-01|2026-10-02`),
      },
    ];
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') {
        expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
        if (query.includes('SELECT DISTINCT ?root ?term'))
          return [{ root: uri(iterMulti), term: literal('19') }];
        if (query.includes('?orderRead ?key ?title')) {
          return ddls.map((ddl, i) => ({
            root: uri(iterMulti),
            phase: uri(ddl),
            orderRead: literal(String(i + 1)),
            key: literal(`S.${2200 + i}`),
            title: literal('Disegno di legge multi-fase'),
          }));
        }
        if (query.includes('osr:presentatore')) {
          if (!query.includes(`"${ddls[0]}"`)) return [];
          return query.endsWith(' OFFSET 500') ? sigPage2 : sigPage1;
        }
        return [];
      }
      return [];
    });

    const result = expectParity(await runToolContract(getBillTool, { key: '19:S.2200' }));
    const firstPhase = (result.phases as { signatories?: { name: string }[] }[])[0];
    expect(firstPhase?.signatories).toHaveLength(501);
    expect(firstPhase?.signatories?.some(({ name }) => name === longPresenter)).toBe(true);
    const senateRequests = requests.filter(({ chamber }) => chamber === 'senato');
    expect(senateRequests.some(({ query }) => query.endsWith(' OFFSET 500'))).toBe(true);
    expect(
      senateRequests.every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes),
    ).toBe(true);
  });
});
