/** @fileoverview Oversight-act workflows at the SPARQL transport boundary. */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchQuestionsTool } from '@/mcp-server/tools/definitions/search-questions.tool.js';
import { parseMemberId } from '@/services/parliament/identifiers.js';
import { countSignedQuestions } from '@/services/parliament/questions.js';
import { senateGetUrlLength, senateGetUrlMaxBytes } from '@/services/parliament/sparql-client.js';
import { cameraGatewayRefusals } from './camera-gateway-guard.js';
import {
  camera,
  continuation,
  expectParity,
  installSparqlFixture,
  literal,
  resultText,
  senate,
  uri,
  withStalledSparql,
} from './parliament-contract-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['Missing act', undefined],
  ['Literal act', literal(`${senate}sindacatoispettivo/15432`)],
  ['Wrong chamber act', uri(`${camera}aic.rdf/aic2_04949_19`)],
] as const)(
  'keeps type coverage unknown for a malformed positive probe (%s)',
  async (type, act) => {
    const row: Record<string, ReturnType<typeof uri>> = act ? { act } : {};
    installSparqlFixture((query, chamber) =>
      query.includes('SELECT ?act ') && chamber === 'senato' ? [row] : [],
    );
    const data = expectParity(
      await runToolContract(searchQuestionsTool, {
        legislature: 19,
        type,
        date_from: '2026-11-19',
      }),
    );
    expect(data).toMatchObject({
      items: [],
      next_cursor: null,
      notices: [{ code: 'empty_results', reference_topic: 'question_types' }],
    });
  },
);

it('bounds both optional question probes concurrently and preserves the empty page', async () => {
  await withStalledSparql(
    (query) => query.includes('SELECT ?act '),
    2,
    async (started, expire) => {
      const pending = runToolContract(searchQuestionsTool, {
        legislature: 18,
        type: 'Stalled coverage',
      });
      const deadlines = await started;
      expire();
      expect(expectParity(await pending)).toMatchObject({
        items: [],
        next_cursor: null,
        notices: [{ code: 'empty_results', reference_topic: 'question_types' }],
      });
      expect(deadlines).toEqual([2000, 2000]);
    },
  );
});

it('propagates caller cancellation during optional question coverage', async () => {
  const controller = new AbortController();
  await withStalledSparql(
    (query) => query.includes('SELECT ?act '),
    2,
    async (started) => {
      const pending = runToolContract(
        searchQuestionsTool,
        { legislature: 18, type: 'Cancelled coverage' },
        { context: { signal: controller.signal } },
      );
      await started;
      controller.abort();
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
      expect(resultText(result)).toContain('cancelled');
    },
  );
});

it('treats blank Camera-only text as unset and preserves a continuation with omitted filters', async () => {
  const act = (id: string) => uri(`${camera}aic.rdf/${id}`);
  const ids = ['aic2_04842_18', 'aic2_04841_18'];
  installSparqlFixture((query) => {
    if (!query.includes('SELECT DISTINCT ?act ?number')) return [];
    expect(query).not.toContain('ocd:destinatario');
    const remaining = query.includes('?actKey<') ? ids.slice(1) : ids;
    return remaining.map((id) => ({
      act: act(id),
      number: literal(id),
      kind: literal('INTERPELLANZA'),
      term: uri(`${camera}legislatura.rdf/repubblica_18`),
      day: literal('20220101'),
    }));
  });
  const input = { chamber: 'camera', legislature: 18, limit: 1 } as const;
  const first = expectParity(
    await runToolContract(searchQuestionsTool, { ...input, addressee: ' ' }),
  );
  const next = expectParity(
    await runToolContract(searchQuestionsTool, { ...input, cursor: continuation(first) }),
  );
  expect(first).toMatchObject({ items: [{ key: 'camera:aic2_04842_18' }] });
  expect(next).toMatchObject({
    items: [{ key: 'camera:aic2_04841_18' }],
    notices: [],
    next_cursor: null,
  });
});

it('reports ignored question filters without interpreting a blank addressee as Camera-only', async () => {
  installSparqlFixture(() => []);
  const result = await runToolContract(searchQuestionsTool, {
    legislature: 19,
    date_from: '2026-12-02',
    type: '',
    addressee: '   ',
    member_id: ' ',
  });
  const data = expectParity(result);
  expect(data).toMatchObject({
    items: [],
    sources: [{ chamber: 'camera' }, { chamber: 'senato' }],
    notices: [
      { code: 'empty_results' },
      {
        code: 'blank_filter_ignored',
        message: expect.stringMatching(/addressee.*member_id.*type/u),
      },
    ],
  });
  const invalid = await runToolContract(searchQuestionsTool, { date_from: ' ' });
  expect(invalid.isError).toBe(true);
  expect(resultText(invalid)).toContain('date_from');
});

it.each(['INTERPELLANZA', 'Interpellanza', 'interpellanza'])(
  'finds both published spellings across pages with type %s',
  async (type) => {
    installSparqlFixture((query, chamber) => {
      const cameraAct = chamber === 'camera';
      const kind = cameraAct ? 'INTERPELLANZA' : 'Interpellanza';
      if (query.includes('SELECT ?act ')) return [{ act: uri(`${camera}aic.rdf/aic2_19100_17`) }];
      if (!query.includes('SELECT DISTINCT ?act ?number')) return [];
      const matches =
        query.includes('LCASE(STR(?kind))="interpellanza"') ||
        query.includes(`FILTER(STR(?kind)="${kind}")`);
      if (!matches || (cameraAct && query.includes('?actKey<'))) return [];
      return [
        {
          act: uri(
            cameraAct ? `${camera}aic.rdf/aic2_19100_17` : `${senate}sindacatoispettivo/17100`,
          ),
          number: literal('2/19100'),
          kind: literal(kind),
          term: cameraAct ? uri(`${camera}legislatura.rdf/repubblica_17`) : literal('17'),
          day: literal(cameraAct ? '20171102' : '2017-11-01'),
        },
      ];
    });
    const input = { legislature: 17, type, limit: 1 };
    const first = expectParity(await runToolContract(searchQuestionsTool, input));
    expect(first).toMatchObject({
      items: [{ chamber: 'camera', type: 'INTERPELLANZA' }],
      notices: [],
    });
    const next = expectParity(
      await runToolContract(searchQuestionsTool, { ...input, cursor: continuation(first) }),
    );
    expect(next).toMatchObject({
      items: [{ chamber: 'senato', type: 'Interpellanza' }],
      sources: [{ chamber: 'camera' }, { chamber: 'senato' }],
      notices: [],
      next_cursor: null,
    });
  },
);

it.each([
  ['risoluzione conclusiva', 19, false, false, true],
  ['mozione', 18, true, false, false],
  ['tipo inesistente', 17, false, false, false],
  ['risoluzione in commissione', 16, false, true, false],
  ['ordine del giorno', undefined, false, false, false],
] as const)(
  'reports only verified type coverage for %s in legislature %s',
  async (type, legislature, senateHasType, senateUnavailable, announcesCoverage) => {
    const requests = installSparqlFixture((query, chamber) => {
      if (!query.includes('SELECT ?act ')) return [];
      expect(query).toContain(`LCASE(STR(?kind))="${type}"`);
      expect(query).not.toContain('STR(?day)>=');
      expect(query).not.toContain('?number');
      if (chamber === 'senato') {
        expect(query).toContain(`FILTER(?term=${legislature})`);
        if (senateUnavailable) return new Response('', { status: 429 });
        return senateHasType ? [{ act: uri(`${senate}sindacatoispettivo/15432`) }] : [];
      }
      expect(query).toContain(`legislatura.rdf/repubblica_${legislature}`);
      return type === 'tipo inesistente' ? [] : [{ act: uri(`${camera}aic.rdf/aic2_04949_19`) }];
    });
    const data = expectParity(
      await runToolContract(searchQuestionsTool, { type, legislature, date_from: '2026-12-01' }),
    );
    expect(data).toMatchObject({
      items: [],
      next_cursor: null,
      sources: [{ chamber: 'camera' }, { chamber: 'senato' }],
      notices: [
        ...(announcesCoverage
          ? [
              {
                code: 'question_coverage',
                message: expect.stringMatching(/Senate.*risoluzione conclusiva/u),
              },
            ]
          : []),
        { code: 'empty_results' },
      ],
    });
    expect(requests.filter(({ query }) => query.includes('SELECT ?act '))).toHaveLength(
      legislature === undefined ? 0 : 2,
    );
  },
);

it('binds only the Camera roots being hydrated at the cap and on continuation', async () => {
  const ids = Array.from({ length: 103 }, (_, index) => `aic2_${1103 - index}_19`);
  const act = (id: string) => `${camera}aic.rdf/${id}`;
  const hydratedByQuery = new Map<string, string[]>();
  installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('camera');
    if (query.includes('SELECT DISTINCT ?act ?number')) {
      expect(query).toContain('LIMIT 101');
      const selected = query.includes(`?actKey<"${act('aic2_1004_19')}"`)
        ? ids.slice(100)
        : ids.slice(0, 101);
      return selected.map((id) => ({
        act: uri(act(id)),
        number: literal(id),
        kind: literal('INTERPELLANZA'),
        term: uri(`${camera}legislatura.rdf/repubblica_19`),
        day: literal('20261022'),
      }));
    }
    const selection = /VALUES \?act \{ ([^}]+) \}/u.exec(query)?.[1];
    expect(selection, query).toBeDefined();
    const selected = (selection ?? '').split(' ');
    const projection = /SELECT DISTINCT (.+?) WHERE/u.exec(query)?.[1] ?? '';
    hydratedByQuery.set(projection, [...(hydratedByQuery.get(projection) ?? []), ...selected]);
    if (projection === '?act ?title ?done ?relation ?reference ?creator') {
      expect(query).toContain(
        '{ ?act dc:title ?title } UNION { ?act ocd:concluso ?done } UNION { ?act dc:relation ?relation } UNION { ?act dcterms:isReferencedBy ?reference } UNION { ?act dc:creator ?creator }',
      );
      return ids
        .filter((id) => selected.includes(`<${act(id)}>`))
        .map((id) => ({
          act: uri(act(id)),
          title: literal(`Titolo ${id}`),
          relation: uri('http://documenti.camera.it/published act.pdf'),
          reference: uri('http://documenti.camera.it/published%20act.pdf'),
        }));
    }
    if (projection === '?act ?p ?person ?first ?last') {
      expect(query).toContain('VALUES ?p { ocd:primo_firmatario ocd:altro_firmatario }');
      return [];
    }
    expect(projection).toBe('?act ?office ?name');
    return [];
  });
  const input = { chamber: 'camera', legislature: 19, limit: 100 } as const;
  const first = expectParity(await runToolContract(searchQuestionsTool, input));
  const next = expectParity(
    await runToolContract(searchQuestionsTool, { ...input, cursor: continuation(first) }),
  );
  for (const [page, expected] of [
    [first, ids.slice(0, 100)],
    [next, ids.slice(100)],
  ] as const) {
    expect(
      searchQuestionsTool.output.parse(page).items.map(({ key, title }) => [key, title]),
    ).toEqual(expected.map((id) => [`camera:${id}`, `Titolo ${id}`]));
    expect(searchQuestionsTool.output.parse(page).items[0]?.texts).toEqual([
      { url: 'http://documenti.camera.it/published%20act.pdf' },
    ]);
  }
  expect(hydratedByQuery.size).toBe(3);
  for (const selected of hydratedByQuery.values()) {
    expect(selected).toEqual(ids.map((id) => `<${act(id)}>`));
  }
  expect(next.next_cursor).toBeNull();
});

it('reports incomplete Camera details when the publisher row ceiling is reached', async () => {
  const act = uri(`${camera}aic.rdf/aic2_01555_19`);
  installSparqlFixture((query) => {
    if (query.includes('SELECT DISTINCT ?act ?number'))
      return [
        {
          act,
          number: literal('2/01555'),
          kind: literal('INTERPELLANZA'),
          term: uri(`${camera}legislatura.rdf/repubblica_19`),
        },
      ];
    if (query.includes('SELECT DISTINCT ?act ?p ?person'))
      return Array.from({ length: 10_000 }, (_, id) => ({
        act,
        p: uri(`${camera}altro_firmatario`),
        person: uri(`${camera}deputato.rdf/d${id}_19`),
      }));
    return [];
  });
  const result = await runToolContract(searchQuestionsTool, { chamber: 'camera', legislature: 19 });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'upstream_invalid_response' } },
  });
  expect(resultText(result)).toContain('10,000-row ceiling');
});

it('hydrates a full Senate page and continues through the equal-date tail', async () => {
  const ids = Array.from({ length: 103 }, (_, index) => String(193103 - index));
  const act = (id: string) => `${senate}sindacatoispettivo/${id}`;
  const link = 'https://www.senato.it/atto';
  const hydrated = new Set<string>();
  installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (query.includes('SELECT DISTINCT ?act ?number')) {
      expect(query).toContain('LIMIT 101');
      const selected = query.includes(`STR(?act)<"${act('193004')}"`)
        ? ids.slice(100)
        : ids.slice(0, 101);
      return selected.map((id) => ({
        act: uri(act(id)),
        number: literal(`4-${id}`),
        kind: literal('Interrogazione'),
        term: literal('19'),
        day: literal('2026-09-09'),
      }));
    }
    const params = new URLSearchParams({ query, format: 'application/sparql-results+json' });
    if (Buffer.byteLength(`https://dati.senato.it/sparql?${params}`) > 1900)
      return new Response('', { status: 414 });
    return ids
      .filter((id) => query.includes(`<${act(id)}>`))
      .flatMap<Record<string, ReturnType<typeof uri>>>((id) => {
        if (query.includes('SELECT DISTINCT ?act ?sig')) {
          const prefix = `${senate}iniziativa/INIZ-SINDISP-${id}-`;
          return [
            {
              act: uri(act(id)),
              sig: uri(`${prefix}1`),
              person: uri(`${senate}senatore/4512`),
              name: literal('Ada Rossi'),
            },
            {
              act: uri(act(id)),
              sig: uri(`${prefix}2`),
              person: uri(`${senate}senatore/4522`),
              name: literal('Luca Bianchi'),
            },
          ];
        }
        hydrated.add(id);
        return [
          {
            act: uri(act(id)),
            p: uri('http://www.w3.org/2000/01/rdf-schema#label'),
            value: literal(`Titolo ${id}`),
          },
          { act: uri(act(id)), p: uri(`${senate}osr/URLTesto`), value: uri(link) },
        ];
      });
  });
  const input = { chamber: 'senato', legislature: 19, limit: 100 } as const;
  const first = expectParity(await runToolContract(searchQuestionsTool, input));
  expect(hydrated).toEqual(new Set(ids.slice(0, 100)));
  const next = expectParity(
    await runToolContract(searchQuestionsTool, { ...input, cursor: continuation(first) }),
  );
  for (const [page, expected] of [
    [first, ids.slice(0, 100)],
    [next, ids.slice(100)],
  ] as const) {
    const output = searchQuestionsTool.output.parse(page);
    expect(output.items.map((item) => item.key)).toEqual(expected.map((id) => `senato:${id}`));
    expect(output.items.every((item) => item.co_signer_count === 1)).toBe(true);
    expect(output.items.at(-1)).toMatchObject({
      title: `Titolo ${expected.at(-1)}`,
      first_signatory: { name: 'Ada Rossi', member_id: 'senato:4512' },
      texts: [{ url: link }],
    });
    expect(output.sources.map(({ chamber }) => chamber)).toEqual(['senato']);
  }
  expect(next.next_cursor).toBeNull();
});

it('finds acts by a co-signer, returns the first signer, and continues past an equal date', async () => {
  const recent = `${camera}aic.rdf/aic2_00998_19`;
  const older = `${camera}aic.rdf/aic2_00997_19`;
  const date = '20261022';
  const type = 'INTERPELLANZA';
  const link = 'https://aic.camera.it/aic/scheda.html?numero=2-00998&ramo=C';
  const reference = 'https://aic.camera.it/aic/testo.html?numero=2-00998&ramo=C';
  const root = (id: string, suffix: string) => ({
    act: uri(id),
    day: literal(date),
    number: literal(`2/${suffix}`),
    kind: literal(type),
    term: uri(`${camera}legislatura.rdf/repubblica_19`),
  });
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('camera');
    if (query.includes('SELECT DISTINCT ?act ?number')) {
      expect(query).toContain('ocd:primo_firmatario|ocd:altro_firmatario');
      expect(query).toContain('deputato.rdf/d302021_');
      expect(query).toContain('FILTER(STR(?done)="0")');
      if (query.includes(`?actKey<"${older}"`)) return [];
      if (query.includes(`?actKey<"${recent}"`)) return [root(older, '00997')];
      return [root(recent, '00998'), root(older, '00997')];
    }
    const ids = [recent, older].filter((id) => query.includes(`<${id}>`));
    if (query.includes('SELECT DISTINCT ?act ?title ?done ?relation ?reference ?creator'))
      return ids.flatMap((id) => {
        const act = uri(id);
        return [
          { act, title: literal('Trasporto pubblico locale') },
          { act, relation: uri(link) },
          { act, reference: uri(link) },
          { act, reference: uri(reference) },
          { act, creator: literal('Ada Rossi (Gruppo misto)') },
          { act, done: literal('0') },
        ];
      });
    if (query.includes('SELECT DISTINCT ?act ?p ?person'))
      return ids.flatMap((id) => [
        {
          act: uri(id),
          p: uri(`${camera}primo_firmatario`),
          person: uri(`${camera}deputato.rdf/d301558_19`),
          first: literal('Ada'),
          last: literal('Rossi'),
        },
        {
          act: uri(id),
          p: uri(`${camera}altro_firmatario`),
          person: uri(`${camera}deputato.rdf/d302021_19`),
        },
        {
          act: uri(id),
          p: uri(`${camera}altro_firmatario`),
          person: uri(`${camera}deputato.rdf/d303012_19`),
        },
      ]);
    if (query.includes('SELECT DISTINCT ?act ?office'))
      return ids.map((id) => ({
        act: uri(id),
        office: uri(`${camera}organoGoverno.rdf/og19_1`),
        name: literal('Ministero dei trasporti'),
      }));
    throw new Error(`Unexpected question request ${query}`);
  });
  const input = { legislature: 19, limit: 1, type, member_id: 'camera:302021', concluded: false };
  const first = await runToolContract(searchQuestionsTool, input);
  expect(expectParity(first)).toMatchObject({
    items: [
      {
        key: 'camera:aic2_00998_19',
        type,
        number: '2/00998',
        date: '2026-10-22',
        first_signatory: {
          member_id: 'camera:301558',
          name: 'Ada Rossi',
          published_group: 'Gruppo misto',
        },
        co_signer_count: 2,
        concluded: false,
        title: 'Trasporto pubblico locale',
        addressees: [{ key: 'camera:og19_1', name: 'Ministero dei trasporti' }],
        texts: [{ url: link }, { url: reference }],
      },
    ],
    next_cursor: expect.any(String),
    notices: [{ code: 'question_coverage', reference_topic: 'question_types' }],
  });
  expect(resultText(first)).toContain(`](<${link}>)`);
  const cursor = searchQuestionsTool.output.parse(first.structuredContent).next_cursor ?? undefined;
  const next = await runToolContract(searchQuestionsTool, { ...input, cursor });
  expect(expectParity(next)).toMatchObject({
    items: [{ key: 'camera:aic2_00997_19' }],
    next_cursor: null,
  });
  const readCount = requests.length;
  const invalid = await runToolContract(searchQuestionsTool, { ...input, type: 'MOZIONE', cursor });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_cursor' } },
  });
  expect(resultText(invalid)).toContain('next_cursor');
  expect(requests).toHaveLength(readCount);
});

it('names the legislature floor and the member and Camera-only filter exclusions', async () => {
  const requests = installSparqlFixture((query) => {
    expect(query).toContain('deputato.rdf/dr4189_');
    return [];
  });
  for (const [chamber, legislature, first] of [
    ['camera', 6, 7],
    ['senato', 12, 13],
  ] as const) {
    const result = await runToolContract(searchQuestionsTool, { chamber, legislature });
    expect(expectParity(result)).toMatchObject({
      items: [],
      sources: [],
      notices: expect.arrayContaining([
        {
          code: 'question_coverage',
          reference_topic: 'question_types',
          message: expect.stringContaining(`legislature ${first}`),
        },
      ]),
    });
  }
  expect(requests).toHaveLength(0);
  const result = await runToolContract(searchQuestionsTool, {
    chamber: 'both',
    member_id: 'camera:pr4189',
    addressee: 'difesa',
    concluded: false,
  });
  expect(expectParity(result)).toMatchObject({
    items: [],
    sources: [expect.objectContaining({ chamber: 'camera' })],
  });
  for (const field of ['member_id', 'addressee', 'concluded']) {
    expect(resultText(result)).toContain(field);
  }
  expect(requests).toHaveLength(1);
});

it('distinguishes an empty capped search from a conflicting selector and source failure', async () => {
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'senato')
      return new Response('', { status: 429, headers: { 'Retry-After': '42' } });
    expect(query).toContain('LIMIT 101');
    return [];
  });
  const empty = await runToolContract(searchQuestionsTool, {
    chamber: 'camera',
    legislature: 15,
    limit: 101,
  });
  expect(expectParity(empty)).toMatchObject({
    items: [],
    limit_applied: 100,
    next_cursor: null,
    notices: [
      { code: 'limit_clamped' },
      { code: 'empty_results', reference_topic: 'question_types' },
    ],
  });
  const invalid = await runToolContract(searchQuestionsTool, {
    chamber: 'senato',
    concluded: false,
  });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_selector' } },
  });
  expect(resultText(invalid)).toContain('question_types');
  expect(requests).toHaveLength(1);
  const unavailable = await runToolContract(searchQuestionsTool, {
    chamber: 'senato',
    legislature: 19,
  });
  expect(unavailable.structuredContent).toMatchObject({
    error: { data: { reason: 'upstream_rate_limited' } },
  });
  expect(resultText(unavailable)).toContain('senato');
});

it('hydrates published Senate initiatives independently of their row order', async () => {
  const act = uri(`${senate}sindacatoispettivo/143316`);
  const signer = uri(`${senate}senatore/4512`);
  const text = 'https://www.senato.it/japp/bgt/showdoc/19/Sindisp/0/143316/index.html';
  installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (query.includes('SELECT DISTINCT ?act ?number')) {
      expect(query).toContain(`?signature osr:senatore <${signer.value}>`);
      return [
        { act, number: literal('4-03821'), kind: literal('Interrogazione'), term: literal('19') },
      ];
    }
    if (query.includes('SELECT DISTINCT ?act ?p ?value'))
      return [
        { act, p: uri(`${senate}osr/URLTesto`), value: uri(text) },
        { act, p: uri(`${senate}osr/esito`), value: literal('Risposta scritta') },
      ];
    if (query.includes('SELECT DISTINCT ?act ?sig ?person ?name'))
      return [
        { act, sig: uri(`${senate}iniziativa/INIZ-SINDISP-143316-2`), person: signer },
        {
          act,
          sig: uri(`${senate}iniziativa/INIZ-SINDISP-143316-1`),
          name: literal('Serena Neri'),
        },
      ];
    throw new Error(`Unexpected Senate question request ${query}`);
  });
  const result = await runToolContract(searchQuestionsTool, {
    chamber: 'senato',
    legislature: 19,
    member_id: 'senato:4512',
  });
  expect(expectParity(result)).toMatchObject({
    legislature_applied: 19,
    items: [
      {
        key: 'senato:143316',
        number: '4-03821',
        first_signatory: { name: 'Serena Neri' },
        co_signer_count: 1,
        outcome: 'Risposta scritta',
        texts: [{ url: text }],
      },
    ],
    next_cursor: null,
  });
  expect(result.structuredContent).not.toHaveProperty('items.0.date');
  expect(result.structuredContent).not.toHaveProperty('items.0.first_signatory.member_id');
});

it.each([false, true])(
  'hydrates the winning roots and backfills only when hydration fails (failure %s)',
  async (failure) => {
    const root = failure ? `${camera}aic.rdf/aic2_01002_19` : `${camera}aic.rdf/aic2_01001_19`;
    const lookahead = `${camera}aic.rdf/aic2_01000_19`;
    const fallback = `${senate}sindacatoispettivo/143999`;
    const date = failure ? '20260802' : '20260801';
    const requests = installSparqlFixture((query, chamber) => {
      if (query.includes('SELECT DISTINCT ?act ?number')) {
        expect(query).toContain('LIMIT 2');
        if (chamber === 'senato')
          return [
            {
              act: uri(fallback),
              number: literal('4-03999'),
              kind: literal('Interrogazione'),
              term: literal('19'),
              day: literal('2026-07-22'),
            },
          ];
        return [root, lookahead].map((id, index) => ({
          act: uri(id),
          number: literal(index === 0 ? '2/01001' : '2/01000'),
          kind: literal('INTERPELLANZA'),
          term: uri(`${camera}legislatura.rdf/repubblica_19`),
          day: literal(index === 0 ? date : '20260731'),
        }));
      }
      if (chamber === 'camera' && (failure || query.includes(`<${lookahead}>`)))
        return new Response('', { status: 429 });
      if (chamber === 'senato' && !failure) return new Response('', { status: 429 });
      return [];
    });
    const result = await runToolContract(searchQuestionsTool, {
      legislature: 19,
      date_from: failure ? '2026-07-02' : '2026-07-01',
      limit: 1,
    });
    const data = expectParity(result);
    expect(data).toMatchObject({
      items: [{ key: failure ? 'senato:143999' : 'camera:aic2_01001_19' }],
      next_cursor: failure ? null : expect.any(String),
      notices: failure
        ? [{ code: 'partial_source_coverage', chamber: 'camera', reason: 'upstream_rate_limited' }]
        : [],
      sources: failure ? [{ chamber: 'senato' }] : [{ chamber: 'camera' }, { chamber: 'senato' }],
    });
    const details = requests.filter(({ query }) => !query.includes('SELECT DISTINCT ?act ?number'));
    expect(details.every(({ query }) => !query.includes(`<${lookahead}>`))).toBe(true);
    expect(details.some(({ chamber }) => chamber === 'senato')).toBe(failure);
  },
);

it('batches long Senate oversight-act IDs within the 1,900-byte GET URL budget', async () => {
  const ids = Array.from(
    { length: 12 },
    (_, index) =>
      `sindacato_ispettivo_legislatura_19_commissione_permanente_atto_numero_000000000000000000000000${99 - index}`,
  );
  const act = (id: string) => `${senate}sindacatoispettivo/${id}`;
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
    if (query.includes('SELECT DISTINCT ?act ?number')) {
      return ids.map((id) => ({
        act: uri(act(id)),
        number: literal(`4-${id.slice(-2)}`),
        kind: literal('Interrogazione'),
        term: literal('19'),
        day: literal('2026-09-09'),
      }));
    }
    return ids
      .filter((id) => query.includes(`<${act(id)}>`))
      .map((id) =>
        query.includes('SELECT DISTINCT ?act ?sig')
          ? {
              act: uri(act(id)),
              sig: uri(`${senate}iniziativa/INIZ-SINDISP-${id}-1`),
              person: uri(`${senate}senatore/4512`),
              name: literal('Ada Rossi'),
            }
          : {
              act: uri(act(id)),
              p: uri('http://www.w3.org/2000/01/rdf-schema#label'),
              value: literal(`Titolo ${id.slice(-2)}`),
            },
      );
  });
  const result = expectParity(
    await runToolContract(searchQuestionsTool, { chamber: 'senato', legislature: 19, limit: 12 }),
  );
  expect(result.items).toHaveLength(12);
  const signerCalls = requests.filter(({ query }) => query.includes('SELECT DISTINCT ?act ?sig'));
  expect(signerCalls.length).toBeGreaterThanOrEqual(2);
});

it('characterizes countSignedQuestions without any printed-number filter', async () => {
  const requests = installSparqlFixture((query, chamber) => {
    expect(query).not.toContain('STR(?number)=');
    if (chamber === 'camera') {
      expect(cameraGatewayRefusals(query)).toEqual([]);
      expect(query).toContain('SUM(1)');
      return [{ term: uri(`${camera}legislatura.rdf/repubblica_18`), count: literal('3') }];
    }
    expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
    expect(query).toContain('COUNT(DISTINCT ?act)');
    return [{ count: literal('2') }];
  });
  const cameraMember = parseMemberId('camera:309901');
  const senateMember = parseMemberId('senato:39901');
  const total = await countSignedQuestions(
    {
      requested: cameraMember,
      camera: cameraMember,
      senato: senateMember,
      notices: [],
    },
    18,
    new AbortController().signal,
  );
  expect(total).toBe(5);
  expect(requests).toHaveLength(2);
});

it('filters oversight acts by exact printed number on Camera, Senate, and both chambers', async () => {
  const cameraAct = `${camera}aic.rdf/aic2_19100_19`;
  const senateAct = `${senate}sindacatoispettivo/193821`;
  const cameraLink = 'https://aic.camera.it/aic/scheda.html?numero=2-19100&ramo=C';
  const senateLink = 'https://www.senato.it/japp/bgt/showdoc/19/Sindisp/0/193821/index.html';
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'camera') expect(cameraGatewayRefusals(query)).toEqual([]);
    else expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);

    if (query.includes('SELECT DISTINCT ?act ?number')) {
      if (chamber === 'camera' && query.includes('FILTER(STR(?number)="2/19100")')) {
        return [
          {
            act: uri(cameraAct),
            number: literal('2/19100'),
            kind: literal('INTERPELLANZA'),
            term: uri(`${camera}legislatura.rdf/repubblica_19`),
            day: literal('20260615'),
          },
        ];
      }
      if (chamber === 'senato' && query.includes('FILTER(STR(?number)="4-03821")')) {
        return [
          {
            act: uri(senateAct),
            number: literal('4-03821'),
            kind: literal('Interrogazione'),
            term: literal('19'),
            day: literal('2026-06-14'),
          },
        ];
      }
      return [];
    }
    if (chamber === 'camera' && query.includes(`<${cameraAct}>`)) {
      if (query.includes('SELECT DISTINCT ?act ?title'))
        return [
          { act: uri(cameraAct), title: literal('Infrastrutture ferroviarie') },
          { act: uri(cameraAct), relation: uri(cameraLink) },
          { act: uri(cameraAct), done: literal('1') },
          { act: uri(cameraAct), creator: literal('Elena Conti (Gruppo A)') },
        ];
      if (query.includes('SELECT DISTINCT ?act ?p ?person'))
        return [
          {
            act: uri(cameraAct),
            p: uri(`${camera}primo_firmatario`),
            person: uri(`${camera}deputato.rdf/d301558_19`),
            first: literal('Elena'),
            last: literal('Conti'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?act ?office'))
        return [
          {
            act: uri(cameraAct),
            office: uri(`${camera}organoGoverno.rdf/og19_2`),
            name: literal('Ministero delle infrastrutture'),
          },
        ];
    }
    if (chamber === 'senato' && query.includes(`<${senateAct}>`)) {
      if (query.includes('SELECT DISTINCT ?act ?p ?value'))
        return [
          {
            act: uri(senateAct),
            p: uri('http://www.w3.org/2000/01/rdf-schema#label'),
            value: literal('Tutela costiera'),
          },
          { act: uri(senateAct), p: uri(`${senate}osr/esito`), value: literal('Risposta scritta') },
          { act: uri(senateAct), p: uri(`${senate}osr/URLTesto`), value: uri(senateLink) },
        ];
      if (query.includes('SELECT DISTINCT ?act ?sig'))
        return [
          {
            act: uri(senateAct),
            sig: uri(`${senate}iniziativa/INIZ-SINDISP-193821-1`),
            person: uri(`${senate}senatore/32600`),
            name: literal('Marco Verdi'),
          },
        ];
    }
    return [];
  });

  // Camera exact match with surrounding whitespace trimmed
  const camResult = await runToolContract(searchQuestionsTool, {
    chamber: 'camera',
    legislature: 19,
    number: '  2/19100  ',
  });
  expect(expectParity(camResult)).toMatchObject({
    legislature_applied: 19,
    items: [
      {
        key: 'camera:aic2_19100_19',
        chamber: 'camera',
        number: '2/19100',
        type: 'INTERPELLANZA',
        date: '2026-06-15',
        title: 'Infrastrutture ferroviarie',
        concluded: true,
        first_signatory: {
          member_id: 'camera:301558',
          name: 'Elena Conti',
          published_group: 'Gruppo A',
        },
        co_signer_count: 0,
        addressees: [{ key: 'camera:og19_2', name: 'Ministero delle infrastrutture' }],
        texts: [{ url: cameraLink }],
      },
    ],
    next_cursor: null,
    notices: [],
    sources: [{ chamber: 'camera' }],
  });
  expect(requests).toHaveLength(4);

  // Senate exact match
  const senResult = await runToolContract(searchQuestionsTool, {
    chamber: 'senato',
    legislature: 19,
    number: '4-03821',
  });
  expect(expectParity(senResult)).toMatchObject({
    legislature_applied: 19,
    items: [
      {
        key: 'senato:193821',
        chamber: 'senato',
        number: '4-03821',
        type: 'Interrogazione',
        date: '2026-06-14',
        title: 'Tutela costiera',
        outcome: 'Risposta scritta',
        first_signatory: { member_id: 'senato:32600', name: 'Marco Verdi' },
        co_signer_count: 0,
        texts: [{ url: senateLink }],
      },
    ],
    next_cursor: null,
    notices: [],
    sources: [{ chamber: 'senato' }],
  });
  expect(requests).toHaveLength(7);

  // Both chambers: queries both with no chamber-exclusion notice and lists both in sources
  const bothResult = await runToolContract(searchQuestionsTool, {
    chamber: 'both',
    legislature: 19,
    number: '4-03821',
  });
  expect(expectParity(bothResult)).toMatchObject({
    legislature_applied: 19,
    items: [{ key: 'senato:193821', chamber: 'senato', number: '4-03821' }],
    next_cursor: null,
    notices: [],
    sources: [{ chamber: 'camera' }, { chamber: 'senato' }],
  });
  const cameraBothRoots = requests.filter(
    ({ chamber, query }) =>
      chamber === 'camera' &&
      query.includes('SELECT DISTINCT ?act ?number') &&
      query.includes('FILTER(STR(?number) IN ("4-03821", "4/03821"))'),
  );
  expect(cameraBothRoots).toHaveLength(1);
});

describe('printed hyphen form of a Camera act number (#62)', () => {
  const act = (chamber: 'camera' | 'senato', id: string, number: string) => ({
    act: uri(chamber === 'camera' ? `${camera}aic.rdf/${id}` : `${senate}sindacatoispettivo/${id}`),
    number: literal(number),
    kind: literal('Interrogazione'),
    term: chamber === 'camera' ? uri(`${camera}legislatura.rdf/repubblica_19`) : literal('19'),
    day: literal(chamber === 'camera' ? '20260615' : '2026-06-14'),
  });
  /** Each chamber matches `number` on its published spelling, character for character. */
  const published = {
    camera: [
      act('camera', 'aic2_62001_19', '2/62001'),
      act('camera', 'aic4_62821_19', '4/62821'),
      act('camera', 'aic9_01038A_19', '9/01038-A/001'),
      act('camera', 'aic2_62301_19', '2-62301'),
    ],
    senato: [act('senato', '1962821', '4-62821')],
  };
  function install() {
    const sent: string[] = [];
    installSparqlFixture((query, chamber) => {
      const filter = /FILTER\(STR\(\?number\)(?:=| IN )\(?("[^)]*")\)/u.exec(query)?.[1];
      if (filter === undefined) return [];
      if (chamber === 'camera') expect(cameraGatewayRefusals(query)).toEqual([]);
      const numbers = [...filter.matchAll(/"([^"]*)"/gu)].map(([, number]) => number);
      sent.push(`${chamber} ${numbers.join(' ')}`);
      return published[chamber].filter((row) => numbers.includes(row.number.value));
    });
    return sent;
  }
  const found = async (input: Record<string, unknown>) =>
    (
      expectParity(await runToolContract(searchQuestionsTool, { legislature: 19, ...input }))
        .items as { chamber: string; number: string }[]
    ).map(({ chamber, number }) => `${chamber} ${number}`);

  it.each([
    {
      chamber: 'camera',
      number: '2-62001',
      sent: ['camera 2-62001 2/62001'],
      items: ['camera 2/62001'],
    },
    {
      // An act published with the hyphen itself is still found as typed.
      chamber: 'camera',
      number: '2-62301',
      sent: ['camera 2-62301 2/62301'],
      items: ['camera 2-62301'],
    },
    {
      // An agenda motion's number carries a hyphen of its own.
      chamber: 'camera',
      number: '9/01038-A/001',
      sent: ['camera 9/01038-A/001'],
      items: ['camera 9/01038-A/001'],
    },
    { chamber: 'camera', number: '9-01038-A/001', sent: ['camera 9-01038-A/001'], items: [] },
    { chamber: 'camera', number: '12-62001', sent: ['camera 12-62001'], items: [] },
    { chamber: 'camera', number: '2-', sent: ['camera 2-'], items: [] },
    {
      chamber: 'both',
      number: '4-62821',
      sent: ['camera 4-62821 4/62821', 'senato 4-62821'],
      items: ['camera 4/62821', 'senato 4-62821'],
    },
    { chamber: 'senato', number: '4/62821', sent: ['senato 4/62821'], items: [] },
  ])('searches $chamber for $number', async ({ chamber, number, sent, items }) => {
    const requested = install();
    expect((await found({ chamber, number })).sort()).toEqual(items);
    expect(requested.sort()).toEqual(sent);
  });

  it('returns the same Camera act for both spellings and binds the cursor to the typed one', async () => {
    install();
    const input = { chamber: 'camera', legislature: 19 } as const;
    const hyphen = expectParity(
      await runToolContract(searchQuestionsTool, { ...input, number: '2-62001' }),
    );
    expect(hyphen.items).toMatchObject([{ key: 'camera:aic2_62001_19', number: '2/62001' }]);
    expect(
      expectParity(await runToolContract(searchQuestionsTool, { ...input, number: '2/62001' })),
    ).toEqual(hyphen);

    const rows = ['aic2_62101_19', 'aic2_62101_18'].map((id) => act('camera', id, '2/62101'));
    const requests = installSparqlFixture((query) =>
      query.includes('FILTER(STR(?number) IN ("2-62101", "2/62101"))') ? rows : [],
    );
    const first = expectParity(
      await runToolContract(searchQuestionsTool, { ...input, number: '2-62101', limit: 1 }),
    );
    const before = requests.length;
    const crossed = await runToolContract(searchQuestionsTool, {
      ...input,
      number: '2/62101',
      limit: 1,
      cursor: continuation(first),
    });
    expect(crossed.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(requests).toHaveLength(before);
  });
});

it('paginates number matches across legislatures when legislature is omitted and enforces cursor binding', async () => {
  const act19 = `${senate}sindacatoispettivo/190100`;
  const act18 = `${camera}aic.rdf/aic4_00100_18`;
  const act17 = `${senate}sindacatoispettivo/170100`;
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'camera') expect(cameraGatewayRefusals(query)).toEqual([]);
    else expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);

    if (query.includes('SELECT DISTINCT ?act ?number')) {
      expect(query).toContain(
        chamber === 'camera'
          ? 'FILTER(STR(?number) IN ("4-00100", "4/00100"))'
          : 'FILTER(STR(?number)="4-00100")',
      );
      expect(query).not.toContain('FILTER(?term=');
      if (chamber === 'senato') {
        if (query.includes('STR(?day)<"2020-05-01"')) return [];
        if (query.includes('STR(?day)<"2024-03-10"'))
          return [
            {
              act: uri(act17),
              number: literal('4-00100'),
              kind: literal('Interrogazione'),
              term: literal('17'),
              day: literal('2016-02-01'),
            },
          ];
        return [
          {
            act: uri(act19),
            number: literal('4-00100'),
            kind: literal('Interrogazione'),
            term: literal('19'),
            day: literal('2024-03-10'),
          },
          {
            act: uri(act17),
            number: literal('4-00100'),
            kind: literal('Interrogazione'),
            term: literal('17'),
            day: literal('2016-02-01'),
          },
        ];
      }
      if (query.includes('?dayKey<"20200501"')) return [];
      return [
        {
          act: uri(act18),
          number: literal('4/00100'),
          kind: literal('INTERROGAZIONE'),
          term: uri(`${camera}legislatura.rdf/repubblica_18`),
          day: literal('20200501'),
        },
      ];
    }
    if (chamber === 'senato' && query.includes('SELECT DISTINCT ?act ?p ?value')) {
      return [act19, act17]
        .filter((id) => query.includes(`<${id}>`))
        .map((id) => ({
          act: uri(id),
          p: uri('http://www.w3.org/2000/01/rdf-schema#label'),
          value: literal(`Titolo ${id.split('/').at(-1)}`),
        }));
    }
    if (chamber === 'camera' && query.includes('SELECT DISTINCT ?act ?title')) {
      return [{ act: uri(act18), title: literal('Titolo camera 18') }];
    }
    return [];
  });

  const baseInput = { number: '4-00100', limit: 2 } as const;
  const first = expectParity(await runToolContract(searchQuestionsTool, baseInput));
  expect(first).not.toHaveProperty('legislature_applied');
  expect(first).toMatchObject({
    items: [
      { key: 'senato:190100', legislature: 19, number: '4-00100', date: '2024-03-10' },
      { key: 'camera:aic4_00100_18', legislature: 18, number: '4/00100', date: '2020-05-01' },
    ],
    next_cursor: expect.any(String),
    notices: [],
    sources: [{ chamber: 'camera' }, { chamber: 'senato' }],
  });

  const cursor = continuation(first);
  const beforeMismatch = requests.length;

  // Mismatched number or omitted number rejects cursor before any SPARQL call
  for (const mismatched of [
    { ...baseInput, number: '4-00101', cursor },
    { limit: 2, cursor },
  ]) {
    const rejected = await runToolContract(searchQuestionsTool, mismatched);
    expect(rejected.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(resultText(rejected)).toContain('next_cursor');
  }
  expect(requests).toHaveLength(beforeMismatch);

  // Valid continuation with trimmed equivalent number fetches the remaining term
  const second = expectParity(
    await runToolContract(searchQuestionsTool, { number: ' 4-00100 ', limit: 2, cursor }),
  );
  expect(second).not.toHaveProperty('legislature_applied');
  expect(second).toMatchObject({
    items: [{ key: 'senato:170100', legislature: 17, number: '4-00100', date: '2016-02-01' }],
    next_cursor: null,
    notices: [],
    sources: [{ chamber: 'camera' }, { chamber: 'senato' }],
  });
});

it('combines number with all selectors, keeps typeCoverage unaffected, and stays within gateway and URL budgets', async () => {
  const camAct = `${camera}aic.rdf/aic5_00447_19`;
  const senAct = `${senate}sindacatoispettivo/194470`;
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'camera') expect(cameraGatewayRefusals(query)).toEqual([]);
    else expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);

    if (query.includes('SELECT ?act ')) {
      expect(query).not.toContain('?number');
      return chamber === 'camera' ? [{ act: uri(camAct) }] : [];
    }
    if (query.includes('SELECT DISTINCT ?act ?number')) {
      if (chamber === 'camera' && query.includes('FILTER(STR(?number)="5/00447")')) {
        expect(query).toContain('LCASE(STR(?kind))="interpellanza"');
        expect(query).toContain('FILTER(STR(?day)>="20260101")');
        expect(query).toContain('FILTER(STR(?day)<="20261231")');
        expect(query).toContain('FILTER(STR(?done)="1")');
        expect(query).toContain('organoGoverno.rdf/og19_7');
        expect(query).toContain('deputato.rdf/d301558_');
        return [
          {
            act: uri(camAct),
            number: literal('5/00447'),
            kind: literal('INTERPELLANZA'),
            term: uri(`${camera}legislatura.rdf/repubblica_19`),
            day: literal('20260510'),
          },
        ];
      }
      if (chamber === 'senato' && query.includes('FILTER(STR(?number)="4-04470")')) {
        expect(query).toContain('LCASE(STR(?kind))="interrogazione"');
        expect(query).toContain('FILTER(STR(?day)>="2026-01-01")');
        expect(query).toContain('FILTER(STR(?day)<="2026-12-31")');
        expect(query).toContain('senatore/32600');
        return [
          {
            act: uri(senAct),
            number: literal('4-04470'),
            kind: literal('Interrogazione'),
            term: literal('19'),
            day: literal('2026-05-11'),
          },
        ];
      }
    }
    return [];
  });

  // Camera with all selectors combined
  const camCombined = expectParity(
    await runToolContract(searchQuestionsTool, {
      chamber: 'camera',
      legislature: 19,
      number: '5/00447',
      type: 'Interpellanza',
      member_id: 'camera:301558',
      date_from: '2026-01-01',
      date_to: '2026-12-31',
      addressee: 'camera:og19_7',
      concluded: true,
    }),
  );
  expect(camCombined).toMatchObject({
    items: [{ key: 'camera:aic5_00447_19', number: '5/00447' }],
    next_cursor: null,
  });

  // Senate with all Senate-supported selectors combined
  const senCombined = expectParity(
    await runToolContract(searchQuestionsTool, {
      chamber: 'senato',
      legislature: 19,
      number: '4-04470',
      type: 'Interrogazione',
      member_id: 'senato:32600',
      date_from: '2026-01-01',
      date_to: '2026-12-31',
    }),
  );
  expect(senCombined).toMatchObject({
    items: [{ key: 'senato:194470', number: '4-04470' }],
    next_cursor: null,
  });

  // Empty number search on both chambers with type still runs typeCoverage without ?number
  const emptyWithCoverage = expectParity(
    await runToolContract(searchQuestionsTool, {
      chamber: 'both',
      legislature: 19,
      number: '9/99999',
      type: 'risoluzione in assemblea',
    }),
  );
  expect(emptyWithCoverage).toMatchObject({
    items: [],
    next_cursor: null,
    notices: [
      {
        code: 'question_coverage',
        message: expect.stringMatching(/Senate.*risoluzione in assemblea/u),
      },
      { code: 'empty_results', reference_topic: 'question_types' },
    ],
  });
  expect(requests.filter(({ query }) => query.includes('SELECT ?act '))).toHaveLength(2);

  // Explicit Senate search with number + concluded still fails invalid_selector with zero calls
  const beforeInvalid = requests.length;
  const senateConcluded = await runToolContract(searchQuestionsTool, {
    chamber: 'senato',
    legislature: 19,
    number: '4-04470',
    concluded: true,
  });
  expect(senateConcluded.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_selector' } },
  });
  expect(requests).toHaveLength(beforeInvalid);

  // Both-chamber search with number + addressee restricts to Camera with question_coverage notice
  const beforeBothAddressee = requests.length;
  const bothAddressee = expectParity(
    await runToolContract(searchQuestionsTool, {
      chamber: 'both',
      legislature: 19,
      number: '5/00448',
      addressee: 'camera:og19_7',
    }),
  );
  expect(bothAddressee).toMatchObject({
    items: [],
    sources: [{ chamber: 'camera' }],
    notices: [
      { code: 'question_coverage', message: expect.stringContaining('addressee') },
      { code: 'empty_results', reference_topic: 'question_types' },
    ],
  });
  expect(requests.slice(beforeBothAddressee)).toHaveLength(1);
  expect(requests[beforeBothAddressee]?.query).toContain('FILTER(STR(?number)="5/00448")');
  expect(requests[beforeBothAddressee]?.query).toContain('organoGoverno.rdf/og19_7');
});

it('treats blank number as omitted with blank_filter_ignored and keeps cursor compatibility', async () => {
  const act1 = `${camera}aic.rdf/aic2_08101_19`;
  const act2 = `${camera}aic.rdf/aic2_08100_19`;
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('camera');
    expect(cameraGatewayRefusals(query)).toEqual([]);
    if (!query.includes('SELECT DISTINCT ?act ?number')) return [];
    expect(query).not.toContain('STR(?number)=');
    const rows = query.includes(`?actKey<"${act1}"`)
      ? [{ act: uri(act2), number: literal('2/08100') }]
      : [
          { act: uri(act1), number: literal('2/08101') },
          { act: uri(act2), number: literal('2/08100') },
        ];
    return rows.map((row) => ({
      ...row,
      kind: literal('INTERPELLANZA'),
      term: uri(`${camera}legislatura.rdf/repubblica_19`),
      day: literal('20260401'),
    }));
  });

  const baseInput = {
    chamber: 'camera',
    legislature: 19,
    date_from: '2026-04-01',
    date_to: '2026-04-01',
    limit: 1,
  } as const;
  const withBlank = expectParity(
    await runToolContract(searchQuestionsTool, { ...baseInput, number: '   ' }),
  );
  expect(withBlank).toMatchObject({
    items: [{ key: 'camera:aic2_08101_19', number: '2/08101' }],
    notices: [{ code: 'blank_filter_ignored', message: 'Ignored blank filters: number.' }],
    next_cursor: expect.any(String),
  });

  // Cursor created with blank number continues cleanly when number is omitted
  const cursorFromBlank = continuation(withBlank);
  const nextOmitted = expectParity(
    await runToolContract(searchQuestionsTool, { ...baseInput, cursor: cursorFromBlank }),
  );
  expect(nextOmitted).toMatchObject({
    items: [{ key: 'camera:aic2_08100_19', number: '2/08100' }],
    notices: [],
    next_cursor: null,
  });

  // Cursor created with omitted number continues cleanly when number is blank
  const withOmitted = expectParity(await runToolContract(searchQuestionsTool, baseInput));
  const cursorFromOmitted = continuation(withOmitted);
  const nextBlank = expectParity(
    await runToolContract(searchQuestionsTool, {
      ...baseInput,
      number: '',
      cursor: cursorFromOmitted,
    }),
  );
  expect(nextBlank).toMatchObject({
    items: [{ key: 'camera:aic2_08100_19', number: '2/08100' }],
    notices: [{ code: 'blank_filter_ignored', message: 'Ignored blank filters: number.' }],
    next_cursor: null,
  });

  // Cursor created with omitted/blank number is rejected when reused with a non-blank number
  const beforeReject = requests.length;
  const rejected = await runToolContract(searchQuestionsTool, {
    ...baseInput,
    number: '2/08101',
    cursor: cursorFromOmitted,
  });
  expect(rejected.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_cursor' } },
  });
  expect(requests).toHaveLength(beforeReject);
});

it('escapes special characters in number as a SPARQL string literal and rejects non-string input', async () => {
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'camera') expect(cameraGatewayRefusals(query)).toEqual([]);
    else expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
    expect(query).toContain('FILTER(STR(?number)="4-\\"03821\\\\x")');
    return [];
  });
  const empty = expectParity(
    await runToolContract(searchQuestionsTool, {
      chamber: 'camera',
      legislature: 19,
      number: '4-"03821\\x',
    }),
  );
  expect(empty).toMatchObject({
    items: [],
    next_cursor: null,
    notices: [{ code: 'empty_results', reference_topic: 'question_types' }],
  });
  expect(requests).toHaveLength(1);

  const invalid = await runToolContract(searchQuestionsTool, {
    number: ['4-03821'] as unknown as string,
  });
  expect(invalid).toMatchObject({
    isError: true,
    structuredContent: {
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments' },
      },
    },
  });
  expect(resultText(invalid)).toContain('number');
  expect(requests).toHaveLength(1);
});
