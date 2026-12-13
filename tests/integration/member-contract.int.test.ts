/** @fileoverview Member searches and profiles at the SPARQL transport boundary. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getMemberTool } from '@/mcp-server/tools/definitions/get-member.tool.js';
import { searchMembersTool } from '@/mcp-server/tools/definitions/search-members.tool.js';
import { governmentRole } from '@/services/parliament/member-profile.js';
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

const person = `${camera}persona.rdf/p301558`;
const senator = `${senate}senatore/4512`;
const term = (number: number) => uri(`${camera}legislatura.rdf/repubblica_${number}`);
const deputy = `${camera}deputato.rdf/d301558_18`;
const group = `${camera}gruppoParlamentare.rdf/gr01`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('returns Camera matches when the optional Senate crosswalk is unavailable', async () => {
  const match = `${camera}persona.rdf/p339988`;
  installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') return new Response(null, { status: 403 });
    if (query.includes('ORDER BY DESC(?start) LIMIT 1')) return [{ term: term(19) }];
    if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri'))
      return [
        {
          person: uri(match),
          last: literal('testori'),
          first: literal('ada'),
          uri: literal(match),
        },
      ];
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [{ person: uri(match), given: literal('Ada'), surname: literal('Testori') }];
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return [
        {
          person: uri(match),
          mandate: uri(`${camera}mandatoCamera.rdf/m339988_19`),
          term: term(19),
        },
      ];
    if (query.includes('SELECT DISTINCT ?person ?org')) return [];
    throw Error(`Unexpected Camera member request ${query}`);
  });
  const result = await runToolContract(searchMembersTool, {
    chamber: 'camera',
    legislature: 19,
    query: 'Testori',
  });
  const output = expectParity(result);
  expect(output).toMatchObject({
    items: [{ member_id: 'camera:339988', name: 'Ada Testori', chambers: ['camera'] }],
    notices: [expect.objectContaining({ code: 'incomplete_member_crosswalk' })],
    sources: [expect.objectContaining({ chamber: 'camera' })],
    next_cursor: null,
  });
  expect(output.items).not.toHaveProperty('0.alternate_member_id');
  const profile = expectParity(
    await runToolContract(getMemberTool, { member_id: 'camera:339988' }),
  );
  expect(profile).toMatchObject({
    found: true,
    member_id: 'camera:339988',
    notices: [expect.objectContaining({ code: 'incomplete_member_crosswalk' })],
    sources: [expect.objectContaining({ chamber: 'camera' })],
  });
  expect(profile).not.toHaveProperty('alternate_member_id');
});

it('returns the Camera profile with its published photo and the Senate timeout reason', async () => {
  const match = `${camera}persona.rdf/pr1981`;
  const photo = 'http://archivio.camera.it/resources/ad07/low/imageD/de renzi_e.jpg';
  installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') return new Response(null, { status: 502 });
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [
        {
          person: uri(match),
          given: literal('Emilio'),
          surname: literal('De Renzi'),
          photo: uri(photo),
        },
      ];
    return [];
  });
  const result = expectParity(await runToolContract(getMemberTool, { member_id: 'camera:pr1981' }));
  expect(result).toMatchObject({
    found: true,
    photo_url: 'http://archivio.camera.it/resources/ad07/low/imageD/de%20renzi_e.jpg',
    notices: [
      expect.objectContaining({
        code: 'incomplete_member_crosswalk',
        message: expect.stringContaining('upstream_timeout'),
      }),
    ],
    sources: [expect.objectContaining({ chamber: 'camera' })],
  });
});

it('hydrates every senator on a maximum page and resumes before the first unseen identity', async () => {
  const identities = Array.from({ length: 101 }, (_, index) => `${senate}senatore/${4500 + index}`);
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (senateGetUrlLength(query) > senateGetUrlMaxBytes)
      return new Response(null, { status: 403 });
    if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
    if (query.includes('SELECT ?p ?l ?f ?u')) {
      const after = identities.findIndex((v) => query.includes(`?u>"${v}"`));
      return identities.slice(after + 1, after + 26).map((v) => ({
        p: uri(v),
        l: literal('rossi'),
        f: literal('ada'),
        u: literal(v),
      }));
    }
    const selected = identities.filter((v) => query.includes(`<${v}>`));
    if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return selected.map((v) => ({
        person: uri(v),
        given: literal('Ada'),
        surname: literal('Rossi'),
      }));
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return selected.map((v) => ({
        person: uri(v),
        mandate: uri(`${senate}mandato/S_19_${v.split('/').at(-1)}_1`),
        term: literal('19'),
      }));
    if (query.includes('SELECT DISTINCT ?person ?org')) return [];
    throw Error(`Unexpected Senate member request ${query}`);
  });
  const args = { chamber: 'senato', legislature: 19, limit: 100 } as const;
  const first = expectParity(await runToolContract(searchMembersTool, args));
  expect(first.items).toEqual(
    identities
      .slice(0, 100)
      .map((v) =>
        expect.objectContaining({ member_id: `senato:${v.split('/').at(-1)}`, legislatures: [19] }),
      ),
  );
  const next = expectParity(
    await runToolContract(searchMembersTool, { ...args, cursor: continuation(first) }),
  );
  expect(next).toMatchObject({ items: [{ member_id: 'senato:4600' }], next_cursor: null });
  for (const { query } of requests) {
    expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
  }
  expect(
    requests.filter(({ query }) => query.includes('SELECT DISTINCT ?person ?org')).length,
  ).toBeGreaterThan(1);
});

it('follows a published crosswalk and preserves multiple mandates and roles', async () => {
  const requests = installSparqlFixture((query, chamber) => {
    const own = { person: uri(chamber === 'camera' ? person : senator) };
    if (query.includes('SELECT DISTINCT ?person ?mandate ?target'))
      return [{ ...own, mandate: uri(`${senate}mandato/C_18_4512_1`), target: uri(deputy) }];
    if (query.includes('SELECT DISTINCT ?deputy ?person')) return [{ ...own, deputy: uri(deputy) }];
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [
        {
          ...own,
          given: literal('Ada'),
          surname: literal('Rossi'),
          ...(chamber === 'camera' && {
            description: literal('Laurea in giurisprudenza; Avvocata'),
            born: literal('19700102'),
          }),
        },
      ];
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return chamber === 'camera'
        ? [
            {
              ...own,
              mandate: uri(`${camera}mandatoCamera.rdf/m301558_17`),
              term: term(17),
              start: literal('20130315'),
              end: literal('20180322'),
            },
            {
              ...own,
              mandate: uri(`${camera}mandatoCamera.rdf/m301558_18`),
              term: term(18),
              start: literal('20180323'),
              end: literal('20221012'),
            },
          ]
        : [
            {
              ...own,
              mandate: uri(`${senate}mandato/S_19_4512_1`),
              term: literal('19'),
              start: literal('2022-10-13'),
            },
          ];
    if (query.includes('ocd:aderisce ?membership')) {
      if (chamber === 'camera')
        return [
          {
            ...own,
            org: uri(group),
            term: term(17),
            name: literal('Gruppo (15.03.2013'),
            role: literal('Membro'),
          },
          {
            ...own,
            org: uri(group),
            term: term(18),
            name: literal('Gruppo'),
            role: literal('Presidente'),
          },
        ];
      const adhesion = {
        ...own,
        org: uri(`${senate}gruppo/1`),
        term: literal('19'),
        name: literal('Gruppo Senato'),
        start: literal('2022-10-13'),
      };
      return [adhesion, adhesion];
    }
    if (query.includes('ocd:membro ?membership'))
      return [
        {
          ...own,
          org: uri(`${camera}organo.rdf/og18`),
          term: term(18),
          name: literal('Giustizia'),
          role: literal('Vicepresidente'),
        },
      ];
    if (query.includes('osr:commissione ?org')) return [];
    if (query.includes('?post a ocd:membroGoverno'))
      return [
        {
          ...own,
          org: uri(`${camera}governo.rdf/g1`),
          term: term(18),
          role: literal('Ministra'),
          start: literal('20210213'),
        },
      ];
    throw new Error(`Unexpected profile request ${query}`);
  });

  const result = await runToolContract(getMemberTool, { member_id: 'senato:4512' });
  expect(expectParity(result)).toMatchObject({
    found: true,
    member_id: 'camera:301558',
    alternate_member_id: 'senato:4512',
    name: 'Ada Rossi',
    education: 'Laurea in giurisprudenza',
    profession: 'Avvocata',
    birth_date: '1970-01-02',
    mandates: [
      { chamber: 'camera', legislature: 17, start_on: '2013-03-15', end_on: '2018-03-22' },
      { chamber: 'camera', legislature: 18, start_on: '2018-03-23', end_on: '2022-10-12' },
      { chamber: 'senato', legislature: 19, start_on: '2022-10-13' },
    ],
    group_adhesions: [
      { name: 'Gruppo', legislature: 17, role: 'Membro' },
      { name: 'Gruppo', legislature: 18, role: 'Presidente' },
      { name: 'Gruppo Senato', legislature: 19 },
    ],
    committee_memberships: [{ legislature: 18, name: 'Giustizia', role: 'Vicepresidente' }],
    government_posts: [{ legislature: 18, role: 'Ministra', start_on: '2021-02-13' }],
  });
  const requestCount = requests.length;
  expect(expectParity(await runToolContract(getMemberTool, { member_id: 'senato:4512' }))).toEqual(
    result.structuredContent,
  );
  expect(requests).toHaveLength(requestCount);
});

it('uses the current term and resumes tied names without dropping either member', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-09T12:00:00Z'));
  const person = `${camera}persona.rdf/p330001`;
  const otherPerson = `${camera}persona.rdf/p330002`;
  const candidate = (id: string) => ({
    person: uri(id),
    last: literal('rossi'),
    first: literal('ada'),
    uri: literal(id),
  });
  const requests = installSparqlFixture((query) => {
    if (query.includes('SELECT DISTINCT ?person ?target')) return [];
    if (query.includes('ORDER BY DESC(?start) LIMIT 1')) return [{ term: term(19) }];
    if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri')) {
      expect(query).toContain(`FILTER(?term = <${term(19).value}>)`);
      expect(query).toContain('BIND(STR(?mandateActiveStart) AS ?mandateActiveStartDay)');
      expect(query).toContain('!BOUND(?mandateActiveEnd)');
      expect(query).toContain(
        'BOUND(?mandateActiveStartDay) && ?mandateActiveStartDay <= "20260909"',
      );
      if (query.includes(`?uri > "${otherPerson}"`)) return [];
      if (query.includes(`?uri > "${person}"`)) return [candidate(otherPerson)];
      return [candidate(person), candidate(otherPerson)];
    }
    const own = { person: uri(query.includes(`<${otherPerson}>`) ? otherPerson : person) };
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [{ ...own, given: literal('Ada'), surname: literal('Rossi') }];
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return [
        {
          ...own,
          mandate: uri(`${camera}mandatoCamera.rdf/m1`),
          term: term(19),
          start: literal('20221013'),
        },
      ];
    if (query.includes('ocd:aderisce ?membership'))
      return [
        {
          ...own,
          org: uri(group),
          term: term(19),
          name: literal('Gruppo'),
          start: literal('20221013'),
        },
      ];
    throw new Error(`Unexpected member search request ${query}`);
  });
  const input = { chamber: 'camera' as const, limit: 1 };
  const first = await runToolContract(searchMembersTool, input);
  expect(expectParity(first)).toMatchObject({
    legislature_applied: 19,
    next_cursor: expect.any(String),
    items: [
      {
        member_id: 'camera:330001',
        name: 'Ada Rossi',
        current_chamber: 'camera',
        current_group: { key: 'camera:gr01', name: 'Gruppo' },
      },
    ],
  });
  const second = await runToolContract(searchMembersTool, {
    ...input,
    cursor: searchMembersTool.output.parse(first.structuredContent).next_cursor ?? undefined,
  });
  expect(expectParity(second)).toMatchObject({
    next_cursor: null,
    items: [{ member_id: 'camera:330002', name: 'Ada Rossi' }],
  });
  const beforeInvalid = requests.length;
  const invalid = await runToolContract(searchMembersTool, {
    ...input,
    query: 'Bianchi',
    cursor: searchMembersTool.output.parse(first.structuredContent).next_cursor ?? undefined,
  });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_cursor' } },
  });
  expect(resultText(invalid)).toContain('next_cursor');
  expect(requests).toHaveLength(beforeInvalid);
  const conflict = await runToolContract(searchMembersTool, {
    chamber: 'camera',
    current: true,
    legislature: 18,
  });
  expect(conflict.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_selector' } },
  });
  expect(resultText(conflict)).toContain('current legislature');
});

it('paginates Camera person IRIs without counting deputy mandate IRIs as separate people', async () => {
  const candidates = [person, deputy].map((value) => ({
    person: uri(value),
    uri: literal(value),
    last: literal('rossi'),
    first: literal('ada'),
  }));
  installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') return [];
    if (query.includes('ORDER BY DESC(?start) LIMIT 1')) return [{ term: term(19) }];
    if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri'))
      return query.includes('?person a foaf:Person') ? candidates.slice(0, 1) : candidates;
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [{ person: uri(person), given: literal('Ada'), surname: literal('Rossi') }];
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return [
        {
          person: uri(person),
          mandate: uri(`${camera}mandatoCamera.rdf/m301558_19`),
          term: term(19),
        },
      ];
    return [];
  });
  const result = await runToolContract(searchMembersTool, {
    chamber: 'camera',
    legislature: 19,
    limit: 1,
  });
  expect(expectParity(result)).toMatchObject({
    items: [{ member_id: 'camera:301558' }],
    next_cursor: null,
  });
});

it('returns a recoverable missing member and rejects invalid selectors before HTTP', async () => {
  const requests = installSparqlFixture(() => []);
  const missing = await runToolContract(getMemberTool, { member_id: 'senato:999999' });
  expect(expectParity(missing)).toMatchObject({
    key: 'senato:999999',
    found: false,
    notices: [{ code: 'member_not_found' }],
  });
  expect(resultText(missing)).toContain('itparl_search_members');
  const requestCount = requests.length;
  const invalid = await runToolContract(getMemberTool, { member_id: 'Ada Rossi' });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_selector' } },
  });
  expect(resultText(invalid)).toContain('identifiers');
  expect(requests).toHaveLength(requestCount);
});

// Distinct people keep the cached activity of one case out of the other.
it.each([
  [3, '330009'],
  [0, '330010'],
])(
  'counts signatures and %i questions without votes for an early legislature',
  async (questions, id) => {
    const historicalTerm = `${camera}legislatura.rdf/repubblica_07`;
    const own = { person: uri(`${camera}persona.rdf/p${id}`) };
    installSparqlFixture((query, chamber) => {
      if (chamber === 'senato' && query.includes('SELECT DISTINCT ?person ?target')) return [];
      expect(chamber).toBe('camera');
      if (query.includes('SELECT DISTINCT ?person ?given'))
        return [{ ...own, given: literal('Maria'), surname: literal('Verdi') }];
      if (query.includes('SELECT DISTINCT ?person ?mandate'))
        return [
          {
            ...own,
            mandate: uri(`${camera}mandatoCamera.rdf/m${id}_7`),
            term: uri(historicalTerm),
          },
        ];
      if (query.includes('SELECT DISTINCT ?person ?org')) return [];
      if (query.includes('SELECT ?root (MAX(IF(?role')) {
        expect(query).toContain(historicalTerm);
        return [
          { root: uri(`${camera}attocamera.rdf/ac07_102`), first: literal('1') },
          { root: uri(`${camera}attocamera.rdf/ac07_103`), first: literal('0') },
          { root: uri(`${camera}attocamera.rdf/ac07_104`), first: literal('0') },
        ];
      }
      // The Camera count sums one per distinct act, grouped by term: no match returns no row.
      if (query.includes('SELECT ?term (SUM(1) AS ?count)')) {
        expect(query).toContain('{ SELECT DISTINCT ?act ?term WHERE {');
        expect(query).toContain(historicalTerm);
        return questions ? [{ term: uri(historicalTerm), count: literal(String(questions)) }] : [];
      }
      throw new Error(`Unexpected historical activity request ${query}`);
    });
    const result = await runToolContract(getMemberTool, {
      member_id: `camera:${id}`,
      legislature: 7,
    });
    expect(expectParity(result)).toMatchObject({
      found: true,
      legislature_applied: 7,
      activity: { bills: { first_signatory: 1, co_signatory: 2 }, questions },
      notices: [{ code: 'activity_coverage', reference_topic: 'legislatures' }],
    });
    expect(result.structuredContent).not.toHaveProperty('activity.votes');
  },
);

it('returns a capped empty member page and rejects a group from the wrong chamber', async () => {
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
    expect(query).toContain('lavorati');
    return [];
  });
  const result = await runToolContract(searchMembersTool, {
    chamber: 'senato',
    query: 'Lavorati',
    limit: 101,
  });
  expect(expectParity(result)).toMatchObject({
    items: [],
    limit_applied: 100,
    next_cursor: null,
    notices: [{ code: 'limit_clamped' }, { code: 'no_matches', reference_topic: 'groups' }],
  });
  const beforeInvalid = requests.length;
  const invalid = await runToolContract(searchMembersTool, {
    chamber: 'senato',
    group_id: 'camera:gr01',
  });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_selector', field: 'group_id' } },
  });
  expect(resultText(invalid)).toContain('different chamber');
  expect(requests).toHaveLength(beforeInvalid);
});

it.each([
  ['gr01', [group]],
  ['gr99', []],
])('resolves the Camera group_id %s before searching its current members', async (key, orgs) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('camera');
    if (query.includes('ORDER BY DESC(?start) LIMIT 1')) return [{ term: term(19) }];
    if (query.includes('SELECT DISTINCT ?org')) {
      expect(query).toContain(
        `WHERE { GRAPH <${camera}> { ?org a ocd:gruppoParlamentare . FILTER(STRENDS(STR(?org), "/${key}")) } } LIMIT 2`,
      );
      return orgs.map((org) => ({ org: uri(org) }));
    }
    if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri')) {
      expect(query).toContain(`?adhesion ocd:rif_gruppoParlamentare <${group}> .`);
      expect(query).toContain(
        'BIND(STR(?groupActiveStart) AS ?groupActiveStartDay) BIND(IF(!BOUND(?groupActiveEnd), "", STR(?groupActiveEnd)) AS ?groupActiveEndDay)',
      );
      expect(query).toContain(
        'FILTER(BOUND(?groupActiveStartDay) && ?groupActiveStartDay <= "20261210" && (?groupActiveEndDay = "" || ?groupActiveEndDay >= "20261210"))',
      );
      return [];
    }
    throw new Error(`Unexpected group search request ${query}`);
  });
  const result = await runToolContract(searchMembersTool, {
    chamber: 'camera',
    group_id: `camera:${key}`,
    current: true,
  });
  if (orgs.length) {
    expect(expectParity(result)).toMatchObject({
      items: [],
      legislature_applied: 19,
      next_cursor: null,
      notices: [{ code: 'no_matches' }],
    });
    expect(requests.map(({ query }) => /SELECT DISTINCT \?\w+/u.exec(query)?.[0])).toEqual([
      'SELECT DISTINCT ?org',
      'SELECT DISTINCT ?person',
    ]);
  } else {
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_selector', field: 'group_id' } },
    });
    expect(resultText(result)).toContain('published group key');
  }
});

// Each case searches its own word, so the cached match check of one stays out of the other.
it.each([
  [true, 'rossi', ['camera:301558']],
  [false, 'ada', ['camera:301558', 'senato:4512']],
])(
  'checks a Senate row’s verified Camera counterpart against the search (Camera match: %s)',
  async (matches, word, keys) => {
    const requests = installSparqlFixture((query, chamber) => {
      const own = { person: uri(chamber === 'camera' ? person : senator) };
      if (query.includes('ORDER BY DESC(?start) LIMIT 1')) return [{ term: term(19) }];
      if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
      if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri'))
        return [{ ...own, last: literal('rossi'), first: literal('ada'), uri: literal(person) }];
      if (query.includes('SELECT ?p ?l ?f ?u'))
        return [{ p: uri(senator), l: literal('rossi'), f: literal('ada'), u: literal(senator) }];
      if (query.includes('SELECT DISTINCT ?person ?mandate ?target'))
        return [{ ...own, mandate: uri(`${senate}mandato/C_18_4512_1`), target: uri(deputy) }];
      if (query.includes('SELECT DISTINCT ?deputy ?person'))
        return [{ ...own, deputy: uri(deputy) }];
      if (query.includes('SELECT DISTINCT ?person WHERE { GRAPH')) {
        expect(chamber).toBe('camera');
        expect(query).toContain(`VALUES ?person { <${person}> }`);
        expect(query).toContain(`FILTER(?term = <${term(19).value}>)`);
        expect(query).toContain(
          'BIND(LCASE(STR(?given)) AS ?givenName) BIND(LCASE(STR(?surname)) AS ?surnameName)',
        );
        expect(query).toContain(
          `FILTER(CONTAINS(?givenName, "${word}") || CONTAINS(?surnameName, "${word}"))`,
        );
        return matches ? [own] : [];
      }
      if (query.includes('SELECT DISTINCT ?person ?given'))
        return [{ ...own, given: literal('Ada'), surname: literal('Rossi') }];
      return [];
    });
    const result = await runToolContract(searchMembersTool, {
      chamber: 'both',
      legislature: 19,
      query: word,
    });
    const data = searchMembersTool.output.parse(expectParity(result));
    expect(data.items.map(({ member_id }) => member_id)).toEqual(keys);
    expect(
      requests.filter(({ query }) => query.includes('SELECT DISTINCT ?person WHERE { GRAPH')),
    ).toHaveLength(1);
  },
);

it('keeps active Senate group search, cursor continuation, and hydration within the Senate GET URL budget', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
  const groupUri = `${senate}gruppo/33`;
  const firstSenator = `${senate}senatore/32586`;
  const secondSenator = `${senate}senatore/36386`;
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (senateGetUrlLength(query) > senateGetUrlMaxBytes)
      return new Response(null, { status: 403 });
    if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
    if (query.includes('STRENDS(STR(?org), "/33")')) return [{ org: uri(groupUri) }];
    if (query.includes('SELECT ?p ?l ?f ?u')) {
      expect(query).toContain(`<${groupUri}>`);
      expect(query).toContain('"2026-12-06"');
      if (query.includes(`?u>"${firstSenator}"`)) {
        return [
          {
            p: uri(secondSenator),
            l: literal('bizzotto'),
            f: literal('mara'),
            u: literal(secondSenator),
          },
        ];
      }
      return [
        {
          p: uri(firstSenator),
          l: literal('bergesio'),
          f: literal('giorgio maria'),
          u: literal(firstSenator),
        },
        {
          p: uri(secondSenator),
          l: literal('bizzotto'),
          f: literal('mara'),
          u: literal(secondSenator),
        },
      ];
    }
    if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
    const personUri = query.includes(`<${secondSenator}>`) ? secondSenator : firstSenator;
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return personUri === secondSenator
        ? [{ person: uri(secondSenator), given: literal('Mara'), surname: literal('Bizzotto') }]
        : [
            {
              person: uri(firstSenator),
              given: literal('Giorgio Maria'),
              surname: literal('Bergesio'),
            },
          ];
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return [
        {
          person: uri(personUri),
          mandate: uri(`${senate}mandato/S_19_${personUri.split('/').at(-1)}_1`),
          term: literal('19'),
          start: literal('2022-10-13'),
        },
      ];
    if (query.includes('SELECT DISTINCT ?person ?org'))
      return [
        {
          person: uri(personUri),
          org: uri(groupUri),
          term: literal('19'),
          name: literal("Lega Salvini Premier - Partito Sardo d'Azione"),
          start: literal('2022-10-18'),
        },
      ];
    throw new Error(`Unexpected Senate group search request ${query}`);
  });
  const args = {
    group_id: 'senato:33',
    legislature: 19,
    current: true,
    limit: 1,
  } as const;
  const page1 = expectParity(await runToolContract(searchMembersTool, args));
  expect(page1).toMatchObject({
    legislature_applied: 19,
    items: [
      {
        member_id: 'senato:32586',
        name: 'Giorgio Maria Bergesio',
        current_chamber: 'senato',
        current_group: {
          key: 'senato:33',
          name: "Lega Salvini Premier - Partito Sardo d'Azione",
        },
      },
    ],
    next_cursor: expect.any(String),
  });
  const page2 = expectParity(
    await runToolContract(searchMembersTool, { ...args, cursor: continuation(page1) }),
  );
  expect(page2).toMatchObject({
    items: [
      {
        member_id: 'senato:36386',
        name: 'Mara Bizzotto',
        current_chamber: 'senato',
      },
    ],
    next_cursor: null,
  });
  expect(requests.some(({ chamber }) => chamber === 'senato')).toBe(true);
  for (const { query } of requests) {
    expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
  }
});

it('batches Senate reverse crosswalk lookups and historical group searches within the GET URL budget', async () => {
  const deputies = Array.from(
    { length: 101 },
    (_, index) => `${camera}persona.rdf/pr${String(10_000_000_000_000 + index)}`,
  );
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') {
      if (senateGetUrlLength(query) > senateGetUrlMaxBytes)
        return new Response(null, { status: 403 });
      if (query.includes('SELECT DISTINCT ?person ?target')) return [];
      if (query.includes('STRENDS(STR(?org), "/33")')) return [{ org: uri(`${senate}gruppo/33`) }];
      if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
      if (query.includes('SELECT ?p ?l ?f ?u')) return [];
      throw new Error(`Unexpected Senate request ${query}`);
    }
    if (query.includes('ORDER BY DESC(?start) LIMIT 1')) return [{ term: term(19) }];
    if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri')) {
      const after = deputies.findIndex((value) => query.includes(`?uri > "${value}"`));
      return deputies.slice(after + 1, after + 26).map((value) => ({
        person: uri(value),
        last: literal('rossi'),
        first: literal('ada'),
        uri: literal(value),
      }));
    }
    const selected = deputies.filter((value) => query.includes(`<${value}>`));
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return selected.map((value) => ({
        person: uri(value),
        given: literal('Ada'),
        surname: literal('Rossi'),
      }));
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return selected.map((value) => ({
        person: uri(value),
        mandate: uri(`${camera}mandatoCamera.rdf/m${value.split('/pr').at(-1)}_17`),
        term: term(17),
      }));
    if (query.includes('SELECT DISTINCT ?person ?org')) return [];
    throw new Error(`Unexpected Camera request ${query}`);
  });

  const page = expectParity(
    await runToolContract(searchMembersTool, { chamber: 'camera', legislature: 17, limit: 100 }),
  );
  expect(page.items).toHaveLength(100);
  const senateLookups = requests.filter(
    ({ chamber, query }) =>
      chamber === 'senato' && query.includes('SELECT DISTINCT ?person ?target'),
  );
  expect(senateLookups.length).toBeGreaterThan(1);

  const historical = expectParity(
    await runToolContract(searchMembersTool, {
      chamber: 'senato',
      group_id: 'senato:33',
      legislature: 18,
      query: 'Borghesi',
    }),
  );
  expect(historical).toMatchObject({ items: [], legislature_applied: 18, next_cursor: null });
  const historicalCandidateQuery = requests.find(
    ({ chamber, query }) => chamber === 'senato' && query.includes('SELECT ?p ?l ?f ?u'),
  );
  expect(historicalCandidateQuery?.query).toContain('BOUND(?gt)');
  expect(historicalCandidateQuery?.query).toContain('STR(?gs)<=STR(?me)');

  for (const { chamber, query } of requests) {
    if (chamber === 'senato') {
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
    }
  }
});

it('falls back to decoded Camera government rdfs:label when incaricoGovernativo is absent', async () => {
  const salvini = `${camera}persona.rdf/p302741`;
  const g142 = `${camera}governo.rdf/g142`;
  const g202 = `${camera}governo.rdf/g202`;
  installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') return [];
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [{ person: uri(salvini), given: literal('Matteo'), surname: literal('Salvini') }];
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return [
        {
          person: uri(salvini),
          mandate: uri(`${camera}mandatoCamera.rdf/m302741_18`),
          term: term(18),
          start: literal('20180323'),
          end: literal('20180614'),
        },
      ];
    if (query.includes('ocd:aderisce ?membership') || query.includes('ocd:membro ?membership'))
      return [];
    if (query.includes('?post a ocd:membroGoverno')) {
      expect(query).toContain('OPTIONAL { ?post rdfs:label ?label }');
      return [
        {
          person: uri(salvini),
          org: uri(g142),
          term: term(18),
          role: literal('Ministro incaricato'),
          label: literal('Ministro dell&#39;Interno (31.05.2018-04.09.2019)'),
          start: literal('20180531'),
          end: literal('20190904'),
        },
        {
          person: uri(salvini),
          org: uri(g142),
          term: term(18),
          label: literal('Ministro dell&#39;Interno (31.05.2018-04.09.2019)'),
          start: literal('20180531'),
          end: literal('20190904'),
        },
        {
          person: uri(salvini),
          org: uri(g202),
          term: term(19),
          label: literal('Vicepresidente del Consiglio dei ministri (23.10.2022)'),
          start: literal('20221023'),
        },
        {
          person: uri(salvini),
          org: uri(g202),
          term: term(19),
          label: literal(
            'Ministro delle Infrastrutture e della mobilità sostenibili (23.10.2022-11.11.2022)',
          ),
          start: literal('20221023'),
          end: literal('20221111'),
        },
        {
          person: uri(salvini),
          org: uri(g202),
          term: term(19),
          label: literal('Sottosegretario di Stato'),
          start: literal('20221112'),
        },
        {
          person: uri(salvini),
          org: uri(g202),
          term: term(19),
          label: literal('   '),
          start: literal('20221113'),
        },
      ];
    }
    throw new Error(`Unexpected Camera government request ${query}`);
  });
  const profile = expectParity(
    await runToolContract(getMemberTool, { member_id: 'camera:302741' }),
  );
  expect(profile).toMatchObject({
    found: true,
    member_id: 'camera:302741',
    government_posts: [
      {
        key: g142,
        legislature: 18,
        role: 'Ministro incaricato',
        start_on: '2018-05-31',
        end_on: '2019-09-04',
      },
      {
        key: g142,
        legislature: 18,
        role: "Ministro dell'Interno",
        start_on: '2018-05-31',
        end_on: '2019-09-04',
      },
      {
        key: g202,
        legislature: 19,
        role: 'Vicepresidente del Consiglio dei ministri',
        start_on: '2022-10-23',
      },
      {
        key: g202,
        legislature: 19,
        role: 'Ministro delle Infrastrutture e della mobilità sostenibili',
        start_on: '2022-10-23',
        end_on: '2022-11-11',
      },
      {
        key: g202,
        legislature: 19,
        role: 'Sottosegretario di Stato',
        start_on: '2022-11-12',
      },
      {
        key: g202,
        legislature: 19,
        start_on: '2022-11-13',
      },
    ],
  });
  expect(profile.government_posts).not.toHaveProperty('5.role');
});

it('resolves Senate current_group on today for renamed groups while preserving detail history and ambiguity guards', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
  const casellati = `${senate}senatore/32`;
  const borghi = `${senate}senatore/29293`;
  const historical = `${senate}senatore/10001`;
  const ambiguous = `${senate}senatore/10002`;
  const group56 = `${senate}gruppo/56`;
  const group49 = `${senate}gruppo/49`;
  const group91 = `${senate}gruppo/91`;
  const group92 = `${senate}gruppo/92`;

  installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
    if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
    if (query.includes('SELECT ?p ?l ?f ?u'))
      return [
        {
          p: uri(casellati),
          l: literal('alberti casellati'),
          f: literal('maria elisabetta'),
          u: literal(casellati),
        },
        {
          p: uri(borghi),
          l: literal('borghi'),
          f: literal('enrico'),
          u: literal(borghi),
        },
        {
          p: uri(historical),
          l: literal('storico'),
          f: literal('paolo'),
          u: literal(historical),
        },
        {
          p: uri(ambiguous),
          l: literal('doppio'),
          f: literal('luca'),
          u: literal(ambiguous),
        },
      ];
    if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [
        {
          person: uri(casellati),
          given: literal('Maria Elisabetta'),
          surname: literal('Alberti Casellati'),
        },
        { person: uri(borghi), given: literal('Enrico'), surname: literal('Borghi') },
        { person: uri(historical), given: literal('Paolo'), surname: literal('Storico') },
        { person: uri(ambiguous), given: literal('Luca'), surname: literal('Doppio') },
      ].filter((row) => query.includes(`<${row.person.value}>`));
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return [
        {
          person: uri(casellati),
          mandate: uri(`${senate}mandato/S_19_32_1`),
          term: literal('19'),
          start: literal('2022-10-13'),
        },
        {
          person: uri(borghi),
          mandate: uri(`${senate}mandato/S_19_29293_1`),
          term: literal('19'),
          start: literal('2022-10-13'),
        },
        {
          person: uri(historical),
          mandate: uri(`${senate}mandato/S_18_10001_1`),
          term: literal('18'),
          start: literal('2018-03-23'),
          end: literal('2022-10-12'),
        },
        {
          person: uri(ambiguous),
          mandate: uri(`${senate}mandato/S_19_10002_1`),
          term: literal('19'),
          start: literal('2022-10-13'),
        },
      ].filter((row) => query.includes(`<${row.person.value}>`));
    if (query.includes('ocd:aderisce ?membership')) {
      const activeOnToday = query.includes('STR(?nameStart) <= "2026-12-06"');
      const rows = [
        ...(activeOnToday
          ? []
          : [
              {
                person: uri(casellati),
                org: uri(group56),
                term: literal('19'),
                name: literal('Forza Italia Berlusconi Presidente'),
                start: literal('2022-10-18'),
              },
              {
                person: uri(borghi),
                org: uri(group91),
                term: literal('19'),
                name: literal('Italia Viva - Il Centro - Renew Europe'),
                start: literal('2025-03-04'),
              },
            ]),
        {
          person: uri(casellati),
          org: uri(group56),
          term: literal('19'),
          name: literal('Forza Italia - Berlusconi Presidente - PPE'),
          start: literal('2022-10-18'),
        },
        {
          person: uri(borghi),
          org: uri(group49),
          term: literal('19'),
          name: literal('Partito Democratico - Italia Democratica e Progressista'),
          start: literal('2022-10-18'),
          end: literal('2023-04-25'),
        },
        {
          person: uri(borghi),
          org: uri(group91),
          term: literal('19'),
          name: literal('Italia Viva - Casa Riformista'),
          start: literal('2025-03-04'),
        },
        {
          person: uri(historical),
          org: uri(group56),
          term: literal('18'),
          name: literal('Forza Italia - Berlusconi Presidente - PPE'),
          start: literal('2018-03-27'),
          end: literal('2022-10-12'),
        },
        {
          person: uri(ambiguous),
          org: uri(group91),
          term: literal('19'),
          name: literal('Italia Viva - Casa Riformista'),
          start: literal('2022-10-18'),
        },
        {
          person: uri(ambiguous),
          org: uri(group92),
          term: literal('19'),
          name: literal("Civici d'Italia - UDC - Noi Moderati"),
          start: literal('2022-10-18'),
        },
      ];
      return rows.filter((row) => query.includes(`<${row.person.value}>`));
    }
    if (query.includes('osr:commissione ?org')) return [];
    throw new Error(`Unexpected Senate renamed-group request ${query}`);
  });

  const search = expectParity(
    await runToolContract(searchMembersTool, { chamber: 'senato', query: 'a', limit: 10 }),
  );
  expect(search.items).toEqual([
    expect.objectContaining({
      member_id: 'senato:32',
      current_chamber: 'senato',
      current_group: {
        key: 'senato:56',
        name: 'Forza Italia - Berlusconi Presidente - PPE',
      },
    }),
    expect.objectContaining({
      member_id: 'senato:29293',
      current_chamber: 'senato',
      current_group: {
        key: 'senato:91',
        name: 'Italia Viva - Casa Riformista',
      },
    }),
    expect.objectContaining({
      member_id: 'senato:10001',
    }),
    expect.objectContaining({
      member_id: 'senato:10002',
      current_chamber: 'senato',
    }),
  ]);
  expect(search.items).not.toHaveProperty('2.current_chamber');
  expect(search.items).not.toHaveProperty('2.current_group');
  expect(search.items).not.toHaveProperty('3.current_group');

  const detail = expectParity(await runToolContract(getMemberTool, { member_id: 'senato:32' }));
  expect(detail).toMatchObject({
    found: true,
    member_id: 'senato:32',
    group_adhesions: [
      { key: 'senato:56', legislature: 19, name: 'Forza Italia Berlusconi Presidente' },
      { key: 'senato:56', legislature: 19, name: 'Forza Italia - Berlusconi Presidente - PPE' },
    ],
  });
});

/** Keep only the variables a SELECT projects, as the endpoint does. */
function projected(query: string, rows: Record<string, { type: string; value: string }>[]) {
  const head = /SELECT DISTINCT ((?:\?\w+\s+)+)WHERE/u.exec(query)?.[1] ?? '';
  const vars = new Set(head.match(/\?\w+/gu)?.map((name) => name.slice(1)));
  return rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([key]) => vars.has(key))),
  );
}

describe('Senate organization renames in itparl_get_member (#43)', () => {
  it('splits renamed group and committee adhesions at each rename and keeps the adhesion edges', async () => {
    const own = { person: uri(`${senate}senatore/29406`) };
    const azione = 'Azione-ItaliaViva-RenewEurope';
    const centro = 'Italia Viva - Il Centro - Renew Europe';
    const riformista = 'Italia Viva - Casa Riformista';
    const ccd = 'Centro Cristiano Democratico';
    const fcd = 'Federazione Cristiano Democratica - CCD';
    const cdl = "CCD-Cristiani Democratici per la liberta'";
    const infanzia = "Commissione parlamentare per l'infanzia";
    const adolescenza = "Commissione parlamentare per l'infanzia e l'adolescenza";
    const antimafia = "Commissione parlamentare d'inchiesta sul fenomeno della mafia";
    const prima = '1ª Commissione permanente';
    const adhesion = (org: string, term: string, role: string, start: string, end?: string) => ({
      ...own,
      org: uri(`${senate}${org}`),
      term: literal(term),
      role: literal(role),
      start: literal(start),
      ...(end && { end: literal(end) }),
    });
    /** One published row per [name, nameStart, nameEnd?] the adhesion's organization carried. */
    const named = (base: ReturnType<typeof adhesion>, names: [string, string, string?][]) =>
      names.map(([name, from, to]) => ({
        ...base,
        name: literal(name),
        nameStart: literal(from),
        ...(to && { nameEnd: literal(to) }),
      }));
    const secretary = adhesion('gruppo/91', '19', 'Segretario', '2022-10-19');
    const oneDay = adhesion('gruppo/91', '19', 'Membro', '2022-10-18', '2022-10-18');
    const edges = adhesion('gruppo/91', '19', 'Membro', '2023-11-08', '2026-06-15');
    const returning = adhesion('gruppo/26', '13', 'Membro', '1996-05-01', '2001-05-29');
    const groups = [
      ...named(secretary, [
        [riformista, '2026-06-15'],
        [azione, '2022-10-13', '2023-11-08'],
        [centro, '2023-11-09', '2026-06-14'],
      ]),
      ...named(oneDay, [[azione, '2022-10-13', '2023-11-08']]),
      ...named(edges, [
        [centro, '2023-11-09', '2026-06-14'],
        [riformista, '2026-06-15'],
        [azione, '2022-10-13', '2023-11-08'],
      ]),
      ...named(returning, [
        [ccd, '1994-04-15', '1996-05-08'],
        [fcd, '1996-05-09', '1998-04-20'],
        [fcd, '1996-05-09', '1998-04-20'],
        [cdl, '1998-04-21', '1998-07-20'],
        [ccd, '1998-07-21', '2001-05-29'],
      ]),
    ];
    const childhood = adhesion('commissione/4-27', '16', 'Membro', '2008-06-04', '2013-03-14');
    const inquiry = adhesion('commissione/4-53', '16', 'Membro', '2008-11-05', '2013-03-14');
    const first = adhesion('commissione/0-1', '5', 'Membro', '1968-06-05', '1972-05-24');
    const fourteenth = adhesion('commissione/0-14', '18', 'Membro', '2018-06-21', '2022-10-13');
    const overlap = adhesion('commissione/4-99', '19', 'Membro', '2023-01-10');
    const committees = [
      ...named(childhood, [
        [adolescenza, '2009-08-03', '2013-03-14'],
        [infanzia, '2001-04-02', '2009-08-02'],
      ]),
      ...named(inquiry, [[antimafia, '2008-11-11', '2013-03-14']]),
      ...named(first, [
        [prima, '1971-10-01', '2022-10-12'],
        [prima, '1948-05-08', '1971-09-30'],
      ]),
      ...named(fourteenth, [
        ['14ª Commissione permanente', '2018-03-23', '2022-10-12'],
        ['4ª Commissione permanente', '2022-10-13'],
      ]),
      ...named(overlap, [
        ['Comitato A', '2022-11-01', '2023-12-31'],
        ['Comitato B', '2023-06-01'],
      ]),
    ];
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('senato');
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
      if (query.includes('SELECT DISTINCT ?person ?given'))
        return [{ ...own, given: literal('Silvia'), surname: literal('Fregolent') }];
      if (query.includes('SELECT DISTINCT ?person ?mandate'))
        return [
          {
            ...own,
            mandate: uri(`${senate}mandato/S_19_29406_1`),
            term: literal('19'),
            start: literal('2022-10-13'),
          },
        ];
      if (query.includes('osr:gruppo ?org')) return projected(query, groups);
      if (query.includes('osr:commissione ?org')) return projected(query, committees);
      throw new Error(`Unexpected renamed-organization request ${query}`);
    });

    const result = expectParity(
      await runToolContract(getMemberTool, { member_id: 'senato:29406' }),
    );
    /** An expected row: [legislature, organization, name, start_on, end_on?], role Membro. */
    const row = (
      [legislature, org, name, start_on, end_on]: [number, string, string, string, string?],
      role = 'Membro',
    ) => ({
      chamber: 'senato',
      legislature,
      key: `senato:${org}`,
      name,
      role,
      start_on,
      ...(end_on && { end_on }),
    });
    expect(result.group_adhesions).toEqual([
      row([19, '91', azione, '2022-10-19', '2023-11-08'], 'Segretario'),
      row([19, '91', centro, '2023-11-09', '2026-06-14'], 'Segretario'),
      row([19, '91', riformista, '2026-06-15'], 'Segretario'),
      row([19, '91', azione, '2022-10-18', '2022-10-18']),
      row([19, '91', azione, '2023-11-08', '2023-11-08']),
      row([19, '91', centro, '2023-11-09', '2026-06-14']),
      row([19, '91', riformista, '2026-06-15', '2026-06-15']),
      row([13, '26', ccd, '1996-05-01', '1996-05-08']),
      row([13, '26', fcd, '1996-05-09', '1998-04-20']),
      row([13, '26', cdl, '1998-04-21', '1998-07-20']),
      row([13, '26', ccd, '1998-07-21', '2001-05-29']),
    ]);
    expect(result.committee_memberships).toEqual([
      row([16, '4-27', infanzia, '2008-06-04', '2009-08-02']),
      row([16, '4-27', adolescenza, '2009-08-03', '2013-03-14']),
      row([16, '4-53', antimafia, '2008-11-05', '2013-03-14']),
      row([5, '0-1', prima, '1968-06-05', '1972-05-24']),
      row([18, '0-14', '14ª Commissione permanente', '2018-06-21', '2022-10-12']),
      row([18, '0-14', '4ª Commissione permanente', '2022-10-13', '2022-10-13']),
      row([19, '4-99', 'Comitato A', '2023-01-10', '2023-12-31']),
      row([19, '4-99', 'Comitato B', '2023-06-01']),
    ]);
    expect(
      requests
        .filter(({ query }) => /osr:(?:gruppo|commissione) \?org/u.test(query))
        .every(({ query }) => /SELECT DISTINCT \?person [^{]*\?nameStart \?nameEnd/u.test(query)),
    ).toBe(true);
  });
});

describe('itparl_get_member activity across merged Senate iters (#46)', () => {
  it('counts a phase shared by merged iters once and a Senate co-signature as co-signatory', async () => {
    const own = { person: uri(`${senate}senatore/32645`) };
    const iter = (id: number) => uri(`${senate}iterDdl/${id}`);
    installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('senato');
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
      if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
      if (query.includes('SELECT DISTINCT ?person ?given'))
        return [{ ...own, given: literal('Giulia'), surname: literal('Bianchi') }];
      if (query.includes('SELECT DISTINCT ?person ?mandate'))
        return [
          {
            ...own,
            mandate: uri(`${senate}mandato/S_19_32645_1`),
            term: literal('19'),
            start: literal('2022-10-13'),
          },
        ];
      if (query.includes('osr:gruppo ?org') || query.includes('osr:commissione ?org')) return [];
      if (query.includes('osr:senatore ?senator'))
        return [
          { root: iter(52019), key: literal('S.427'), first: literal('1') },
          ...[52019, 52731, 53104, 53107].map((id) => ({
            root: iter(id),
            key: literal('C.2197'),
            first: literal('1'),
          })),
          { root: iter(61000), key: literal('S.900') },
        ];
      if (query.includes('?published')) return [];
      if (query.includes('?act')) return [{ count: literal('0') }];
      throw new Error(`Unexpected member activity request ${query}`);
    });
    const result = await runToolContract(getMemberTool, {
      member_id: 'senato:32645',
      legislature: 19,
    });
    expect(expectParity(result)).toMatchObject({
      found: true,
      legislature_applied: 19,
      activity: { bills: { first_signatory: 1, co_signatory: 1 }, questions: 0 },
    });
  });
});

it('strips Camera government label date suffixes in linear thread CPU time on adversarial inputs', {
  timeout: 0,
}, () => {
  const shapes: { name: string; build: (size: number) => string }[] = [
    {
      name: 'unclosed-open-parens',
      build: (size) => ' ('.repeat(Math.ceil(size / 2)).slice(0, size),
    },
    {
      name: 'long-digit-run',
      build: (size) => ` (${'9'.repeat(Math.max(0, size - 2))}`,
    },
    {
      name: 'section-newline',
      build: (size) => `${'§1 x'.repeat(Math.ceil(size / 4)).slice(0, size)}\ny`,
    },
    {
      name: 'spaces-crlf',
      build: (size) => '  \r\n'.repeat(Math.ceil(size / 4)).slice(0, size),
    },
  ];
  const baseSize = 5_000;
  const largerSizes = [20_000, 80_000, 320_000] as const;
  const iterations = 10;
  const maxSingleRunUs = 50_000;

  const measureCpuUs = (input: string) => {
    const start = process.threadCpuUsage();
    let last: string | undefined;
    for (let i = 0; i < iterations; i += 1) {
      last = governmentRole(undefined, input);
    }
    const elapsed = process.threadCpuUsage(start);
    expect(last === undefined || typeof last === 'string').toBe(true);
    return (elapsed.user + elapsed.system) / iterations;
  };

  for (const shape of shapes) {
    // Warm up JIT and regex compilation before timing.
    governmentRole(undefined, shape.build(baseSize));
    const baseInput = shape.build(baseSize);
    for (const size of largerSizes) {
      const largeInput = shape.build(size);
      const baseUs = measureCpuUs(baseInput);
      const largeUs = measureCpuUs(largeInput);
      expect(largeUs, `${shape.name}@${size} CPU µs`).toBeLessThan(maxSingleRunUs);
      if (size === 320_000) {
        const ratio = largeUs / Math.max(baseUs, 10);
        expect(
          ratio,
          `${shape.name} 64x ratio (${baseUs.toFixed(1)}us -> ${largeUs.toFixed(1)}us)`,
        ).toBeLessThan(256);
      }
    }
  }
});

it('caps Senate multi-word member queries within the GET URL budget and enforces dropped terms client-side (#32)', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
  const groupUri = `${senate}gruppo/33`;
  const trueMatch1 = {
    uri: `${senate}senatore/32001`,
    last: 'alberti casellati',
    first: 'maria elisabetta',
    given: 'Maria Elisabetta',
    surname: 'Alberti Casellati',
  };
  const trueMatch2 = {
    uri: `${senate}senatore/32002`,
    last: 'alberti casellati rossi',
    first: 'anna maria elisabetta giovanna',
    given: 'Anna Maria Elisabetta Giovanna',
    surname: 'Alberti Casellati Rossi',
  };
  const trueMatch3 = {
    uri: `${senate}senatore/32099`,
    last: 'alberti casellati rossi',
    first: 'paola maria elisabetta giovanna',
    given: 'Paola Maria Elisabetta Giovanna',
    surname: 'Alberti Casellati Rossi',
  };
  // 26 decoys sorted between trueMatch2 and trueMatch3 that satisfy the longest SPARQL prefilters
  // ("casellati", "elisabetta", "giovanna") while omitting the shorter dropped term "maria".
  const decoys = Array.from({ length: 26 }, (_, i) => ({
    uri: `${senate}senatore/${32010 + i}`,
    last: 'alberti casellati rossi',
    first: `elisabetta giovanna ${String(i).padStart(2, '0')}`,
    given: `Elisabetta Giovanna ${String(i).padStart(2, '0')}`,
    surname: 'Alberti Casellati Rossi',
  }));
  const allRows = [trueMatch1, trueMatch2, ...decoys, trueMatch3];
  const candidateRows = (query: string, pool: readonly (typeof trueMatch1)[]) => {
    // Emulate SPARQL CONTAINS prefilter terms present in the query, plus keyset continuation.
    const containsMatches = [...query.matchAll(/CONTAINS\([^,]+,\s*"([^"]+)"\)/gu)].map(
      (m) => m[1]!,
    );
    const filtered = pool.filter((entry) => {
      const full = `${entry.first} ${entry.last}`;
      return containsMatches.every((word) => full.includes(word));
    });
    const uriMatch = /\?u>"([^"]+)"/u.exec(query)?.[1];
    const startIndex = uriMatch ? filtered.findIndex((entry) => entry.uri === uriMatch) + 1 : 0;
    return filtered.slice(startIndex, startIndex + 25).map((entry) => ({
      p: uri(entry.uri),
      l: literal(entry.last),
      f: literal(entry.first),
      u: literal(entry.uri),
    }));
  };
  const requests = installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (senateGetUrlLength(query) > senateGetUrlMaxBytes)
      return new Response(null, { status: 403 });
    if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
    if (query.includes('STRENDS(STR(?org), "/33")')) return [{ org: uri(groupUri) }];
    if (query.includes('SELECT ?p ?l ?f ?u')) {
      return candidateRows(query, allRows);
    }
    if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
    const selected = allRows.filter((entry) => query.includes(`<${entry.uri}>`));
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return selected.map((entry) => ({
        person: uri(entry.uri),
        given: literal(entry.given),
        surname: literal(entry.surname),
      }));
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return selected.map((entry) => ({
        person: uri(entry.uri),
        mandate: uri(`${senate}mandato/S_19_${entry.uri.split('/').at(-1)}_1`),
        term: literal('19'),
        start: literal('2022-10-13'),
      }));
    if (query.includes('SELECT DISTINCT ?person ?org'))
      return selected.map((entry) => ({
        person: uri(entry.uri),
        org: uri(groupUri),
        term: literal('19'),
        name: literal('Forza Italia'),
        start: literal('2022-10-18'),
      }));
    throw new Error(`Unexpected Senate multi-word request ${query}`);
  });

  // 4-word query + group_id + legislature + current + cursor continuation
  const fourWordArgs = {
    chamber: 'senato' as const,
    group_id: 'senato:33',
    legislature: 19,
    current: true,
    query: 'Maria Elisabetta Alberti Casellati',
    limit: 1,
  };
  const fourPage1 = expectParity(await runToolContract(searchMembersTool, fourWordArgs));
  expect(fourPage1).toMatchObject({
    items: [{ member_id: 'senato:32001' }],
    next_cursor: expect.any(String),
  });
  const fourPage2 = expectParity(
    await runToolContract(searchMembersTool, { ...fourWordArgs, cursor: continuation(fourPage1) }),
  );
  expect(fourPage2).toMatchObject({
    items: [{ member_id: 'senato:32002' }],
    next_cursor: expect.any(String),
  });

  // 6-word query + group_id + legislature + current + cursor continuation across decoys
  const sixWordArgs = {
    chamber: 'senato' as const,
    group_id: 'senato:33',
    legislature: 19,
    current: true,
    query: 'Maria Elisabetta Giovanna Alberti Casellati Rossi',
    limit: 1,
  };
  const sixPage1 = expectParity(await runToolContract(searchMembersTool, sixWordArgs));
  expect(sixPage1).toMatchObject({
    items: [{ member_id: 'senato:32002' }],
    next_cursor: expect.any(String),
  });
  const sixPage2 = expectParity(
    await runToolContract(searchMembersTool, { ...sixWordArgs, cursor: continuation(sixPage1) }),
  );
  expect(sixPage2).toMatchObject({
    items: [{ member_id: 'senato:32099' }],
    next_cursor: null,
  });

  expect(requests.length).toBeGreaterThan(0);
  for (const { query } of requests) {
    expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
  }
});

it('emits and persists partial_current_term_coverage on member searches and rejects tampered cursors (#55)', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-02-01T12:00:00Z'));
  const senA = `${senate}senatore/37701`;
  const senB = `${senate}senatore/37702`;
  const partialTermNotice = expect.objectContaining({
    code: 'partial_current_term_coverage',
    message: expect.stringMatching(/Current legislature 19.*Senate.*Camera/u),
    reference_topic: 'legislatures',
  });

  // 1. Empty default search emits partial_current_term_coverage when Camera fails discovery.
  installSparqlFixture((query, chamber) => {
    if (isCurrentTermDiscovery(query)) {
      return chamber === 'camera'
        ? new Response(null, { status: 503, headers: { 'retry-after': '3600' } })
        : [{ term: literal('19') }];
    }
    return [];
  });
  const empty = expectParity(await runToolContract(searchMembersTool, { limit: 1 }));
  expect(empty).toMatchObject({
    items: [],
    legislature_applied: 19,
    notices: expect.arrayContaining([
      partialTermNotice,
      expect.objectContaining({ code: 'no_matches' }),
    ]),
  });

  // 2. Paginated default search and { legislature: 19, current: true } emit and persist the notice,
  //    while { legislature: 19, current: false } and { legislature: 19 } do not.
  vi.setSystemTime(new Date('2027-02-03T12:00:00Z'));
  let cameraDown = true;
  const rows = [
    { uri: senA, last: 'bianchi', first: 'ada', given: 'Ada', surname: 'Bianchi' },
    { uri: senB, last: 'verdi', first: 'bruno', given: 'Bruno', surname: 'Verdi' },
  ];
  const requests = installSparqlFixture((query, chamber) => {
    if (isCurrentTermDiscovery(query)) {
      if (chamber === 'camera' && cameraDown)
        return new Response(null, { status: 503, headers: { 'retry-after': '3600' } });
      return [{ term: chamber === 'senato' ? literal('19') : term(18) }];
    }
    if (chamber === 'camera') return [];
    if (query.includes('SELECT ?p ?l ?f ?u')) {
      const slice = query.includes(`?u>"${senA}"`) ? rows.slice(1) : rows;
      return slice.map((r) => ({
        p: uri(r.uri),
        l: literal(r.last),
        f: literal(r.first),
        u: literal(r.uri),
      }));
    }
    if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
    const selected = rows.filter((r) => query.includes(`<${r.uri}>`));
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return selected.map((r) => ({
        person: uri(r.uri),
        given: literal(r.given),
        surname: literal(r.surname),
      }));
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return selected.map((r) => ({
        person: uri(r.uri),
        mandate: uri(`${senate}mandato/S_19_${r.uri.split('/').at(-1)}_1`),
        term: literal('19'),
        start: literal('2022-10-13'),
      }));
    if (query.includes('SELECT DISTINCT ?person ?org')) return [];
    return [];
  });

  const defaultPage1 = expectParity(await runToolContract(searchMembersTool, { limit: 1 }));
  expect(defaultPage1).toMatchObject({
    items: [{ member_id: 'senato:37701' }],
    legislature_applied: 19,
    notices: [partialTermNotice],
  });

  const explicitCurrentPage1 = expectParity(
    await runToolContract(searchMembersTool, { legislature: 19, current: true, limit: 1 }),
  );
  expect(explicitCurrentPage1).toMatchObject({
    items: [{ member_id: 'senato:37701' }],
    legislature_applied: 19,
    notices: [partialTermNotice],
  });

  const explicitNotCurrent = expectParity(
    await runToolContract(searchMembersTool, { legislature: 19, current: false, limit: 1 }),
  );
  expect(explicitNotCurrent.notices).not.toContainEqual(partialTermNotice);

  const explicitOmittedCurrent = expectParity(
    await runToolContract(searchMembersTool, { legislature: 19, limit: 1 }),
  );
  expect(explicitOmittedCurrent.notices).not.toContainEqual(partialTermNotice);

  // Camera recovers with disagreeing term 18: continuations retain the notice with 0 discovery calls.
  cameraDown = false;
  requests.length = 0;
  const defaultPage2 = expectParity(
    await runToolContract(searchMembersTool, { limit: 1, cursor: continuation(defaultPage1) }),
  );
  expect(defaultPage2).toMatchObject({
    items: [{ member_id: 'senato:37702' }],
    next_cursor: null,
    legislature_applied: 19,
    notices: [partialTermNotice],
  });
  const explicitCurrentPage2 = expectParity(
    await runToolContract(searchMembersTool, {
      legislature: 19,
      current: true,
      limit: 1,
      cursor: continuation(explicitCurrentPage1),
    }),
  );
  expect(explicitCurrentPage2).toMatchObject({
    items: [{ member_id: 'senato:37702' }],
    next_cursor: null,
    legislature_applied: 19,
    notices: [partialTermNotice],
  });
  expect(requests.some(({ query }) => isCurrentTermDiscovery(query))).toBe(false);

  // 3. Tampered cursors carrying termSourceMissing are rejected with invalid_cursor and 0 upstream requests.
  requests.length = 0;
  const tamperedCases = [
    {
      input: { legislature: 19, current: false, limit: 1 },
      filters: {
        query: [],
        chamber: 'both',
        legislature: 19,
        group_id: undefined,
        current: false,
        active: false,
      },
      after: {
        term: 19,
        currentTerm: 19,
        today: '2027-02-03',
        senato: ['bianchi', 'ada', 'senato:37701'],
        termSourceMissing: 'camera',
      },
    },
    {
      input: { legislature: 19, limit: 1 },
      filters: {
        query: [],
        chamber: 'both',
        legislature: 19,
        group_id: undefined,
        current: undefined,
        active: false,
      },
      after: {
        term: 19,
        currentTerm: 19,
        today: '2027-02-03',
        senato: ['bianchi', 'ada', 'senato:37701'],
        termSourceMissing: 'camera',
      },
    },
    {
      input: { chamber: 'senato' as const, limit: 1 },
      filters: {
        query: [],
        chamber: 'senato',
        legislature: undefined,
        group_id: undefined,
        current: undefined,
        active: true,
      },
      after: {
        term: 19,
        currentTerm: 19,
        today: '2027-02-03',
        senato: ['bianchi', 'ada', 'senato:37701'],
        termSourceMissing: 'camera',
      },
    },
    {
      input: { chamber: 'both' as const, group_id: 'senato:33', limit: 1 },
      filters: {
        query: [],
        chamber: 'both',
        legislature: undefined,
        group_id: 'senato:33',
        current: undefined,
        active: false,
      },
      after: {
        currentTerm: 19,
        today: '2027-02-03',
        senato: ['bianchi', 'ada', 'senato:37701'],
        termSourceMissing: 'camera',
      },
    },
    {
      input: { limit: 1 },
      filters: {
        query: [],
        chamber: 'both',
        legislature: undefined,
        group_id: undefined,
        current: undefined,
        active: true,
      },
      after: {
        term: 12,
        currentTerm: 12,
        today: '2027-02-03',
        senato: ['bianchi', 'ada', 'senato:37701'],
        termSourceMissing: 'camera',
      },
    },
  ];
  for (const { input, filters, after } of tamperedCases) {
    const cursor = encodeCursor('itparl_search_members', filters, after);
    const rejected = await runToolContract(searchMembersTool, { ...input, cursor });
    expect(rejected).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
    });
  }
  expect(requests).toHaveLength(0);

  // 4. Pre-existing cursor without termSourceMissing remains valid.
  const legacyCursor = encodeCursor(
    'itparl_search_members',
    {
      query: [],
      chamber: 'both',
      legislature: undefined,
      group_id: undefined,
      current: undefined,
      active: true,
    },
    {
      term: 19,
      currentTerm: 19,
      today: '2027-02-03',
      senato: ['bianchi', 'ada', 'senato:37701'],
    },
  );
  const legacyPage = expectParity(
    await runToolContract(searchMembersTool, { limit: 1, cursor: legacyCursor }),
  );
  expect(legacyPage).toMatchObject({
    items: [{ member_id: 'senato:37702' }],
    notices: [],
  });
});

it('classifies unrecognized upstream member URIs as upstream_invalid_response and degrades two-chamber searches', async () => {
  const validDeputy = `${camera}persona.rdf/p37751`;
  const validSenator = `${senate}senatore/37752`;

  // 1. Malformed Senate ?p URI: single-chamber fails upstream_invalid_response; two-chamber degrades to Camera.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-02-05T12:00:00Z'));
  installSparqlFixture((query, chamber) => {
    if (query.includes('ORDER BY DESC(?start) LIMIT 1')) return [{ term: term(19) }];
    if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
    if (chamber === 'senato') {
      if (query.includes('SELECT ?p ?l ?f ?u'))
        return [
          {
            p: uri(`${senate}senatore/not-a-number`),
            l: literal('malformatosenato'),
            f: literal('ada'),
            u: literal(`${senate}senatore/not-a-number`),
          },
        ];
      return [];
    }
    if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri'))
      return [
        {
          person: uri(validDeputy),
          last: literal('malformatosenato'),
          first: literal('ada'),
          uri: literal(validDeputy),
        },
      ];
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [
        { person: uri(validDeputy), given: literal('Ada'), surname: literal('Malformatosenato') },
      ];
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return [
        {
          person: uri(validDeputy),
          mandate: uri(`${camera}mandatoCamera.rdf/m37751_19`),
          term: term(19),
        },
      ];
    return [];
  });

  const singleSenate = await runToolContract(searchMembersTool, {
    chamber: 'senato',
    legislature: 19,
    query: 'malformatosenato',
  });
  expect(singleSenate).toMatchObject({
    isError: true,
    structuredContent: {
      error: { data: { chamber: 'senato', reason: 'upstream_invalid_response' } },
    },
  });
  expect(resultText(singleSenate)).toContain('invalid member record');

  const bothSenateBad = expectParity(
    await runToolContract(searchMembersTool, {
      chamber: 'both',
      legislature: 19,
      query: 'malformatosenato',
    }),
  );
  expect(bothSenateBad).toMatchObject({
    items: [{ member_id: 'camera:37751' }],
    sources: [{ chamber: 'camera' }],
    notices: [
      expect.objectContaining({
        code: 'partial_source_coverage',
        chamber: 'senato',
        reason: 'upstream_invalid_response',
      }),
    ],
  });

  // 2. Malformed Camera ?person URI: single-chamber fails upstream_invalid_response; two-chamber degrades to Senate.
  installSparqlFixture((query, chamber) => {
    if (query.includes('ORDER BY DESC(?start) LIMIT 1')) return [{ term: term(19) }];
    if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
    if (chamber === 'camera') {
      if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri'))
        return [
          {
            person: uri(`${camera}persona.rdf/invalid-id`),
            last: literal('malformatocamera'),
            first: literal('carlo'),
            uri: literal(`${camera}persona.rdf/invalid-id`),
          },
        ];
      return [];
    }
    if (query.includes('SELECT ?p ?l ?f ?u'))
      return [
        {
          p: uri(validSenator),
          l: literal('malformatocamera'),
          f: literal('carlo'),
          u: literal(validSenator),
        },
      ];
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [
        {
          person: uri(validSenator),
          given: literal('Carlo'),
          surname: literal('Malformatocamera'),
        },
      ];
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return [
        {
          person: uri(validSenator),
          mandate: uri(`${senate}mandato/S_19_37752_1`),
          term: literal('19'),
        },
      ];
    return [];
  });

  const singleCamera = await runToolContract(searchMembersTool, {
    chamber: 'camera',
    legislature: 19,
    query: 'malformatocamera',
  });
  expect(singleCamera).toMatchObject({
    isError: true,
    structuredContent: {
      error: { data: { chamber: 'camera', reason: 'upstream_invalid_response' } },
    },
  });
  expect(resultText(singleCamera)).toContain('invalid member record');

  const bothCameraBad = expectParity(
    await runToolContract(searchMembersTool, {
      chamber: 'both',
      legislature: 19,
      query: 'malformatocamera',
    }),
  );
  expect(bothCameraBad).toMatchObject({
    items: [{ member_id: 'senato:37752' }],
    sources: [{ chamber: 'senato' }],
    notices: [
      expect.objectContaining({
        code: 'partial_source_coverage',
        chamber: 'camera',
        reason: 'upstream_invalid_response',
      }),
    ],
  });
});

it('ignores unreadable upstream senator URIs during reverse crosswalk instead of failing with invalid_selector', async () => {
  const deputyUri = `${camera}persona.rdf/p37790`;
  const deputyMandate = `${camera}deputato.rdf/d37790_19`;
  installSparqlFixture((query, chamber) => {
    if (chamber === 'camera') {
      if (query.includes('?given ?surname'))
        return [{ person: uri(deputyUri), given: literal('Luca'), surname: literal('Crosswalk') }];
      if (query.includes('?deputy ?term'))
        return [
          {
            deputy: uri(deputyMandate),
            term: uri(`${camera}legislatura.rdf/repubblica_19`),
          },
        ];
      return [];
    }
    if (query.includes('owl:sameAs ?target'))
      return [
        {
          person: uri(`${senate}senatore/not-a-number`),
          target: uri(deputyMandate),
        },
      ];
    return [];
  });

  const profile = expectParity(await runToolContract(getMemberTool, { member_id: 'camera:37790' }));
  expect(profile).toMatchObject({
    found: true,
    member_id: 'camera:37790',
    name: 'Luca Crosswalk',
  });
  expect(profile.alternate_member_id).toBeUndefined();
});
