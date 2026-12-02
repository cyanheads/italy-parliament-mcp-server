/** @fileoverview Bill search and phase hydration contracts with publisher response fixtures. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBillTool } from '@/mcp-server/tools/definitions/get-bill.tool.js';
import { searchBillsTool } from '@/mcp-server/tools/definitions/search-bills.tool.js';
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
  it('applies first-phase and latest-phase filters and hydrates only the emitted iter', async () => {
    const second = `${senate}iterDdl/60611`;
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('senato');
      if (query.includes('AS ?date')) {
        if (query.includes(`STR(?root) < "${iter}"`)) return [];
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
    expect(requests[0]?.query).toContain('?orderFirst = 1');
    expect(requests[0]?.query).toContain('?orderLater > ?orderLatest');
    expect(requests[0]?.query).toContain('osr:tipoIniziativa');
    expect(requests[0]?.query).toContain('bif:contains');
    expect(requests[0]?.query).toContain('"2026-11-01"');
    expect(requests[1]?.query).not.toContain(second);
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
      if (query.includes('SELECT DISTINCT ?root ?title'))
        return [
          { root, title: literal('Norme scolastiche (S. 77)'), published: literal('19951230') },
        ];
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
        },
      ],
      notices: expect.arrayContaining([expect.objectContaining({ code: 'legislature_coverage' })]),
    });
    expect(requests[0]?.query).toContain('LIMIT 101');
  });
});

describe('itparl_get_bill', () => {
  it('hydrates both phases, deduplicates nested texts, and pages amendment votes separately', async () => {
    const final = `${camera}votazione.rdf/vs19_801_002`;
    const amendment = `${camera}votazione.rdf/vs19_801_001`;
    const requests = installSparqlFixture((query, chamber) => {
      if (query.includes('AS ?orderDate')) {
        expect(query).toContain(chamber === 'senato' ? '2053' : '3189');
        if (chamber === 'senato') return [];
        const votes = query.includes('ocd:votazioneFinale')
          ? [final]
          : query.includes(`STR(?v) < "${final}"`)
            ? [amendment]
            : [final, amendment];
        return votes.map((vote) => ({ v: uri(vote), orderDate: literal('20261102') }));
      }
      if (query.includes('SELECT DISTINCT ?v ?property')) {
        const v = uri(query.includes(final) ? final : amendment);
        return [
          {
            v,
            property: uri(`${camera}votazioneFinale`),
            value: literal(v.value === final ? '1' : '0'),
          },
        ];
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
        if (query.includes('SELECT DISTINCT ?root ?member ?name'))
          return [{ root: uri(senatePhase), name: literal('Governo'), first: literal('1') }];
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
      if (query.includes('SELECT DISTINCT ?root ?link'))
        return [{ root: uri(house), link: uri(annex), label: literal('Testo A') }];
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
          texts: [{ kind: 'pdf', label: 'Testo A', url: annex }],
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
    expect(requests.some(({ query }) => query.includes('STR(?key) = "C.3189"'))).toBe(true);
  });

  it('reports typed recovery, rejects conflicting keys, and distinguishes missing records from publisher failure', async () => {
    const requests = installSparqlFixture((query) => {
      if (query.includes('STR(?key) = "S.804"')) return [];
      if (query.includes('STR(?key) = "S.805"')) return new Response(null, { status: 404 });
      throw Error(`Unexpected query ${query}`);
    });
    const invalid = await runToolContract(getBillTool, { key: '19:S.804', limit: 1 });
    expect(invalid).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_selector' } } },
    });
    expect(resultText(invalid)).toContain('Include all_votes or omit limit and cursor');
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
      structuredContent: { error: { data: { reason: 'upstream_unavailable' } } },
    });
    expect(resultText(failed)).toContain('senato SPARQL endpoint is unavailable');
  });
});
