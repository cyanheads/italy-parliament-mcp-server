/** @fileoverview Oversight-act workflows at the SPARQL transport boundary. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { searchQuestionsTool } from '@/mcp-server/tools/definitions/search-questions.tool.js';
import {
  camera,
  dc,
  expectParity,
  installSparqlFixture,
  literal,
  resultText,
  senate,
  uri,
} from './parliament-contract-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it('finds acts by a co-signer, returns the first signer, and continues past an equal date', async () => {
  const recent = `${camera}aic.rdf/aic2_00998_19`;
  const older = `${camera}aic.rdf/aic2_00997_19`;
  const date = '20261022';
  const type = 'INTERPELLANZA';
  const link = 'https://aic.camera.it/aic/scheda.html?numero=2-00998&ramo=C';
  const root = (id: string, suffix: string) => ({
    act: uri(id),
    day: literal(date),
    number: literal(`2/${suffix}`),
    kind: literal(type),
    term: uri(`${camera}legislatura.rdf/repubblica_19`),
  });
  const records = (ids: string[], predicate: string, value: ReturnType<typeof uri>) =>
    ids.map((id) => ({ act: uri(id), p: uri(predicate), value }));
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('camera');
    if (query.includes('SELECT DISTINCT ?act ?number')) {
      expect(query).toContain('ocd:primo_firmatario|ocd:altro_firmatario');
      expect(query).toContain('deputato.rdf/d302021_');
      expect(query).toContain('FILTER(STR(?done)="0")');
      if (query.includes(`STR(?act)<"${older}"`)) return [];
      if (query.includes(`STR(?act)<"${recent}"`)) return [root(older, '00997')];
      return [root(recent, '00998'), root(older, '00997')];
    }
    const ids = [recent, older].filter((id) => query.includes(`<${id}>`));
    if (query.includes('SELECT DISTINCT ?act ?p ?value'))
      return [
        ...records(ids, `${dc}title`, literal('Trasporto pubblico locale')),
        ...records(ids, `${dc}relation`, uri(link)),
        ...records(ids, `${dc}creator`, literal('Ada Rossi (Gruppo misto)')),
        ...records(ids, `${camera}concluso`, literal('0')),
      ];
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
        texts: [{ url: link }],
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
