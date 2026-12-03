/** @fileoverview Debate searches and hydration at the SPARQL transport boundary. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { searchDebatesTool } from '@/mcp-server/tools/definitions/search-debates.tool.js';
import {
  camera,
  continuation,
  expectParity,
  installSparqlFixture,
  literal,
  resultText,
  senate,
  uri,
} from './parliament-contract-fixture.js';

afterEach(() => vi.unstubAllGlobals());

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
        if (query.includes(`STR(?root) < "${newer}"`)) return [cameraRoot(older)];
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
      return (query.includes(`STR(?root) < "${roots[0]}"`) ? roots.slice(1) : roots).map(
        (root) => ({
          root: uri(root),
          sitting: uri(`${camera}seduta.rdf/s19_753`),
          day: literal('20261126'),
          term: uri(`${camera}legislatura.rdf/repubblica_19`),
        }),
      );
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
      if (query.includes(`STR(?root) < "${rootId}"`)) return [rootRow(olderId)];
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
      if (query.includes(`"${rootId}|${speech(499)}"`))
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
      if (query.includes(`STR(?root) < "${first.root.value}"`)) {
        expect(query).toContain('integer>(?day) = 20250924');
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
      if (query.includes(`STR(?root) < "${discussion}dis01"`)) {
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
