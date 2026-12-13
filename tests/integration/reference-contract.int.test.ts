/** @fileoverview Bundled and sourced reference tables at the tool boundary. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { referenceRows } from '@/services/parliament/reference-schema.js';
import {
  camera,
  expectParity,
  installSparqlFixture,
  literal,
  resultText,
  senate,
} from './parliament-contract-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['camera', 12, true],
  ['camera', 13, false],
  ['senato', 13, true],
] as const)(
  'marks whether %s statuses are used in bill search for legislature %s',
  async (chamber, legislature, accepted) => {
    installSparqlFixture(() => [
      {
        k0: literal('Approvato'),
        k1: literal(''),
        k2: literal(''),
        k3: literal(''),
        k4: literal(''),
        k5: literal(''),
      },
    ]);
    expect(
      expectParity(
        await runToolContract(listReferenceTool, {
          topic: 'bill_statuses',
          chamber,
          legislature,
        }),
      ),
    ).toMatchObject({ items: [{ accepted_by_bill_search: accepted }] });
  },
);

it.each([
  ['chambers', { chamber: 'camera', endpoint: 'https://dati.camera.it/sparql' }],
  ['vote_positions', { chamber: 'camera', position: 'for' }],
  ['identifiers', { entity: 'member', chamber: 'senato', example: 'senato:32600' }],
  ['query_constraints', { chamber: 'senato', constraint: 'dialect' }],
  ['prefixes', { prefix: 'ocd', namespace: camera }],
  ['search_syntax', { tool: 'itparl_search_members' }],
  [
    'search_syntax',
    {
      tool: 'itparl_search_questions',
      field: 'number',
      match_mode: 'exact',
      example: '4-03821',
    },
  ],
  ['legislatures', { legislature: 19, roman: 'XIX', coverage: expect.anything() }],
] as const)('returns all bundled %s rows without fetching', async (topic, row) => {
  const requests = installSparqlFixture(() => []);
  const result = await runToolContract(listReferenceTool, { topic });
  expect(expectParity(result)).toMatchObject({
    topic,
    items: expect.arrayContaining([expect.objectContaining(row)]),
    next_cursor: null,
  });
  const { items, limit_applied } = listReferenceTool.output.parse(result.structuredContent);
  expect(items).toHaveLength(limit_applied);
  expect(requests).toHaveLength(0);
});

it.each([
  [
    'camera',
    [
      'Request Rejected',
      'upstream_rejected_query',
      'FROM beside a ; or a # IRI',
      'COALESCE, CONCAT, GROUP_CONCAT, COUNT, SUBSTR',
      'an IF whose condition opens with a function call',
      '&&/|| chains that compare STR or REGEX results',
      'GRAPH',
      'IF(!BOUND(?v), default, expression)',
      'BIND a function result before comparing it',
      'IN (…)',
      'SUM(1) over a SELECT DISTINCT subquery',
    ],
  ],
  [
    'senato',
    [
      'HTTP 403',
      'a "|" inside a FILTER string',
      '?root IN (<…>) beside a CONCAT projection',
      'FILTER(STR(?root) IN ("…")) passes',
      'upstream_unavailable',
      'Virtuoso SP030',
      'a sorted OFFSET past 10,000 rows returns HTTP 500 HTML',
    ],
  ],
] as const)(
  'names the %s gateway refusals and workarounds in query_constraints',
  async (chamber, terms) => {
    installSparqlFixture(() => []);
    const result = await runToolContract(listReferenceTool, { topic: 'query_constraints' });
    const text = resultText(result);
    const rows = referenceRows.query_constraints
      .array()
      .parse(expectParity(result).items)
      .filter((row) => row.chamber === chamber && row.constraint === 'gateway');
    expect(rows).toHaveLength(1);
    for (const term of terms) {
      expect(rows[0]?.detail).toContain(term);
      // The text surface carries the rows as JSON.
      expect(text).toContain(JSON.stringify(term).slice(1, -1));
    }
  },
);

it.each([
  ['groups', 'a ocd:gruppoParlamentare', 'gruppoParlamentare.rdf/gr01', 'Gruppo misto'],
  ['committees', 'a ocd:organo', 'organo.rdf/og01', 'Commissione giustizia'],
  ['bill_statuses', 'ocd:rif_statoIter', '', 'Approvato'],
  ['question_types', 'a ocd:aic', '', 'INTERPELLANZA'],
] as const)(
  'normalizes sourced %s and retains continuation',
  async (topic, predicate, id, name) => {
    const term = `${camera}legislatura.rdf/repubblica_19`;
    const key = id ? camera + id : name;
    const binding = (second: boolean) => ({
      k0: literal(second ? `${key}2` : key),
      k1: literal(id ? (second ? `${name} II` : `${name} (13.10.2022`) : ''),
      k2: literal(id ? '20221013' : ''),
      k3: literal(''),
      k4: literal(id ? 'GM' : ''),
      k5: literal(id ? term : ''),
    });
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('camera');
      expect(query).toContain(predicate);
      expect(query).toContain(`FILTER(?term = <${term}>)`);
      expect(query).toContain('LIMIT 2');
      return query.includes(`?k0 > "${key}"`) ? [binding(true)] : [binding(false), binding(true)];
    });
    const input = { topic, chamber: 'camera' as const, legislature: 19, limit: 1 };
    const first = await runToolContract(listReferenceTool, input);
    const output = id
      ? { key: `camera:${id.split('/')[1]}`, name, start_on: '2022-10-13', abbreviation: 'GM' }
      : { value: name };
    expect(expectParity(first)).toMatchObject({
      topic,
      items: [{ chamber: 'camera', legislature: 19, ...output }],
      next_cursor: expect.any(String),
    });
    const cursor = listReferenceTool.output.parse(first.structuredContent).next_cursor ?? undefined;
    const second = await runToolContract(listReferenceTool, { ...input, cursor });
    expect(expectParity(second)).toMatchObject({
      topic,
      items: [id ? { name: `${name} II` } : { value: `${name}2` }],
      next_cursor: null,
    });
    expect(expectParity(await runToolContract(listReferenceTool, input))).toEqual(
      first.structuredContent,
    );
    expect(requests).toHaveLength(2);
  },
);

it('rejects pagination on a bundled table before fetching', async () => {
  const requests = installSparqlFixture(() => []);
  const result = await runToolContract(listReferenceTool, { topic: 'prefixes', limit: 1 });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_selector' } },
  });
  expect(resultText(result)).toContain('Omit chamber, legislature, limit and cursor.');
  expect(requests).toHaveLength(0);
});

it('clamps a sourced table with no matching organization and rejects an invalid cursor', async () => {
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    expect(query).toContain('osr:Commissione');
    expect(query).toContain('LIMIT 101');
    return [];
  });
  const input = { topic: 'committees', chamber: 'senato', legislature: 17, limit: 110 } as const;
  expect(expectParity(await runToolContract(listReferenceTool, input))).toMatchObject({
    topic: 'committees',
    items: [],
    limit_applied: 100,
    next_cursor: null,
    notices: [{ code: 'limit_clamped' }],
  });
  const invalid = await runToolContract(listReferenceTool, { ...input, cursor: 'malformed' });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_cursor' } },
  });
  expect(resultText(invalid)).toContain('next_cursor');
  expect(requests).toHaveLength(1);
});

it('pages Senate committees by published identity even when the names sort differently', async () => {
  const rows = [
    { id: '19-01', name: 'Giustizia', start: '2022-11-09', end: '', abbreviation: '2ª' },
    { id: '19-02', name: 'Affari costituzionali', start: '2022-11-09', end: '', abbreviation: '' },
    { id: '19-03', name: 'Bilancio', start: '2022-11-09', end: '2024-09-12', abbreviation: '' },
  ];
  const prefix = `${senate}commissione/`;
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    expect(query).toContain('?id a osr:Commissione; osr:denominazione ?denomination');
    expect(query).toContain('STR(?end) >= "2022-10-13"');
    expect(query).toContain('ORDER BY ?k0 ?k1 ?k2 ?k3 ?k4 ?k5 LIMIT 3');
    const remaining = query.includes(`?k0 > "${prefix}19-02"`) ? rows.slice(2) : rows;
    return remaining.map(({ id, name, start, end, abbreviation }) => ({
      k0: literal(prefix + id),
      k1: literal(name),
      k2: literal(start),
      k3: literal(end),
      k4: literal(abbreviation),
      k5: literal(''),
    }));
  });
  const input = { topic: 'committees', chamber: 'senato', legislature: 19, limit: 2 } as const;
  const first = await runToolContract(listReferenceTool, input);
  expect(expectParity(first)).toMatchObject({
    topic: 'committees',
    limit_applied: 2,
    next_cursor: expect.any(String),
    items: [
      {
        key: 'senato:19-01',
        chamber: 'senato',
        legislature: 19,
        name: 'Giustizia',
        start_on: '2022-11-09',
        abbreviation: '2ª',
      },
      {
        key: 'senato:19-02',
        chamber: 'senato',
        legislature: 19,
        name: 'Affari costituzionali',
        start_on: '2022-11-09',
      },
    ],
    sources: [{ chamber: 'senato' }],
  });
  expect(first.structuredContent).not.toHaveProperty('items.1.abbreviation');
  const cursor = listReferenceTool.output.parse(first.structuredContent).next_cursor ?? undefined;
  const second = await runToolContract(listReferenceTool, { ...input, cursor });
  expect(expectParity(second)).toMatchObject({
    topic: 'committees',
    next_cursor: null,
    items: [
      {
        key: 'senato:19-03',
        chamber: 'senato',
        legislature: 19,
        name: 'Bilancio',
        start_on: '2022-11-09',
        end_on: '2024-09-12',
      },
    ],
  });
  expect(requests).toHaveLength(2);
  expect(requests[1]?.query).toContain(`?k0 > "${prefix}19-02"`);
});
