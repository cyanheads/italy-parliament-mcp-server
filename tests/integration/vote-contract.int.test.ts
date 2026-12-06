/** @fileoverview Curated vote contracts at the SPARQL transport boundary. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getVoteTool } from '@/mcp-server/tools/definitions/get-vote.tool.js';
import { searchVotesTool } from '@/mcp-server/tools/definitions/search-votes.tool.js';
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

const cameraVote = `${camera}votazione.rdf/vs19_753_001`;
const cameraMember = `${camera}deputato.rdf/d301558_19`;
const senateVote = `${senate}votazione/19-481-1`;
const senator = `${senate}senatore/4512`;
const osr = `${senate}osr/`;

afterEach(() => vi.unstubAllGlobals());

it('reports recovery on both surfaces when the bill and search legislatures conflict', async () => {
  const requests = installSparqlFixture(() => {
    throw Error('An invalid selector should not reach the publisher.');
  });
  const result = await runToolContract(searchVotesTool, {
    bill_key: '19:C.3189',
    legislature: 18,
  });
  expect(result).toMatchObject({
    isError: true,
    structuredContent: {
      error: {
        data: {
          reason: 'invalid_selector',
          field: 'bill_key',
          recovery: {
            hint: expect.stringContaining('Use a bill key from the same legislature'),
          },
        },
      },
    },
  });
  expect(resultText(result)).toContain('Use a bill key from the same legislature');
  expect(requests).toHaveLength(0);
});

it('hydrates every vote on a maximum Senate page and resumes at the first unseen identity', async () => {
  const identities = Array.from(
    { length: 501 },
    (_, index) => `${senate}votazione/19-481-${999 - index}`,
  );
  const joinedBillVote = identities[1];
  installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('senato');
    if (query.includes('AS ?orderDate')) {
      return (query.includes('STR(?v) <') ? identities.slice(500) : identities).map((v) => ({
        v: uri(v),
        orderDate: literal('2026-09-21'),
      }));
    }
    const selected = identities.filter((v) => query.includes(`<${v}>`));
    if (selected.length > 12) return new Response(null, { status: 403 });
    if (query.includes('SELECT DISTINCT ?v ?linked'))
      return joinedBillVote && selected.includes(joinedBillVote)
        ? [
            {
              v: uri(joinedBillVote),
              phase: literal('S.427-731-888-891-B'),
              phaseTerm: literal('19'),
            },
          ]
        : [];
    if (query.includes('SELECT DISTINCT ?v ?label'))
      return selected.map((v) => ({ v: uri(v), esito: literal('approvato') }));
    throw Error(`Unexpected Senate vote request ${query}`);
  });
  const args = { chamber: 'senato', legislature: 19, limit: 500 } as const;
  const first = expectParity(await runToolContract(searchVotesTool, args));
  expect(first.items).toEqual(
    identities
      .slice(0, 500)
      .map((v) =>
        expect.objectContaining({ key: `senato:${v.split('/').at(-1)}`, outcome: 'approved' }),
      ),
  );
  expect(first.items).toHaveProperty('1.bill', {
    key: '19:S.427-731-888-891-B',
    basis: 'agenda_item',
  });
  const next = expectParity(
    await runToolContract(searchVotesTool, { ...args, cursor: continuation(first) }),
  );
  expect(next).toMatchObject({ items: [{ key: 'senato:19-481-499' }], next_cursor: null });
});

describe('itparl_get_vote', () => {
  it('distinguishes an empty lookup from a publisher row missing its required vote identity', async () => {
    const absent = `${camera}votazione.rdf/vs19_999_001`;
    const malformed = `${camera}votazione.rdf/vs19_999_002`;
    installSparqlFixture((query) => {
      if (query.includes('SELECT DISTINCT ?v ?linked')) return [];
      if (query.includes('SELECT DISTINCT ?v ?property')) {
        if (query.includes(absent)) return [];
        if (query.includes(malformed))
          return [{ property: uri(`${dc}date`), value: literal('20261022') }];
      }
      throw Error(`Unexpected query ${query}`);
    });
    expect(expectParity(await runToolContract(getVoteTool, { key: absent }))).toMatchObject({
      found: false,
      key: 'camera:vs19_999_001',
      notices: [expect.objectContaining({ code: 'vote_not_found' })],
    });
    const failed = await runToolContract(getVoteTool, { key: malformed });
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'upstream_invalid_response' } } },
    });
    expect(resultText(failed)).toContain('invalid electronic vote record');
  });

  it('reconciles Camera ballots and date-qualified groups and preserves a tally discrepancy', async () => {
    const memberOnLeave = `${camera}deputato.rdf/d302021_19`;
    const unassigned = `${camera}deputato.rdf/d303012_19`;
    const group = `${camera}gruppoParlamentare.rdf/gr01`;
    const pdf = `${camera}seduta.rdf/s19_753#resoconto`;
    const ballot = {
      member: uri(cameraMember),
      published: literal('Favorevole'),
      first: literal('Ada'),
      last: literal('Rossi'),
    };
    const requests = installSparqlFixture((query) => {
      if (query.includes('SELECT DISTINCT ?v ?property') && !query.includes('VALUES ?v'))
        return new Response(null, { status: 504 });
      if (query.includes('SELECT DISTINCT ?v ?property'))
        return [
          {
            v: uri(cameraVote),
            property: uri(`${dc}title`),
            value: literal('Città **e** scuola\nSeduta'),
          },
          { v: uri(cameraVote), property: uri(`${dc}date`), value: literal('20261022') },
          {
            v: uri(cameraVote),
            property: uri(`${camera}rif_seduta`),
            value: uri(pdf),
          },
          { v: uri(cameraVote), property: uri(`${camera}votazioneFinale`), value: literal('1') },
          { v: uri(cameraVote), property: uri(`${camera}favorevoli`), value: literal('2') },
          { v: uri(cameraVote), property: uri(`${camera}contrari`), value: literal('0') },
        ];
      if (query.includes('SELECT DISTINCT ?value ?sittingType'))
        return [{ value: uri(pdf), sittingNumber: literal('753') }];
      if (query.includes('SELECT DISTINCT ?v ?linked'))
        return [{ v: uri(cameraVote), linked: uri(`${camera}attocamera.rdf/ac19_3189`) }];
      if (query.includes('SELECT DISTINCT ?member ?published'))
        return [
          ballot,
          ballot,
          {
            member: uri(memberOnLeave),
            published: literal('Non ha votato'),
            reason: literal('In missione'),
          },
          { member: uri(unassigned), published: literal('Valore nuovo') },
        ];
      if (query.includes('SELECT DISTINCT ?member ?group'))
        return [
          {
            member: uri(cameraMember),
            group: uri(group),
            groupName: literal('Gruppo (01.02.2026'),
          },
          {
            member: uri(memberOnLeave),
            group: uri(group),
            groupName: literal('Gruppo (01.02.2026'),
          },
          { member: uri(unassigned), group: uri(group) },
          { member: uri(unassigned), group: uri(`${group}-other`) },
        ];
      throw Error(`Unexpected query ${query}`);
    });
    const result = await runToolContract(getVoteTool, { key: cameraVote });
    expect(expectParity(result)).toMatchObject({
      found: true,
      key: 'camera:vs19_753_001',
      date: '2026-10-22',
      kinds: ['final'],
      kind_basis: 'flags',
      bill: { key: '19:C.3189', basis: 'linked' },
      tally: { for: 2, against: 0 },
      positions: [
        { member_id: 'camera:301558', name: 'Ada Rossi', group_name: 'Gruppo', position: 'for' },
        {
          member_id: 'camera:302021',
          position: 'leave_or_mission',
          published_reason: 'In missione',
        },
        { member_id: 'camera:303012', position: 'other', published_position: 'Valore nuovo' },
      ],
      position_counts: expect.arrayContaining([
        { position: 'for', count: 1 },
        { position: 'against', count: 0 },
      ]),
      group_breakdown: [
        {
          group_id: 'camera:gr01',
          counts: expect.arrayContaining([
            { position: 'for', count: 1 },
            { position: 'leave_or_mission', count: 1 },
          ]),
        },
        { counts: expect.arrayContaining([{ position: 'other', count: 1 }]) },
      ],
      notices: expect.arrayContaining([
        {
          code: 'unassigned_vote_group',
          message: expect.stringContaining('1 published'),
          reference_topic: 'groups',
        },
        {
          code: 'vote_tally_discrepancy',
          message: expect.stringContaining('2 published, 1 roster'),
        },
      ]),
    });
    expect(requests.find(({ query }) => query.includes('?groupName'))?.query).toContain(
      'STR(?start) <= "20261022"',
    );
    expect(resultText(result)).toContain(`](<${pdf}>)`);
    const withoutGroupCounts = await runToolContract(getVoteTool, {
      key: cameraVote,
      group_breakdown: false,
    });
    expect(expectParity(withoutGroupCounts)).not.toHaveProperty('group_breakdown');
    expect(withoutGroupCounts.structuredContent).toHaveProperty('positions.0.group_name', 'Gruppo');
  });

  it('uses Senate sitting metadata and agenda linkage, with published roster coverage', async () => {
    const label = 'Disegno di legge n. 2065. Votazione questione di fiducia';
    installSparqlFixture((query) => {
      if (query.includes('SELECT DISTINCT ?v ?label'))
        return [
          {
            v: uri(senateVote),
            label: literal(label),
            seduta: uri(`${senate}sedutaassemblea/19-481`),
            sittingDate: literal('2026-09-09'),
            sittingNumber: literal('481'),
            presenti: literal('1'),
          },
        ];
      if (query.includes('SELECT DISTINCT ?v ?linked'))
        return [{ v: uri(senateVote), phase: literal('S.2066'), phaseTerm: literal('19') }];
      if (query.includes('SELECT DISTINCT ?member ?published'))
        return [{ member: uri(senator), published: uri(`${osr}presenteNonVotante`) }];
      if (query.includes('SELECT DISTINCT ?member ?group')) {
        expect(query).toContain('STR(?nameStart) <= "2026-09-09"');
        return [];
      }
      if (query.includes('SELECT ?attendance'))
        return [{ attendance: uri(`${osr}presente`), count: literal('1') }];
      throw Error(`Unexpected query ${query}`);
    });
    expect(
      expectParity(await runToolContract(getVoteTool, { key: `${senateVote}.html` })),
    ).toMatchObject({
      found: true,
      date: '2026-09-09',
      sitting: { number: '481', body: 'aula' },
      label,
      kinds: ['confidence'],
      kind_basis: 'label',
      bill: { key: '19:S.2066', basis: 'agenda_item' },
      positions: [
        {
          member_id: 'senato:4512',
          position: 'present_not_voting',
          published_position: 'osr:presenteNonVotante',
        },
      ],
      notices: expect.arrayContaining([
        expect.objectContaining({ code: 'senate_roster_coverage' }),
      ]),
    });
  });
});

describe('itparl_search_votes', () => {
  it('pins only queried vote sources and retains an unresolved crosswalk across pages', async () => {
    const older = `${senate}votazione/19-480-9`;
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('senato');
      if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
      if (query.includes('AS ?orderDate')) {
        return (query.includes(`STR(?v) < "${senateVote}"`) ? [older] : [senateVote, older]).map(
          (key) => ({ v: uri(key), orderDate: literal('2026-11-25') }),
        );
      }
      if (query.includes('COUNT(DISTINCT ?v)'))
        return [{ published: uri(`${osr}favorevole`), count: literal('2') }];
      if (query.includes('SELECT DISTINCT ?v ?linked')) return [];
      const v = uri(query.includes(senateVote) ? senateVote : older);
      if (
        query.includes('SELECT DISTINCT ?v ?property') ||
        query.includes('SELECT DISTINCT ?v ?label')
      )
        return [{ v }];
      if (query.includes('SELECT DISTINCT ?v ?published'))
        return [{ v, published: uri(`${osr}favorevole`) }];
      throw Error(`Unexpected query ${query}`);
    });
    const input = { legislature: 19, member_id: 'senato:4514', limit: 1 };
    const sources = [expect.objectContaining({ chamber: 'senato' })];
    const notices = expect.arrayContaining([
      expect.objectContaining({ code: 'incomplete_member_coverage' }),
    ]);
    const first = expectParity(await runToolContract(searchVotesTool, input));
    expect(first).toMatchObject({
      items: [{ key: 'senato:19-481-1', position: 'for' }],
      next_cursor: expect.any(String),
      sources,
      notices,
    });
    requests.length = 0;
    expect(
      expectParity(
        await runToolContract(searchVotesTool, {
          ...input,
          cursor: continuation(first),
        }),
      ),
    ).toMatchObject({
      items: [{ key: 'senato:19-480-9', position: 'for' }],
      next_cursor: null,
      sources,
      notices,
    });
    expect(requests.some(({ query }) => query.includes('?mandate'))).toBe(false);
    expect(
      expectParity(
        await runToolContract(searchVotesTool, {
          ...input,
          chamber: 'camera',
        }),
      ),
    ).toMatchObject({ items: [], sources: [], notices, next_cursor: null });
  });

  it('keeps an unresolved crosswalk visible without querying another member’s ballots', async () => {
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('senato');
      if (query.includes('SELECT DISTINCT ?person ?mandate ?target')) return [];
      if (query.includes('AS ?orderDate') || query.includes('COUNT(DISTINCT ?v)')) return [];
      throw Error(`Unexpected query ${query}`);
    });
    expect(
      expectParity(
        await runToolContract(searchVotesTool, { legislature: 19, member_id: 'senato:4513' }),
      ),
    ).toMatchObject({
      items: [],
      next_cursor: null,
      summary: expect.arrayContaining([
        { position: 'for', count: 0 },
        { position: 'other', count: 0 },
      ]),
      notices: expect.arrayContaining([
        expect.objectContaining({
          code: 'incomplete_member_coverage',
          reference_topic: 'identifiers',
          message: expect.stringContaining('senato:4513'),
        }),
      ]),
    });
    expect(requests).toHaveLength(3);
  });

  it('filters both sources with a verified member crosswalk and summarizes the whole match set', async () => {
    const requests = installSparqlFixture((query, chamber) => {
      const senateRow = chamber === 'senato';
      const v = uri(senateRow ? senateVote : cameraVote);
      if (query.includes('SELECT DISTINCT ?person ?mandate ?target'))
        return [
          {
            person: uri(senator),
            mandate: uri(`${senate}mandato/C_19_4512_1`),
            target: uri(cameraMember),
          },
        ];
      if (query.includes('SELECT DISTINCT ?deputy ?person'))
        return [{ deputy: uri(cameraMember), person: uri(`${camera}persona.rdf/p301558`) }];
      if (query.includes('AS ?orderDate'))
        return [{ v, orderDate: literal(senateRow ? '2026-09-09' : '20260909') }];
      if (query.includes('COUNT(DISTINCT ?v)'))
        return senateRow
          ? [{ published: uri(`${osr}favorevole`), count: literal('3') }]
          : [{ position: literal('for'), count: literal('2') }];
      if (
        query.includes('SELECT DISTINCT ?v ?property') ||
        query.includes('SELECT DISTINCT ?v ?label')
      )
        return [{ v }];
      if (query.includes('SELECT DISTINCT ?v ?linked')) return [];
      if (query.includes('SELECT DISTINCT ?v ?published'))
        return [{ v, published: senateRow ? uri(`${osr}favorevole`) : literal('Favorevole') }];
      throw Error(`Unexpected query ${query}`);
    });
    const selection = {
      legislature: 19,
      member_id: 'senato:4512',
      limit: 1,
      date_from: '2026-09-01',
      date_to: '2026-09-30',
      bill_key: '19:S.2066',
      kind: 'confidence',
      outcome: 'approved',
    } as const;
    const result = await runToolContract(searchVotesTool, selection);
    expect(expectParity(result)).toMatchObject({
      items: [{ key: 'senato:19-481-1', position: 'for', published_position: 'osr:favorevole' }],
      next_cursor: expect.any(String),
      summary: expect.arrayContaining([
        { position: 'for', count: 5 },
        { position: 'against', count: 0 },
      ]),
    });
    const cameraRoots = requests.find(
      ({ query, chamber }) => chamber === 'camera' && query.includes('AS ?orderDate'),
    )?.query;
    expect(cameraRoots).toContain(cameraMember);
    expect(cameraRoots).toContain('ocd:richiestaFiducia');
    expect(cameraRoots).toContain('(?rawDate) >= 20260901');
    const senateSummary = requests.find(
      ({ query, chamber }) => chamber === 'senato' && query.includes('COUNT(DISTINCT ?v)'),
    )?.query;
    expect(senateSummary).toContain('osr:dataSeduta');
    expect(senateSummary).toContain('"approvato"');
    expect(senateSummary).toContain('"2026-09-30"');
    expect(senateSummary).toContain('2066');
    expect(senateSummary).not.toMatch(/\bLIMIT\b/u);
  });

  it('pins a partial continuation, distinguishes final empty pages from upstream failures, and clamps limits', async () => {
    const newer = `${camera}votazione.rdf/vs19_754_002`;
    const older = `${camera}votazione.rdf/vs19_754_001`;
    let state: 'first' | 'next' | 'empty' | 'failed' = 'first';
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'senato' || state === 'failed') return new Response(null, { status: 404 });
      if (query.includes('AS ?orderDate')) {
        const votes = state === 'first' ? [newer, older] : state === 'next' ? [older] : [];
        return votes.map((key) => ({ v: uri(key), orderDate: literal('20261102') }));
      }
      if (query.includes('SELECT DISTINCT ?v ?property'))
        return [{ v: uri(query.includes(newer) ? newer : older) }];
      if (query.includes('SELECT DISTINCT ?v ?linked')) return [];
      throw Error(`Unexpected query ${query}`);
    });
    const input = { legislature: 19, limit: 1, date_from: '2026-11-02' };
    const first = await runToolContract(searchVotesTool, input);
    const data = expectParity(first);
    expect(data).toMatchObject({
      items: [{ key: 'camera:vs19_754_002' }],
      next_cursor: expect.any(String),
      notices: [
        expect.objectContaining({
          code: 'partial_source_coverage',
          chamber: 'senato',
          reason: 'upstream_unavailable',
        }),
      ],
    });
    const cursor = continuation(data);
    state = 'next';
    requests.length = 0;
    expect(
      expectParity(await runToolContract(searchVotesTool, { ...input, cursor })),
    ).toMatchObject({
      items: [{ key: 'camera:vs19_754_001' }],
      next_cursor: null,
      sources: [expect.objectContaining({ chamber: 'camera' })],
      notices: [expect.objectContaining({ code: 'partial_source_coverage' })],
    });
    expect(requests.every(({ chamber }) => chamber === 'camera')).toBe(true);
    expect(requests[0]?.query).toContain(
      'FILTER(COALESCE(<http://www.w3.org/2001/XMLSchema#integer>(?rawDate), 0) < 20261102',
    );
    expect(requests[0]?.query).toContain(`STR(?v) < "${newer}"`);
    state = 'failed';
    requests.length = 0;
    const retry = await runToolContract(searchVotesTool, { ...input, cursor, limit: 2 });
    expect(retry).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'upstream_unavailable' } } },
    });
    expect(requests.map(({ chamber }) => chamber)).toEqual(['camera']);
    state = 'empty';
    const single = {
      legislature: 19,
      chamber: 'camera',
      limit: 999,
      date_from: '2026-11-03',
    } as const;
    expect(expectParity(await runToolContract(searchVotesTool, single))).toMatchObject({
      items: [],
      limit_applied: 500,
      next_cursor: null,
      notices: expect.arrayContaining([
        expect.objectContaining({ reference_topic: 'legislatures' }),
      ]),
    });
    state = 'failed';
    const failed = await runToolContract(searchVotesTool, { ...single, date_from: '2026-11-04' });
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'upstream_unavailable' } } },
    });
    expect(resultText(failed)).toContain('camera SPARQL endpoint is unavailable');
    const badCursor = await runToolContract(searchVotesTool, {
      ...input,
      cursor,
      outcome: 'approved',
    });
    expect(badCursor).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
    });
    expect(resultText(badCursor)).toMatch(/cursor/iu);
  });

  it('returns multi-bill Senate votes with matched bill, numeric-first bills[], and single-bill omission', async () => {
    const multiVote = `${senate}votazione/19-148-1`;
    const singleVote = `${senate}votazione/19-148-2`;
    const requests = installSparqlFixture((query, chamber) => {
      expect(chamber).toBe('senato');
      if (query.includes('AS ?orderDate')) {
        expect(query).not.toContain('otherPhase');
        if (query.includes('STR(?phase) IN ("S.615")')) {
          expect(query).toContain('!BOUND(?phase)');
          return [{ v: uri(multiVote), orderDate: literal('2024-01-23') }];
        }
        return [
          { v: uri(multiVote), orderDate: literal('2024-01-23') },
          { v: uri(singleVote), orderDate: literal('2024-01-22') },
        ];
      }
      if (query.includes('COUNT(DISTINCT ?v)')) {
        expect(query).not.toContain('otherPhase');
        return [{ published: uri(`${osr}favorevole`), count: literal('1') }];
      }
      if (query.includes('SELECT DISTINCT ?v ?published'))
        return [{ v: uri(multiVote), published: uri(`${osr}favorevole`) }];
      if (query.includes('SELECT DISTINCT ?v ?label'))
        return [multiVote, singleVote]
          .filter((v) => query.includes(`<${v}>`))
          .map((v) => ({
            v: uri(v),
            label: literal(v === multiVote ? 'Votazione finale.' : 'Disegno di legge n. 999.'),
            esito: literal('approvato'),
          }));
      if (query.includes('SELECT DISTINCT ?v ?linked')) {
        const rows = [];
        if (query.includes(`<${multiVote}>`)) {
          rows.push(
            {
              v: uri(multiVote),
              linked: uri(`${senate}ddl/55934`),
              phase: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#string',
                value: 'S.273',
              },
              phaseTerm: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#integer',
                value: '19',
              },
            },
            {
              v: uri(multiVote),
              linked: uri(`${senate}ddl/55214`),
              phase: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#string',
                value: 'S.62',
              },
              phaseTerm: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#integer',
                value: '19',
              },
            },
            {
              v: uri(multiVote),
              linked: uri(`${senate}documento/45990`),
              phaseTerm: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#integer',
                value: '19',
              },
            },
            {
              v: uri(multiVote),
              linked: uri(`${senate}ddl/56845`),
              phase: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#string',
                value: 'S.615',
              },
              phaseTerm: {
                type: 'typed-literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#integer',
                value: '19',
              },
            },
          );
        }
        if (query.includes(`<${singleVote}>`)) {
          rows.push({
            v: uri(singleVote),
            linked: uri(`${senate}ddl/55214`),
            phase: literal('S.62'),
            phaseTerm: literal('19'),
          });
        }
        return rows;
      }
      throw Error(`Unexpected query ${query}`);
    });
    const orderedBills = [
      { key: '19:S.62', basis: 'agenda_item' },
      { key: '19:S.273', basis: 'agenda_item' },
      { key: '19:S.615', basis: 'agenda_item' },
    ];
    const filtered = expectParity(
      await runToolContract(searchVotesTool, {
        chamber: 'senato',
        bill_key: '19:S.615',
        member_id: 'senato:4512',
      }),
    );
    expect(filtered).toMatchObject({
      items: [
        {
          key: 'senato:19-148-1',
          bill: { key: '19:S.615', basis: 'agenda_item' },
          bills: orderedBills,
        },
      ],
      summary: expect.arrayContaining([{ position: 'for', count: 1 }]),
    });
    const unfiltered = expectParity(
      await runToolContract(searchVotesTool, { chamber: 'senato', legislature: 19 }),
    );
    expect(unfiltered.items).toMatchObject([
      {
        key: 'senato:19-148-1',
        bill: { key: '19:S.62', basis: 'agenda_item' },
        bills: orderedBills,
      },
      {
        key: 'senato:19-148-2',
        bill: { key: '19:S.62', basis: 'agenda_item' },
      },
    ]);
    expect(unfiltered.items).not.toHaveProperty('1.bills');
    const detail = expectParity(
      await runToolContract(getVoteTool, { key: 'senato:19-148-1', roster: 'none' }),
    );
    expect(detail).toMatchObject({
      found: true,
      bill: { key: '19:S.62', basis: 'agenda_item' },
      bills: orderedBills,
    });
    expect(requests.some(({ query }) => query.includes('otherPhase'))).toBe(false);
  });

  it('orders multi-bill phases by leading number, chamber, suffix, and key, and removes Camera anotherLink guard', async () => {
    const highFanout = `${senate}votazione/17-285-2`;
    const cameraMulti = `${camera}votazione.rdf/vs19_755_001`;
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') {
        if (query.includes('SELECT DISTINCT ?v ?label'))
          return [
            {
              v: uri(highFanout),
              label: literal('Disegno di legge n. 9999.'),
              esito: literal('approvato'),
            },
          ];
        if (query.includes('SELECT DISTINCT ?v ?linked'))
          return [
            {
              v: uri(highFanout),
              linked: uri(`${senate}ddl/41922`),
              phase: literal('S.1038'),
              phaseTerm: literal('17'),
            },
            {
              v: uri(highFanout),
              linked: uri(`${senate}ddl/39313`),
              phase: literal('S.12-bis'),
              phaseTerm: literal('17'),
            },
            {
              v: uri(highFanout),
              linked: uri(`${senate}ddl/39312`),
              phase: literal('S.12'),
              phaseTerm: literal('17'),
            },
            {
              v: uri(highFanout),
              linked: uri(`${senate}ddl/39311`),
              phase: literal('C.12'),
              phaseTerm: literal('17'),
            },
            {
              v: uri(highFanout),
              linked: uri(`${senate}ddl/39307`),
              phase: literal('S.7'),
              phaseTerm: literal('17'),
            },
          ];
      }
      if (chamber === 'camera') {
        if (query.includes('AS ?orderDate')) {
          expect(query).not.toContain('anotherLink');
          expect(query).toContain('!BOUND(?linked)');
          return [{ v: uri(cameraMulti), orderDate: literal('20261102') }];
        }
        if (query.includes('SELECT DISTINCT ?v ?property'))
          return [
            {
              v: uri(cameraMulti),
              property: uri(`${dc}description`),
              value: literal('DDL 9999'),
            },
          ];
        if (query.includes('SELECT DISTINCT ?v ?linked'))
          return [
            { v: uri(cameraMulti), linked: uri(`${camera}attocamera.rdf/ac19_200`) },
            { v: uri(cameraMulti), linked: uri(`${camera}attocamera.rdf/ac19_30`) },
          ];
      }
      throw Error(`Unexpected query ${query}`);
    });
    const senateVoteDetail = expectParity(
      await runToolContract(getVoteTool, { key: 'senato:17-285-2', roster: 'none' }),
    );
    expect(senateVoteDetail).toMatchObject({
      bill: { key: '17:S.7', basis: 'agenda_item' },
      bills: [
        { key: '17:S.7', basis: 'agenda_item' },
        { key: '17:C.12', basis: 'agenda_item' },
        { key: '17:S.12', basis: 'agenda_item' },
        { key: '17:S.12-bis', basis: 'agenda_item' },
        { key: '17:S.1038', basis: 'agenda_item' },
      ],
    });
    const cameraSearch = expectParity(
      await runToolContract(searchVotesTool, { chamber: 'camera', bill_key: '19:C.200' }),
    );
    expect(cameraSearch.items).toMatchObject([
      {
        key: 'camera:vs19_755_001',
        bill: { key: '19:C.200', basis: 'linked' },
        bills: [
          { key: '19:C.30', basis: 'linked' },
          { key: '19:C.200', basis: 'linked' },
        ],
      },
    ]);
    expect(requests.some(({ query }) => query.includes('anotherLink'))).toBe(false);
  });
});
