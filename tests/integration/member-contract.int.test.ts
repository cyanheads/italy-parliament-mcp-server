/** @fileoverview Member searches and profiles at the SPARQL transport boundary. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { getMemberTool } from '@/mcp-server/tools/definitions/get-member.tool.js';
import { searchMembersTool } from '@/mcp-server/tools/definitions/search-members.tool.js';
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
  installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (query.includes('SELECT (MAX(?leg) AS ?term)')) return [{ term: literal('19') }];
    if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri')) {
      const after = identities.findIndex((v) => query.includes(`?uri > "${v}"`));
      return identities.slice(after + 1, after + 26).map((v) => ({
        person: uri(v),
        last: literal('rossi'),
        first: literal('ada'),
        uri: literal(v),
      }));
    }
    const selected = identities.filter((v) => query.includes(`<${v}>`));
    if (selected.length > 12) return new Response(null, { status: 403 });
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
      expect(query).toContain('BOUND(?mandateActiveStart)');
      expect(query).toContain('!BOUND(?mandateActiveEnd)');
      expect(query).toContain('STR(?mandateActiveStart) <= "20260909"');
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

it('counts first and other signatures while omitting votes for an early legislature', async () => {
  const historicalTerm = `${camera}legislatura.rdf/repubblica_07`;
  const own = { person: uri(`${camera}persona.rdf/p330009`) };
  installSparqlFixture((query, chamber) => {
    if (chamber === 'senato' && query.includes('SELECT DISTINCT ?person ?target')) return [];
    expect(chamber).toBe('camera');
    if (query.includes('SELECT DISTINCT ?person ?given'))
      return [{ ...own, given: literal('Maria'), surname: literal('Verdi') }];
    if (query.includes('SELECT DISTINCT ?person ?mandate'))
      return [
        { ...own, mandate: uri(`${camera}mandatoCamera.rdf/m330009_7`), term: uri(historicalTerm) },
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
    if (query.includes('SELECT (COUNT(DISTINCT ?act) AS ?count)'))
      return [{ count: literal(query.includes(historicalTerm) ? '3' : '0') }];
    throw new Error(`Unexpected historical activity request ${query}`);
  });
  const result = await runToolContract(getMemberTool, {
    member_id: 'camera:330009',
    legislature: 7,
  });
  expect(expectParity(result)).toMatchObject({
    found: true,
    legislature_applied: 7,
    activity: { bills: { first_signatory: 1, co_signatory: 2 }, questions: 3 },
    notices: [{ code: 'activity_coverage', reference_topic: 'legislatures' }],
  });
  expect(result.structuredContent).not.toHaveProperty('activity.votes');
});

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
