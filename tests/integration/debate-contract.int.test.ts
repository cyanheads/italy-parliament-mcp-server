/** @fileoverview Debate searches and hydration at the SPARQL transport boundary. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { searchDebatesTool } from '@/mcp-server/tools/definitions/search-debates.tool.js';
import { encodeCursor } from '@/services/parliament/pagination.js';
import { senateGetUrlLength, senateGetUrlMaxBytes } from '@/services/parliament/sparql-client.js';
import {
  camera,
  continuation,
  expectParity,
  installSparqlFixture,
  isCurrentTermDiscovery,
  literal,
  resultText,
  senate,
  uri,
} from './parliament-contract-fixture.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('hydrates a full Senate intervention page and continues through the equal-date tail', async () => {
  const ids = Array.from({ length: 103 }, (_, index) => `int_aula-193103-481-${193103 - index}`);
  const intervention = (id: string) => `${senate}intervento/${id}`;
  const hydrated = new Set<string>();
  installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (query.includes('SELECT DISTINCT ?root ?term')) {
      expect(query).toContain('LIMIT 101');
      const selected = query.includes(
        `STR(?root) < "${intervention('int_aula-193103-481-193004')}"`,
      )
        ? ids.slice(100)
        : ids.slice(0, 101);
      return selected.map((id) => ({
        root: uri(intervention(id)),
        sitting: uri(`${senate}sedutaassemblea/19-481`),
        term: literal('19'),
        day: literal('2026-09-09'),
      }));
    }
    const params = new URLSearchParams({ query, format: 'application/sparql-results+json' });
    if (Buffer.byteLength(`https://dati.senato.it/sparql?${params}`) > 1900)
      return new Response('', { status: 414 });
    return ids
      .filter((id) => query.includes(`<${intervention(id)}>`))
      .map((id) => {
        hydrated.add(id);
        return {
          root: uri(intervention(id)),
          number: literal('481'),
          senator: uri(`${senate}senatore/4512`),
          name: literal('Ada Rossi'),
          agenda: uri(`${senate}oggettotrattazione/19-481-1`),
          agendaTitle: literal('Discussione generale'),
          phase: literal('S.2066'),
          phaseTerm: literal('19'),
        };
      });
  });
  const input = { chamber: 'senato', legislature: 19, limit: 100 } as const;
  const first = expectParity(await runToolContract(searchDebatesTool, input));
  expect(hydrated).toEqual(new Set(ids.slice(0, 100)));
  const next = expectParity(
    await runToolContract(searchDebatesTool, { ...input, cursor: continuation(first) }),
  );
  for (const [page, expected] of [
    [first, ids.slice(0, 100)],
    [next, ids.slice(100)],
  ] as const) {
    const output = searchDebatesTool.output.parse(page);
    expect(output.items.map((item) => item.key)).toEqual(expected.map((id) => `senato:${id}`));
    expect(output.items.at(-1)).toMatchObject({
      sitting: { key: 'senato:19-481', number: '481' },
      senator: { member_id: 'senato:4512', name: 'Ada Rossi' },
      agenda_item: { key: 'senato:19-481-1', title: 'Discussione generale' },
      bill_key: '19:S.2066',
    });
    expect(output.sources.map(({ chamber }) => chamber)).toEqual(['senato']);
  }
  expect(next.next_cursor).toBeNull();
});

it('keeps bill index lookups separate from completed debate coverage across pages', async () => {
  const iter = `${senate}iterDdl/55686`;
  const cameraBill = `${camera}attocamera.rdf/ac19_3189`;
  const senateBill = `${senate}ddl/60495`;
  const senateFinal = `${senate}ddl/60615`;
  const newer = `${camera}discussione.rdf/dis100_19`;
  const older = `${camera}discussione.rdf/dis099_19`;
  const cameraRoot = (id: string) => ({
    root: uri(id),
    sitting: uri(`${camera}seduta.rdf/s19_742`),
    term: uri(`${camera}legislatura.rdf/repubblica_19`),
    day: literal('20261110'),
  });
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') {
      if (query.includes('?stepMatched')) return [{ root: uri(iter), term: literal('19') }];
      if (query.includes('?orderRead ?key ?title'))
        return [
          {
            root: uri(iter),
            phase: uri(senateBill),
            orderRead: literal('1'),
            key: literal('S.2054'),
            title: literal('Scuola'),
          },
          {
            root: uri(iter),
            phase: uri(`${senate}ddl/60612`),
            orderRead: literal('2'),
            key: literal('C.3189'),
            title: literal('Scuola'),
          },
          {
            root: uri(iter),
            phase: uri(senateFinal),
            orderRead: literal('3'),
            key: literal('S.2054-B'),
            title: literal('Scuola'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?root ?term ?sitting')) {
        if (query.includes('osr:oggetto/osr:relativoA'))
          return new Response('Virtuoso 37000 Error SP030', { status: 400 });
        expect(query).toContain(
          '?root osr:oggetto ?billAgenda . ?billAgenda osr:relativoA ?selectedBill',
        );
        expect(query).toContain(`?selectedBill IN (<${senateBill}>, <${senateFinal}>)`);
        return [
          {
            root: uri(`${senate}intervento/int_aula-100-200-1`),
            sitting: uri(`${senate}sedutaassemblea/100`),
            term: literal('19'),
            day: literal('2026-11-11'),
          },
        ];
      }
      if (query.includes('SELECT DISTINCT ?root ?number'))
        return new Response('Upstream offline', { status: 404 });
    } else {
      if (query.includes('SELECT DISTINCT ?root ?term ?sitting')) {
        expect(query).toContain(`?selectedBill IN (<${cameraBill}>)`);
        if (query.includes(`?rootKey < "${newer}"`)) return [cameraRoot(older)];
        return [cameraRoot(newer), cameraRoot(older)];
      }
      if (query.includes('SELECT DISTINCT ?root ?kind')) {
        const root = uri(query.includes(newer) ? newer : older);
        return [
          { root, kind: literal('title'), value: literal('Scuola') },
          { root, kind: literal('bill'), value: uri(cameraBill) },
        ];
      }
      if (query.includes('SELECT DISTINCT ?root ?intervention ?deputy')) return [];
    }
    throw new Error(`Unexpected debate request ${query}`);
  });
  const input = { bill_key: '19:C.3189', limit: 1 };
  const first = expectParity(await runToolContract(searchDebatesTool, input));
  const partial = {
    code: 'partial_source_coverage',
    chamber: 'senato',
    reason: 'upstream_unavailable',
  };
  expect(first).toMatchObject({
    items: [{ key: 'camera:dis100_19', bill_key: '19:C.3189' }],
    sources: [expect.objectContaining({ chamber: 'camera' })],
    notices: expect.arrayContaining([expect.objectContaining(partial)]),
  });
  const pageTwoStart = requests.length;
  expect(requests.some(({ query }) => query.includes('SELECT DISTINCT ?root ?number'))).toBe(true);
  const next = expectParity(
    await runToolContract(searchDebatesTool, { ...input, cursor: continuation(first) }),
  );
  expect(next).toMatchObject({
    items: [{ key: 'camera:dis099_19', bill_key: '19:C.3189' }],
    sources: [expect.objectContaining({ chamber: 'camera' })],
    notices: expect.arrayContaining([expect.objectContaining(partial)]),
    next_cursor: null,
  });
  expect(
    requests
      .slice(pageTwoStart)
      .filter(({ chamber, query }) => chamber === 'senato' && query.includes('intervento')),
  ).toEqual([]);
});

it('keeps a Camera discussion continuation when the Senate bill index is unavailable', async () => {
  const act = `${camera}attocamera.rdf/ac19_3202`;
  const roots = [753, 752].map((id) => `${camera}discussione.rdf/d19_${id}_01`);
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') return new Response(null, { status: 504 });
    if (query.includes('SELECT DISTINCT ?root ?title')) {
      return [{ root: uri(act), title: literal('Conversione in legge') }];
    }
    if (query.includes('SELECT DISTINCT ?root ?term')) {
      expect(query).toContain(`<${act}>`);
      return (query.includes(`?rootKey < "${roots[0]}"`) ? roots.slice(1) : roots).map((root) => ({
        root: uri(root),
        sitting: uri(`${camera}seduta.rdf/s19_753`),
        day: literal('20261126'),
        term: uri(`${camera}legislatura.rdf/repubblica_19`),
      }));
    }
    if (query.includes('SELECT DISTINCT ?root ?kind'))
      return roots
        .filter((root) => query.includes(root))
        .map((root) => ({
          root: uri(root),
          kind: literal('title'),
          value: literal('Discussione sul disegno di legge'),
        }));
    return [];
  });
  const input = { chamber: 'camera' as const, bill_key: '19:C.3202', limit: 1 };
  const first = expectParity(await runToolContract(searchDebatesTool, input));
  expect(first).toMatchObject({
    items: [{ key: 'camera:d19_753_01' }],
    sources: [{ chamber: 'camera' }],
    notices: expect.arrayContaining([
      expect.objectContaining({
        code: 'partial_source_coverage',
        chamber: 'senato',
        reason: 'upstream_timeout',
      }),
    ]),
  });
  const before = requests.filter(({ chamber }) => chamber === 'senato').length;
  const second = expectParity(
    await runToolContract(searchDebatesTool, { ...input, cursor: continuation(first) }),
  );
  expect(second).toMatchObject({
    items: [{ key: 'camera:d19_752_01' }],
    next_cursor: null,
    notices: expect.arrayContaining([
      expect.objectContaining({
        code: 'partial_source_coverage',
        chamber: 'senato',
        reason: 'upstream_timeout',
      }),
    ]),
  });
  expect(requests.filter(({ chamber }) => chamber === 'senato')).toHaveLength(before);
});

it('retains every speaker in matching Camera discussions across nested pages', async () => {
  const rootId = `${camera}discussione.rdf/d19_753_02`;
  const olderId = `${camera}discussione.rdf/d19_753_01`;
  const sitting = `${camera}seduta.rdf/s19_753`;
  const bill = `${camera}attocamera.rdf/ac19_3189`;
  const transcript = 'https://www.camera.it/leg19/steno/stenografico.pdf';
  const anchor = 'https://www.camera.it/leg19/steno/bianchi.html';
  const person = uri(`${camera}persona.rdf/p301558`);
  const speech = (index: number) => `${camera}intervento.rdf/i${String(index).padStart(3, '0')}`;
  const rootRow = (id: string) => ({
    root: uri(id),
    sitting: uri(sitting),
    day: literal('20260909'),
    term: uri(`${camera}legislatura.rdf/repubblica_19`),
  });
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('camera');
    if (query.includes('SELECT DISTINCT ?root ?term')) {
      expect(query).toContain('ocd:rif_intervento/ocd:rif_deputato ?selectedSpeaker');
      expect(query).toContain('deputato.rdf/d301558_');
      expect(query).toContain('FILTER(CONTAINS(LCASE(STR(?searchTitle)), "scuola"))');
      expect(query).toContain(`FILTER(?sitting = <${sitting}>)`);
      if (query.includes(`?rootKey < "${rootId}"`)) return [rootRow(olderId)];
      return [rootRow(rootId), rootRow(olderId)];
    }
    const id = query.includes(`<${rootId}>`) ? rootId : olderId;
    const detail = (kind: string, value: ReturnType<typeof uri>) => ({
      root: uri(id),
      kind: literal(kind),
      value,
    });
    if (query.includes('SELECT DISTINCT ?root ?kind'))
      return [
        detail('title', literal(id === rootId ? 'Interventi sulla scuola' : 'Scuola e ricerca')),
        detail('sitting_link', uri(transcript)),
        detail('bill', uri(bill)),
      ];
    if (query.includes('SELECT DISTINCT ?root ?intervention ?deputy')) {
      expect(query).not.toContain('?selectedSpeaker');
      if (id === olderId) return [];
      if (query.includes(`?rootKey = "${rootId}" && (?interventionKey > "${speech(499)}")`))
        return [
          {
            root: uri(id),
            intervention: uri(speech(500)),
            government: uri(`${camera}membroGoverno.rdf/g19_1`),
            governmentPerson: person,
            title: literal('Intervento di Ada Rossi'),
            url: uri(`${anchor}#i500`),
          },
        ];
      return Array.from({ length: 500 }, (_, index) => ({
        root: uri(id),
        intervention: uri(speech(index)),
        deputy: uri(`${camera}deputato.rdf/${index === 499 ? 'd302000_19' : 'd301558_19'}`),
        ...(index === 499 ? {} : { deputyPerson: person }),
        title: literal(index === 499 ? 'Intervento di Lucia Bianchi' : 'Intervento di Ada Rossi'),
      }));
    }
    throw new Error(`Unexpected debate request ${query}`);
  });
  const input = {
    speaker_id: 'camera:301558',
    sitting_key: 'camera:s19_753',
    limit: 1,
    query: 'Scuola',
  };
  const first = await runToolContract(searchDebatesTool, input);
  expect(resultText(first)).toContain(`](<${transcript}>)`);
  expect(expectParity(first)).toMatchObject({
    items: [
      {
        key: 'camera:d19_753_02',
        chamber: 'camera',
        legislature: 19,
        bill_key: '19:C.3189',
        title: 'Interventi sulla scuola',
        sitting: {
          key: 'camera:s19_753',
          date: '2026-09-09',
          number: '753',
          body: 'aula',
          links: [
            { kind: 'pdf', url: transcript },
            { kind: 'stenographic', url: anchor },
          ],
        },
        speakers: expect.arrayContaining([
          {
            kind: 'deputy',
            name: 'Ada Rossi',
            member_id: 'camera:301558',
            intervention_id: speech(0),
          },
          {
            kind: 'government_member',
            name: 'Ada Rossi',
            intervention_id: speech(500),
            url: `${anchor}#i500`,
          },
        ]),
        speaker_count: 2,
      },
    ],
    next_cursor: expect.any(String),
    notices: expect.arrayContaining([expect.objectContaining({ code: 'camera_debate_filters' })]),
  });
  expect(first.structuredContent).toHaveProperty('items.0.speakers.length', 501);
  expect(
    requests.filter(({ query }) => query.includes('SELECT DISTINCT ?root ?intervention ?deputy')),
  ).toHaveLength(2);
  expect(
    requests.filter(({ query }) => query.includes('SELECT DISTINCT ?root ?kind'))[0]?.query,
  ).not.toContain(olderId);
  const cursor = searchDebatesTool.output.parse(first.structuredContent).next_cursor ?? undefined;
  const next = await runToolContract(searchDebatesTool, { ...input, cursor });
  expect(expectParity(next)).toMatchObject({
    items: [{ key: 'camera:d19_753_01', speakers: [], speaker_count: 0 }],
    next_cursor: null,
  });
  const count = requests.length;
  const invalid = await runToolContract(searchDebatesTool, { ...input, query: 'Sanità', cursor });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_cursor' } },
  });
  expect(resultText(invalid)).toContain('next_cursor');
  expect(requests).toHaveLength(count);

  const matched = expectParity(
    await runToolContract(searchDebatesTool, {
      ...input,
      speaker_id: `${camera}deputato.rdf/d301558_19`,
      speakers: 'matched',
    }),
  );
  expect(matched).toMatchObject({ items: [{ speaker_count: 2 }] });
  expect(matched).toHaveProperty('items.0.speakers.length', 499);
  expect(matched).toHaveProperty('items.0.speakers.498.member_id', 'camera:301558');
  const none = expectParity(
    await runToolContract(searchDebatesTool, { ...input, speakers: 'none' }),
  );
  expect(none).toMatchObject({
    items: [
      {
        speakers: [],
        speaker_count: 2,
        sitting: {
          links: [
            { kind: 'pdf', url: transcript },
            { kind: 'stenographic', url: anchor },
          ],
        },
      },
    ],
  });
});

it.each([
  ['ascending', 901],
  ['descending', 902],
])(
  'walks Camera interventions tied on a discussion across page boundaries in %s upstream order',
  async (upstreamOrder, sitting) => {
    const discussion = (suffix: string) => `${camera}discussione.rdf/d19_${sitting}_${suffix}`;
    const speech = (suffix: string, index: number) =>
      `${camera}intervento.rdf/i${sitting}_${suffix}_${String(index).padStart(4, '0')}`;
    // 700 interventions in the first discussion by key put a page boundary inside it; the second page
    // is full, so the walk ends on an empty third page.
    const counts = { '01': 700, '02': 300 } as const;
    const published = Object.entries(counts).flatMap(([suffix, count]) =>
      Array.from({ length: count }, (_, index) => ({
        root: discussion(suffix),
        intervention: speech(suffix, index),
      })),
    );
    if (upstreamOrder === 'descending') published.reverse();
    let pages = 0;
    installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('camera');
      if (query.includes('SELECT DISTINCT ?root ?term'))
        return ['02', '01'].map((suffix) => ({
          root: uri(discussion(suffix)),
          sitting: uri(`${camera}seduta.rdf/s19_${sitting}`),
          day: literal('20261110'),
          term: uri(`${camera}legislatura.rdf/repubblica_19`),
        }));
      if (query.includes('SELECT DISTINCT ?root ?kind'))
        return ['01', '02'].map((suffix) => ({
          root: uri(discussion(suffix)),
          kind: literal('title'),
          value: literal(`Discussione ${suffix}`),
        }));
      if (query.includes('SELECT DISTINCT ?root ?intervention ?deputy')) {
        pages += 1;
        if (pages > 3) throw new Error('The intervention walk did not end after its last page');
        // The page subquery orders by the key pair and continues after the last pair returned.
        expect(query).toContain('} ORDER BY ?rootKey ?interventionKey LIMIT 500 }');
        const root = /\?rootKey > "([^"]*)"/u.exec(query)?.[1];
        const intervention = /\?interventionKey > "([^"]*)"/u.exec(query)?.[1];
        return published
          .filter(
            (row) =>
              root === undefined ||
              row.root > root ||
              (row.root === root && intervention !== undefined && row.intervention > intervention),
          )
          .toSorted((a, b) =>
            a.root === b.root
              ? a.intervention.localeCompare(b.intervention)
              : a.root.localeCompare(b.root),
          )
          .slice(0, 500)
          .map((row) => ({
            root: uri(row.root),
            intervention: uri(row.intervention),
            deputy: uri(`${camera}deputato.rdf/d301558_19`),
            title: literal('Intervento di Ada Rossi'),
          }));
      }
      throw new Error(`Unexpected debate request ${query}`);
    });
    // A distinct sitting per case keeps the cached root page of one case out of the other.
    const input = { chamber: 'camera', sitting_key: `camera:s19_${sitting}`, limit: 2 } as const;
    const result = searchDebatesTool.output.parse(
      expectParity(await runToolContract(searchDebatesTool, input)),
    );
    expect(pages).toBe(3);
    expect(result.items.map(({ key }) => key)).toEqual([
      `camera:d19_${sitting}_02`,
      `camera:d19_${sitting}_01`,
    ]);
    for (const [index, suffix] of (['02', '01'] as const).entries()) {
      const item = result.items[index];
      expect(
        item && 'speakers' in item
          ? item.speakers.map(({ intervention_id }) => intervention_id)
          : [],
      ).toEqual(Array.from({ length: counts[suffix] }, (_, position) => speech(suffix, position)));
    }
  },
);

it('returns a Senate intervention with published agenda and an omitted speaker name', async () => {
  const root = uri(`${senate}intervento/19-481-10`);
  const sitting = uri(`${senate}sedutaassemblea/19-481`);
  installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (query.includes('SELECT DISTINCT ?root ?term'))
      return [{ root, sitting, term: literal('19'), day: literal('2026-09-09') }];
    if (query.includes('SELECT DISTINCT ?root ?number'))
      return [
        {
          root,
          number: literal('481'),
          senator: uri(`${senate}senatore/4512`),
          agenda: uri(`${senate}oggettotrattazione/19-481-1`),
          agendaTitle: literal('Discussione generale'),
          phase: literal('S.2066'),
          phaseTerm: literal('19'),
        },
      ];
    throw new Error(`Unexpected Senate debate request ${query}`);
  });
  const result = await runToolContract(searchDebatesTool, { chamber: 'senato', legislature: 19 });
  expect(expectParity(result)).toMatchObject({
    items: [
      {
        key: 'senato:19-481-10',
        chamber: 'senato',
        speaker_count: 1,
        senator: { member_id: 'senato:4512' },
        agenda_item: { key: 'senato:19-481-1', title: 'Discussione generale' },
        bill_key: '19:S.2066',
        sitting: {
          key: 'senato:19-481',
          number: '481',
          body: 'aula',
          date: '2026-09-09',
          links: [],
        },
      },
    ],
    next_cursor: null,
  });
  expect(result.structuredContent).not.toHaveProperty('items.0.senator.name');
  expect(
    expectParity(
      await runToolContract(searchDebatesTool, {
        chamber: 'senato',
        legislature: 19,
        speakers: 'none',
      }),
    ),
  ).toEqual(result.structuredContent);
});

it('reports known Camera debate gaps and rejects Senate title filters before HTTP', async () => {
  const requests = installSparqlFixture(() => []);
  const empty = await runToolContract(searchDebatesTool, {
    chamber: 'camera',
    legislature: 13,
    limit: 101,
  });
  expect(expectParity(empty)).toMatchObject({
    items: [],
    limit_applied: 100,
    next_cursor: null,
    notices: expect.arrayContaining([
      expect.objectContaining({ code: 'limit_clamped' }),
      expect.objectContaining({ code: 'camera_debate_gap', reference_topic: 'legislatures' }),
      expect.objectContaining({ code: 'empty_results' }),
    ]),
  });
  const invalid = await runToolContract(searchDebatesTool, { chamber: 'senato', query: 'Scuola' });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { field: 'chamber', reason: 'invalid_selector' } },
  });
  expect(resultText(invalid)).toContain('Only Camera supports');
  for (const args of [
    {},
    { speaker_id: 'senato:4512' },
    { chamber: 'senato', speaker_id: 'camera:301558' },
  ] as const) {
    const matched = await runToolContract(searchDebatesTool, { ...args, speakers: 'matched' });
    expect(matched.structuredContent).toMatchObject({
      error: { data: { field: 'speakers', reason: 'invalid_selector' } },
    });
    expect(resultText(matched)).toContain('speaker_id');
  }
  expect(requests).toHaveLength(0);
});

it('uses the published Camera sitting date for inclusive filtering and equal-date continuation', async () => {
  const id = (key: string) => `${camera}discussione.rdf/${key}`;
  const row = (key: string, day: string) => ({
    root: uri(id(key)),
    sitting: uri(`${camera}seduta.rdf/BF_19_202509_0924_html_10`),
    term: uri(`${camera}legislatura.rdf/repubblica_19`),
    day: literal(day),
  });
  const first = row('disIdDib188798_19', '20250924');
  const second = row('disIdDib188797_19', '20250924');
  installSparqlFixture((query) => {
    if (query.includes('SELECT DISTINCT ?root ?term')) {
      if (query.includes('BIND(COALESCE')) return [row('disIdDib188798_19', '20261110')];
      expect(query).toContain('?sitting dc:date ?day');
      expect(query).toContain('?debate ocd:startDate ?day');
      expect(query).toContain('FILTER NOT EXISTS { ?sitting dc:date ?publishedDay }');
      expect(query).toContain('integer>(?day) >= 20250924');
      expect(query).toContain('integer>(?day) <= 20250924');
      if (query.includes(`?rootKey < "${first.root.value}"`)) {
        expect(query).toContain('integer>(?day) AS ?dayNumber)');
        expect(query).toContain('?dayNumber = 20250924');
        return [second];
      }
      return [first, second];
    }
    if (query.includes('SELECT DISTINCT ?root ?kind'))
      return [first, second]
        .filter(({ root }) => query.includes(`<${root.value}>`))
        .map(({ root }) => ({ root, kind: literal('title'), value: literal('Discussione') }));
    return [];
  });
  const input = {
    chamber: 'camera',
    legislature: 19,
    date_from: '2025-09-24',
    date_to: '2025-09-24',
    limit: 1,
  } as const;
  const page = expectParity(await runToolContract(searchDebatesTool, input));
  expect(page).toMatchObject({
    items: [{ key: 'camera:disIdDib188798_19', sitting: { date: '2025-09-24' } }],
  });
  const next = expectParity(
    await runToolContract(searchDebatesTool, { ...input, cursor: continuation(page) }),
  );
  expect(next).toMatchObject({
    items: [{ key: 'camera:disIdDib188797_19', sitting: { date: '2025-09-24' } }],
    next_cursor: null,
  });
});

it('continues from dated Camera discussions through the undated tail', async () => {
  const discussion = `${camera}discussione.rdf/`;
  const row = (key: string) => ({
    root: uri(`${discussion}${key}`),
    sitting: uri(`${camera}seduta.rdf/s19_1`),
    term: uri(`${camera}legislatura.rdf/repubblica_19`),
  });
  const dated = { ...row('dis01'), day: literal('20221013') };
  const newestUndated = row('dis03');
  const oldestUndated = row('dis02');
  installSparqlFixture((query) => {
    if (query.includes('SELECT DISTINCT ?root ?term')) {
      expect(query).toContain('FILTER NOT EXISTS { ?debate ocd:startDate ?startDay }');
      if (query.includes(`STR(?root) < "${discussion}dis03"`)) {
        expect(query).not.toContain('?sitting dc:date ?day');
        return [oldestUndated];
      }
      if (query.includes(`?rootKey < "${discussion}dis01"`)) {
        expect(query).toContain('!BOUND(?day) || ');
        return [newestUndated, oldestUndated];
      }
      return [dated, newestUndated];
    }
    if (query.includes('SELECT DISTINCT ?root ?kind'))
      return [dated, newestUndated, oldestUndated]
        .filter(({ root }) => query.includes(`<${root.value}>`))
        .map(({ root }) => ({ root, kind: literal('title'), value: literal('Discussione') }));
    return [];
  });
  const input = { chamber: 'camera', legislature: 19, limit: 1 } as const;
  let page = expectParity(await runToolContract(searchDebatesTool, input));
  expect(page).toMatchObject({ items: [{ key: 'camera:dis01', sitting: { date: '2022-10-13' } }] });
  for (const key of ['camera:dis03', 'camera:dis02']) {
    page = expectParity(
      await runToolContract(searchDebatesTool, { ...input, cursor: continuation(page) }),
    );
    expect(page).toMatchObject({ items: [{ key }] });
    expect(page).not.toHaveProperty('items.0.sitting.date');
  }
  expect(page.next_cursor).toBeNull();
});

it('retains multi-bill linkage on Camera and Senate debates with matched bill_key, ordered bill_keys, and single-bill omission', async () => {
  const iter = `${senate}iterDdl/56845`;
  const ddl615 = `${senate}ddl/56845`;
  const senateMulti = `${senate}intervento/int_prim-25681-72976-7`;
  const senateSingle = `${senate}intervento/int_prim-25681-72976-6`;
  const senateZero = `${senate}intervento/int_prim-25681-72976-5`;
  const camMulti = `${camera}discussione.rdf/disIdDib163753_19`;
  const camSingle = `${camera}discussione.rdf/disIdDib163752_19`;
  installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') {
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('?stepMatched')) return [{ root: uri(iter), term: literal('19') }];
      if (query.includes('?orderRead ?key ?title'))
        return [
          {
            root: uri(iter),
            phase: uri(ddl615),
            orderRead: literal('1'),
            key: literal('S.615'),
            title: literal('Autonomia differenziata'),
          },
          {
            root: uri(iter),
            phase: uri(`${senate}ddl/57000`),
            orderRead: literal('2'),
            key: literal('C.1275'),
            title: literal('Autonomia differenziata'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?root ?term')) {
        const roots = query.includes(ddl615)
          ? [senateMulti]
          : [senateMulti, senateSingle, senateZero];
        return roots.map((id, index) => ({
          root: uri(id),
          sitting: uri(`${senate}sedutacommissione/25681`),
          term: literal('19'),
          day: literal(`2024-01-2${3 - index}`),
        }));
      }
      if (query.includes('SELECT DISTINCT ?root ?number')) {
        const rows = [];
        if (query.includes(`<${senateMulti}>`)) {
          rows.push(
            {
              root: uri(senateMulti),
              senator: uri(`${senate}senatore/22966`),
              name: literal('Mariastella Gelmini'),
              agenda: uri(`${senate}oggettotrattazione/1382519`),
              phase: literal('S.273'),
              phaseTerm: literal('19'),
            },
            {
              root: uri(senateMulti),
              senator: uri(`${senate}senatore/22966`),
              name: literal('Mariastella Gelmini'),
              agenda: uri(`${senate}oggettotrattazione/1382519`),
              phase: literal('S.62'),
              phaseTerm: literal('19'),
            },
            {
              root: uri(senateMulti),
              senator: uri(`${senate}senatore/22966`),
              name: literal('Mariastella Gelmini'),
              agenda: uri(`${senate}oggettotrattazione/1382519`),
              phase: literal('DOC IV'),
              phaseTerm: literal('19'),
            },
            {
              root: uri(senateMulti),
              senator: uri(`${senate}senatore/22966`),
              name: literal('Mariastella Gelmini'),
              agenda: uri(`${senate}oggettotrattazione/1382519`),
              phase: literal('S.999'),
              phaseTerm: literal('18'),
            },
            {
              root: uri(senateMulti),
              senator: uri(`${senate}senatore/22966`),
              name: literal('Mariastella Gelmini'),
              agenda: uri(`${senate}oggettotrattazione/1382519`),
              phase: literal('S.615'),
              phaseTerm: literal('19'),
            },
          );
        }
        if (query.includes(`<${senateSingle}>`)) {
          rows.push(
            {
              root: uri(senateSingle),
              senator: uri(`${senate}senatore/22966`),
              name: literal('Mariastella Gelmini'),
              agenda: uri(`${senate}oggettotrattazione/1382518`),
              phase: literal('S.62'),
              phaseTerm: literal('19'),
            },
            {
              root: uri(senateSingle),
              senator: uri(`${senate}senatore/22966`),
              name: literal('Mariastella Gelmini'),
              agenda: uri(`${senate}oggettotrattazione/1382518`),
              phase: literal('NON-A-PHASE'),
              phaseTerm: literal('19'),
            },
          );
        }
        if (query.includes(`<${senateZero}>`)) {
          rows.push({
            root: uri(senateZero),
            senator: uri(`${senate}senatore/22966`),
            name: literal('Mariastella Gelmini'),
          });
        }
        return rows;
      }
    } else {
      if (query.includes('SELECT DISTINCT ?root ?term')) {
        const roots = query.includes('ac19_1275') ? [camMulti] : [camMulti, camSingle];
        return roots.map((id, index) => ({
          root: uri(id),
          sitting: uri(`${camera}seduta.rdf/s19_200`),
          term: uri(`${camera}legislatura.rdf/repubblica_19`),
          day: literal(`2024012${2 - index}`),
        }));
      }
      if (query.includes('SELECT DISTINCT ?root ?kind')) {
        const rows = [];
        if (query.includes(`<${camMulti}>`)) {
          rows.push(
            { root: uri(camMulti), kind: literal('title'), value: literal('Esame abbinato') },
            {
              root: uri(camMulti),
              kind: literal('bill'),
              value: uri(`${camera}attocamera.rdf/ac19_1275`),
            },
            {
              root: uri(camMulti),
              kind: literal('bill'),
              value: uri(`${camera}attocamera.rdf/ac19_432`),
            },
            {
              root: uri(camMulti),
              kind: literal('bill'),
              value: uri(`${camera}attocamera.rdf/ac18_10`),
            },
          );
        }
        if (query.includes(`<${camSingle}>`)) {
          rows.push(
            { root: uri(camSingle), kind: literal('title'), value: literal('Esame singolo') },
            {
              root: uri(camSingle),
              kind: literal('bill'),
              value: uri(`${camera}attocamera.rdf/ac19_432`),
            },
          );
        }
        return rows;
      }
      if (query.includes('SELECT DISTINCT ?root ?intervention ?deputy')) return [];
    }
    throw new Error(`Unexpected debate request ${query}`);
  });

  // Filtered by 19:S.615: Senate picks 19:S.615, Camera picks 19:C.1275 from the same iter.
  const filtered = expectParity(
    await runToolContract(searchDebatesTool, { legislature: 19, bill_key: '19:S.615' }),
  );
  expect(filtered.items).toMatchObject([
    {
      key: 'senato:int_prim-25681-72976-7',
      bill_key: '19:S.615',
      bill_keys: ['19:S.62', '19:S.273', '19:S.615'],
    },
    {
      key: 'camera:disIdDib163753_19',
      bill_key: '19:C.1275',
      bill_keys: ['19:C.432', '19:C.1275'],
    },
  ]);

  // Unfiltered Senate: lowest-numbered bill_key, single-bill omits bill_keys, zero-bill omits both.
  const senateUnfiltered = expectParity(
    await runToolContract(searchDebatesTool, {
      chamber: 'senato',
      legislature: 19,
      date_from: '2024-01-01',
      date_to: '2024-01-31',
    }),
  );
  expect(senateUnfiltered.items).toMatchObject([
    {
      key: 'senato:int_prim-25681-72976-7',
      bill_key: '19:S.62',
      bill_keys: ['19:S.62', '19:S.273', '19:S.615'],
    },
    {
      key: 'senato:int_prim-25681-72976-6',
      bill_key: '19:S.62',
    },
    {
      key: 'senato:int_prim-25681-72976-5',
    },
  ]);
  expect(senateUnfiltered.items).not.toHaveProperty('1.bill_keys');
  expect(senateUnfiltered.items).not.toHaveProperty('2.bill_key');
  expect(senateUnfiltered.items).not.toHaveProperty('2.bill_keys');

  // Unfiltered Camera: lowest-numbered bill_key (19:C.432), single-bill omits bill_keys.
  const cameraUnfiltered = expectParity(
    await runToolContract(searchDebatesTool, {
      chamber: 'camera',
      legislature: 19,
      date_from: '2024-01-01',
      date_to: '2024-01-31',
    }),
  );
  expect(cameraUnfiltered.items).toMatchObject([
    {
      key: 'camera:disIdDib163753_19',
      bill_key: '19:C.432',
      bill_keys: ['19:C.432', '19:C.1275'],
    },
    {
      key: 'camera:disIdDib163752_19',
      bill_key: '19:C.432',
    },
  ]);
  expect(cameraUnfiltered.items).not.toHaveProperty('1.bill_keys');
});

it('preserves preferredBills during partial-coverage backfill and matches Camera suffixed bill URI variants', async () => {
  const iter = `${senate}iterDdl/59100`;
  const camFirst = `${camera}discussione.rdf/dis19_200`;
  const camBackfill = `${camera}discussione.rdf/dis19_199`;
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') {
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('?stepMatched')) return [{ root: uri(iter), term: literal('19') }];
      if (query.includes('?orderRead ?key ?title'))
        return [
          {
            root: uri(iter),
            phase: uri(`${senate}ddl/61001`),
            orderRead: literal('1'),
            key: literal('S.900'),
            title: literal('Riforma'),
          },
          {
            root: uri(iter),
            phase: uri(`${senate}ddl/61002`),
            orderRead: literal('2'),
            key: literal('C.1917-B'),
            title: literal('Riforma'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?root ?term'))
        return [
          {
            root: uri(`${senate}intervento/int_aula-19-500-1`),
            sitting: uri(`${senate}sedutaassemblea/500`),
            term: literal('19'),
            day: literal('2025-07-02'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?root ?number'))
        return new Response('Upstream offline', { status: 503 });
    } else {
      if (query.includes('SELECT DISTINCT ?root ?term')) {
        expect(query).toContain(`${camera}attocamera.rdf/ac19_1917-b`);
        expect(query).toContain(`${camera}attocamera.rdf/ac19_1917-B`);
        return [
          {
            root: uri(camFirst),
            sitting: uri(`${camera}seduta.rdf/s19_500`),
            term: uri(`${camera}legislatura.rdf/repubblica_19`),
            day: literal('20250701'),
          },
          {
            root: uri(camBackfill),
            sitting: uri(`${camera}seduta.rdf/s19_499`),
            term: uri(`${camera}legislatura.rdf/repubblica_19`),
            day: literal('20250630'),
          },
        ];
      }
      if (query.includes('SELECT DISTINCT ?root ?kind')) {
        return [camFirst, camBackfill]
          .filter((id) => query.includes(`<${id}>`))
          .flatMap((id) => [
            { root: uri(id), kind: literal('title'), value: literal('Discussione abbinata') },
            {
              root: uri(id),
              kind: literal('bill'),
              value: uri(`${camera}attocamera.rdf/ac19_100`),
            },
            {
              root: uri(id),
              kind: literal('bill'),
              value: uri(`${camera}attocamera.rdf/ac19_1917-B`),
            },
          ]);
      }
      if (query.includes('SELECT DISTINCT ?root ?intervention ?deputy')) return [];
    }
    throw new Error(`Unexpected debate request ${query}`);
  });
  // Limit 2: initial merge takes [senate, camFirst]; Senate hydration fails -> backfill hydrates camBackfill.
  const result = expectParity(
    await runToolContract(searchDebatesTool, { bill_key: '19:C.1917-B', limit: 2 }),
  );
  expect(result.items).toMatchObject([
    {
      key: 'camera:dis19_200',
      bill_key: '19:C.1917-b',
      bill_keys: ['19:C.100', '19:C.1917-b'],
    },
    {
      key: 'camera:dis19_199',
      bill_key: '19:C.1917-b',
      bill_keys: ['19:C.100', '19:C.1917-b'],
    },
  ]);
  expect(
    requests
      .filter(({ chamber }) => chamber === 'senato')
      .every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes),
  ).toBe(true);
});

it('batches long Senate intervention IDs within the 1,900-byte GET URL budget', async () => {
  const longIds = Array.from(
    { length: 12 },
    (_, index) => `int_commissione_riunite_straordinaria_193103_481_${999000 - index}`,
  );
  const intervention = (id: string) => `${senate}intervento/${id}`;
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
    if (query.includes('SELECT DISTINCT ?root ?term')) {
      return longIds.map((id) => ({
        root: uri(intervention(id)),
        sitting: uri(`${senate}sedutaassemblea/19-481`),
        term: literal('19'),
        day: literal('2026-09-09'),
      }));
    }
    return longIds
      .filter((id) => query.includes(`<${intervention(id)}>`))
      .map((id) => ({
        root: uri(intervention(id)),
        number: literal('481'),
        senator: uri(`${senate}senatore/4512`),
        name: literal('Ada Rossi'),
      }));
  });
  const result = expectParity(
    await runToolContract(searchDebatesTool, { chamber: 'senato', legislature: 19, limit: 12 }),
  );
  expect(result.items).toHaveLength(12);
  const detailCalls = requests.filter(({ query }) =>
    query.includes('SELECT DISTINCT ?root ?number'),
  );
  expect(detailCalls.length).toBeGreaterThanOrEqual(2);
});

it('batches multi-phase Senate debate root queries within the 1,900-byte GET URL budget', async () => {
  const iter = `${senate}iterDdl/70000`;
  const ddlPhases = Array.from({ length: 35 }, (_, index) => ({
    uri: `${senate}ddl/${70001 + index}`,
    key: `S.${1000 + index}`,
  }));
  const firstInt = `${senate}intervento/int_aula-19-900-2`;
  const secondInt = `${senate}intervento/int_aula-19-900-1`;
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
    if (query.includes('?stepMatched')) return [{ root: uri(iter), term: literal('19') }];
    if (query.includes('?orderRead ?key ?title'))
      return ddlPhases.map((phase, index) => ({
        root: uri(iter),
        phase: uri(phase.uri),
        orderRead: literal(String(index + 1)),
        key: literal(phase.key),
        title: literal('Disegno di legge lungo'),
      }));
    if (query.includes('SELECT DISTINCT ?root ?term')) {
      const rows = [];
      if (query.includes(`<${ddlPhases[0]?.uri}>`))
        rows.push({
          root: uri(secondInt),
          sitting: uri(`${senate}sedutaassemblea/900`),
          term: literal('19'),
          day: literal('2025-08-01'),
        });
      if (query.includes(`<${ddlPhases[34]?.uri}>`))
        rows.push({
          root: uri(firstInt),
          sitting: uri(`${senate}sedutaassemblea/900`),
          term: literal('19'),
          day: literal('2025-08-02'),
        });
      return rows;
    }
    if (query.includes('SELECT DISTINCT ?root ?number'))
      return [firstInt, secondInt]
        .filter((id) => query.includes(`<${id}>`))
        .map((id) => ({
          root: uri(id),
          number: literal('900'),
          senator: uri(`${senate}senatore/4512`),
          name: literal('Ada Rossi'),
          phase: literal(id === firstInt ? 'S.1034' : 'S.1000'),
          phaseTerm: literal('19'),
        }));
    throw new Error(`Unexpected Senate debate request ${query}`);
  });
  const result = expectParity(
    await runToolContract(searchDebatesTool, {
      chamber: 'senato',
      legislature: 19,
      bill_key: '19:S.1000',
    }),
  );
  expect(result.items).toMatchObject([
    { key: 'senato:int_aula-19-900-2', bill_key: '19:S.1034' },
    { key: 'senato:int_aula-19-900-1', bill_key: '19:S.1000' },
  ]);
  const rootCalls = requests.filter(({ query }) => query.includes('SELECT DISTINCT ?root ?term'));
  expect(rootCalls.length).toBeGreaterThanOrEqual(2);
});

it('allows valid both-chamber speaker searches and ignores blank conflicting filters', async () => {
  const senateRoot = uri(`${senate}intervento/19-481-20`);
  const senateSitting = uri(`${senate}sedutaassemblea/19-481`);
  const camRoot = uri(`${camera}discussione.rdf/d19_753_05`);
  const camSitting = uri(`${camera}seduta.rdf/s19_753`);
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') {
      if (query.includes('SELECT DISTINCT ?root ?term'))
        return [
          {
            root: senateRoot,
            sitting: senateSitting,
            term: literal('19'),
            day: literal('2026-09-09'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?root ?number'))
        return [
          {
            root: senateRoot,
            number: literal('481'),
            senator: uri(`${senate}senatore/32600`),
            name: literal('Ada Rossi'),
          },
        ];
    } else {
      if (query.includes('SELECT DISTINCT ?root ?term'))
        return [
          {
            root: camRoot,
            sitting: camSitting,
            term: uri(`${camera}legislatura.rdf/repubblica_19`),
            day: literal('20260909'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?root ?kind'))
        return [{ root: camRoot, kind: literal('title'), value: literal('Scuola') }];
      if (query.includes('SELECT DISTINCT ?root ?intervention ?deputy')) return [];
    }
    throw new Error(`Unexpected debate request ${query}`);
  });

  // Valid both-chamber search with Senate speaker and no Camera-only filters hits Senate only.
  const senateSpeaker = expectParity(
    await runToolContract(searchDebatesTool, {
      chamber: 'both',
      speaker_id: 'senato:32600',
      legislature: 19,
    }),
  );
  expect(senateSpeaker).toMatchObject({
    items: [{ key: 'senato:19-481-20', chamber: 'senato', senator: { member_id: 'senato:32600' } }],
    sources: [{ chamber: 'senato' }],
  });
  expect(senateSpeaker.notices).not.toContainEqual(
    expect.objectContaining({ code: 'camera_debate_filters' }),
  );
  expect(senateSpeaker.notices).not.toContainEqual(
    expect.objectContaining({ code: 'debate_coverage' }),
  );
  expect(requests.every(({ chamber }) => chamber === 'senato')).toBe(true);

  // Blank Camera-only filters with a Senate speaker are stripped before validation.
  const blankCameraFilters = expectParity(
    await runToolContract(searchDebatesTool, {
      chamber: 'both',
      speaker_id: 'senato:32600',
      query: '   ',
      sitting_key: '\t',
      legislature: 19,
    }),
  );
  expect(blankCameraFilters).toMatchObject({
    items: [{ key: 'senato:19-481-20', chamber: 'senato' }],
    sources: [{ chamber: 'senato' }],
    notices: expect.arrayContaining([
      { code: 'blank_filter_ignored', message: 'Ignored blank filters: query, sitting_key.' },
    ]),
  });

  // Valid both-chamber search with Camera speaker + Camera-only filter hits Camera only with notice.
  const cameraStart = requests.length;
  const cameraSpeaker = expectParity(
    await runToolContract(searchDebatesTool, {
      chamber: 'both',
      speaker_id: 'camera:301558',
      query: 'Scuola',
      legislature: 19,
    }),
  );
  expect(cameraSpeaker).toMatchObject({
    items: [{ key: 'camera:d19_753_05', chamber: 'camera' }],
    sources: [{ chamber: 'camera' }],
    notices: expect.arrayContaining([expect.objectContaining({ code: 'camera_debate_filters' })]),
  });
  expect(requests.slice(cameraStart).every(({ chamber }) => chamber === 'camera')).toBe(true);

  // Blank speaker_id with an explicit chamber is ignored rather than rejected.
  const blankSpeaker = expectParity(
    await runToolContract(searchDebatesTool, {
      chamber: 'camera',
      speaker_id: '  ',
      legislature: 19,
    }),
  );
  expect(blankSpeaker).toMatchObject({
    items: [{ key: 'camera:d19_753_05', chamber: 'camera' }],
    notices: expect.arrayContaining([
      { code: 'blank_filter_ignored', message: 'Ignored blank filters: speaker_id.' },
    ]),
  });
});

it('rejects incompatible chamber and speaker_id combinations before bill lookup with recovery on both surfaces', async () => {
  const requests = installSparqlFixture(() => {
    throw new Error('Incompatible debate selectors must not reach upstream endpoints.');
  });
  const cases = [
    { sitting_key: 'camera:s19_309', speaker_id: 'senato:32600' },
    { query: 'scuola', speaker_id: 'senato:32600' },
    {
      chamber: 'both' as const,
      query: 'scuola',
      speaker_id: `${senate}senatore/32600`,
      bill_key: '19:C.3189',
    },
    {
      chamber: 'both' as const,
      sitting_key: 'camera:s19_309',
      speaker_id: 'senato:32600',
      bill_key: '19:C.3189',
    },
    { chamber: 'camera' as const, speaker_id: 'senato:32600' },
    {
      chamber: 'camera' as const,
      speaker_id: 'senato:32600',
      query: 'scuola',
      bill_key: '19:C.3189',
    },
    { chamber: 'senato' as const, speaker_id: 'camera:301558' },
    {
      chamber: 'senato' as const,
      speaker_id: `${camera}persona.rdf/p301558`,
      bill_key: '19:C.3189',
    },
  ];
  for (const args of cases) {
    const result = await runToolContract(searchDebatesTool, args);
    expect(result).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          data: {
            reason: 'invalid_selector',
            field: 'speaker_id',
            recovery: {
              hint: expect.stringContaining('Use a speaker_id from the searched chamber'),
            },
          },
        },
      },
    });
    const text = resultText(result);
    expect(text).toContain('Use a speaker_id from the searched chamber');
    expect(text).toContain('omit query and sitting_key');
  }

  // speakers: "matched" validation still runs before the incompatible chamber/speaker check.
  const matched = await runToolContract(searchDebatesTool, {
    chamber: 'senato',
    speaker_id: 'camera:301558',
    speakers: 'matched',
    bill_key: '19:C.3189',
  });
  expect(matched).toMatchObject({
    isError: true,
    structuredContent: {
      error: {
        data: {
          reason: 'invalid_selector',
          field: 'speakers',
          recovery: {
            hint: expect.stringContaining('Matched speakers require a Camera speaker_id'),
          },
        },
      },
    },
  });
  expect(resultText(matched)).toContain('Matched speakers require a Camera speaker_id');
  expect(requests).toHaveLength(0);
});

it('emits and persists partial_current_term_coverage for unqualified bill_key debate searches (#55)', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-02-01T12:00:00Z'));
  const iter = `${senate}iterDdl/77100`;
  const ddl = `${senate}ddl/77100`;
  const sitting = `${senate}sedutaassemblea/19-771`;
  const intA = `${senate}intervento/19-771-2`;
  const intB = `${senate}intervento/19-771-1`;
  const partialTermNotice = expect.objectContaining({
    code: 'partial_current_term_coverage',
    message: expect.stringMatching(/Current legislature 19.*Senate.*Camera/u),
    reference_topic: 'legislatures',
  });

  // 1. Missing unqualified bill_key still emits partial_current_term_coverage.
  installSparqlFixture((query, chamber) => {
    if (isCurrentTermDiscovery(query)) {
      return chamber === 'camera'
        ? new Response(null, { status: 503, headers: { 'retry-after': '3600' } })
        : [{ term: literal('19') }];
    }
    return [];
  });
  const missing = expectParity(await runToolContract(searchDebatesTool, { bill_key: 'S.999999' }));
  expect(missing.notices).toContainEqual(partialTermNotice);

  // 2. Found unqualified bill_key emits the notice once on page 1 and retains it on page 2
  //    without re-querying currentLegislature even after Camera recovers (and disagrees).
  let cameraDown = true;
  const requests = installSparqlFixture((query, chamber) => {
    if (isCurrentTermDiscovery(query)) {
      if (chamber === 'camera' && cameraDown)
        return new Response(null, { status: 503, headers: { 'retry-after': '3600' } });
      return [
        {
          term:
            chamber === 'senato' ? literal('19') : uri(`${camera}legislatura.rdf/repubblica_18`),
        },
      ];
    }
    if (chamber === 'senato') {
      if (query.includes('SELECT DISTINCT ?root ?term') && query.includes('osr:fase')) {
        if (query.includes('"s.7710"')) return [{ root: uri(iter), term: literal('19') }];
        return [];
      }
      if (query.includes('?orderRead ?key ?title')) {
        return [
          {
            root: uri(iter),
            phase: uri(ddl),
            orderRead: literal('1'),
            key: literal('S.7710'),
            title: literal('Disegno dibattiti'),
          },
        ];
      }
      if (query.includes('SELECT DISTINCT ?root ?term') && query.includes('?sitting')) {
        const rows = [
          {
            root: uri(intA),
            sitting: uri(sitting),
            term: literal('19'),
            day: literal('2026-04-02'),
          },
          {
            root: uri(intB),
            sitting: uri(sitting),
            term: literal('19'),
            day: literal('2026-04-01'),
          },
        ];
        return query.includes(`STR(?root) < "${intA}"`) ? rows.slice(1) : rows;
      }
      if (query.includes('SELECT DISTINCT ?root ?number')) {
        return [intA, intB]
          .filter((id) => query.includes(`<${id}>`))
          .map((id) => ({
            root: uri(id),
            number: literal('771'),
            senator: uri(`${senate}senatore/32600`),
            name: literal('Ada Rossi'),
          }));
      }
      return [];
    }
    return [];
  });

  const page1 = searchDebatesTool.output.parse(
    expectParity(await runToolContract(searchDebatesTool, { bill_key: 'S.7710', limit: 1 })),
  );
  expect(page1).toMatchObject({
    items: [{ key: 'senato:19-771-2' }],
    legislature_applied: 19,
  });
  expect(page1.notices.filter(({ code }) => code === 'partial_current_term_coverage')).toEqual([
    partialTermNotice,
  ]);

  cameraDown = false;
  requests.length = 0;
  const page2 = searchDebatesTool.output.parse(
    expectParity(
      await runToolContract(searchDebatesTool, {
        bill_key: 'S.7710',
        limit: 1,
        cursor: continuation(page1),
      }),
    ),
  );
  expect(page2).toMatchObject({
    items: [{ key: 'senato:19-771-1' }],
    next_cursor: null,
    legislature_applied: 19,
  });
  expect(page2.notices.filter(({ code }) => code === 'partial_current_term_coverage')).toEqual([
    partialTermNotice,
  ]);
  expect(requests.some(({ query }) => isCurrentTermDiscovery(query))).toBe(false);

  // Explicit legislature or qualified bill_key emits no partial_current_term_coverage and makes 0 discovery calls.
  requests.length = 0;
  const qualified = expectParity(
    await runToolContract(searchDebatesTool, { bill_key: '19:S.7710', limit: 1 }),
  );
  expect(qualified.notices).not.toContainEqual(partialTermNotice);
  const explicitTerm = expectParity(
    await runToolContract(searchDebatesTool, { bill_key: 'S.7710', legislature: 19, limit: 1 }),
  );
  expect(explicitTerm.notices).not.toContainEqual(partialTermNotice);
  expect(requests.some(({ query }) => isCurrentTermDiscovery(query))).toBe(false);

  // 3. Tampered cursors carrying termSourceMissing are rejected with invalid_cursor and 0 upstream requests.
  requests.length = 0;
  const tamperedAfter = {
    legislature: 19,
    active: ['senato'],
    missing: [],
    senato: { date: '2026-04-02', key: 'senato:19-771-2' },
    termSourceMissing: 'camera',
  };
  const tamperedCases = [
    {
      input: { chamber: 'both' as const },
      filters: {
        chamber: 'both',
        query: undefined,
        sitting_key: undefined,
        speaker_id: undefined,
        bill_key: undefined,
      },
    },
    {
      input: { chamber: 'both' as const, bill_key: '19:S.7710' },
      filters: {
        chamber: 'both',
        query: undefined,
        sitting_key: undefined,
        speaker_id: undefined,
        bill_key: '19:S.7710',
      },
    },
    {
      input: { chamber: 'both' as const, bill_key: 'S.7710', legislature: 19 },
      filters: {
        chamber: 'both',
        legislature: 19,
        query: undefined,
        sitting_key: undefined,
        speaker_id: undefined,
        bill_key: 'S.7710',
      },
    },
    {
      input: { chamber: 'both' as const, bill_key: ddl },
      filters: {
        chamber: 'both',
        query: undefined,
        sitting_key: undefined,
        speaker_id: undefined,
        bill_key: ddl,
      },
    },
  ];
  for (const { input, filters } of tamperedCases) {
    const cursor = encodeCursor('itparl_search_debates', filters, tamperedAfter);
    const rejected = await runToolContract(searchDebatesTool, { ...input, cursor });
    expect(rejected).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
    });
  }
  const preModernDebateCursor = encodeCursor(
    'itparl_search_debates',
    {
      chamber: 'both',
      query: undefined,
      sitting_key: undefined,
      speaker_id: undefined,
      bill_key: 'S.7710',
    },
    { ...tamperedAfter, legislature: 12 },
  );
  const rejectedPreModernDebate = await runToolContract(searchDebatesTool, {
    chamber: 'both',
    bill_key: 'S.7710',
    cursor: preModernDebateCursor,
  });
  expect(rejectedPreModernDebate).toMatchObject({
    isError: true,
    structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
  });
  expect(requests).toHaveLength(0);

  // 4. Pre-existing debate cursor without termSourceMissing remains accepted.
  const legacyCursor = encodeCursor(
    'itparl_search_debates',
    {
      chamber: 'both',
      query: undefined,
      sitting_key: undefined,
      speaker_id: undefined,
      bill_key: 'S.7710',
    },
    {
      legislature: 19,
      active: ['senato'],
      missing: [],
      senato: { date: '2026-04-02', key: 'senato:19-771-2' },
    },
  );
  const legacyPage = expectParity(
    await runToolContract(searchDebatesTool, {
      bill_key: 'S.7710',
      limit: 1,
      cursor: legacyCursor,
    }),
  );
  expect(legacyPage).toMatchObject({
    items: [{ key: 'senato:19-771-1' }],
    next_cursor: null,
  });
  expect(legacyPage.notices).not.toContainEqual(partialTermNotice);
});
