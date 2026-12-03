/** @fileoverview Historical Camera identity round trips through search and profile tools. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, assert, expect, it, vi } from 'vitest';
import { getBillTool } from '@/mcp-server/tools/definitions/get-bill.tool.js';
import { getMemberTool } from '@/mcp-server/tools/definitions/get-member.tool.js';
import { searchMembersTool } from '@/mcp-server/tools/definitions/search-members.tool.js';
import {
  camera,
  continuation,
  expectParity,
  installSparqlFixture,
  literal,
  resultText,
  uri,
} from './parliament-contract-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it('publishes the historical person and deputy identities on bill signatories and rapporteurs', async () => {
  const root = uri(`${camera}attocamera.rdf/ack13_1`);
  const person = uri(`${camera}persona.rdf/pr4189`);
  const deputy = uri(`${camera}deputato.rdf/dr4189_13`);
  const name = literal('Francesco Verzegnassi');
  installSparqlFixture((query, chamber) => {
    expect(chamber).toBe('camera');
    expect(query).toContain(`<${root.value}>`);
    if (query.includes('SELECT DISTINCT ?root ?title'))
      return [{ root, title: literal('Disegno di legge') }];
    if (query.includes('SELECT DISTINCT ?root ?role ?member')) {
      return [{ root, role: uri(`${camera}primo_firmatario`), member: person, label: name }];
    }
    if (query.includes('SELECT DISTINCT ?root ?member ?name')) {
      return [{ root, member: deputy, name }];
    }
    return [];
  });
  const result = await runToolContract(getBillTool, { key: 'k13:A.C. 1' });
  expect(expectParity(result)).toMatchObject({
    found: true,
    phases: [
      {
        key: 'k13:C.1',
        signatories: [{ member_id: 'camera:pr4189', first_signatory: true }],
        rapporteurs: [{ member_id: 'camera:pr4189' }],
      },
    ],
  });
});

it('keeps the historical namespace from search through each official profile selector', async () => {
  const historical = `${camera}persona.rdf/pr4189`;
  const nextHistorical = `${camera}persona.rdf/pr4190`;
  const term = uri(`${camera}legislatura.rdf/regno_13`);
  const requests = installSparqlFixture((query, chamber) => {
    if (chamber === 'senato') {
      expect(query).toMatch(/deputato\[\.\]rdf\/d\(r(?:4189|4190)\)_/u);
      return [];
    }
    if (query.includes('ORDER BY DESC(?start) LIMIT 1')) {
      return [{ term: uri(`${camera}legislatura.rdf/repubblica_19`) }];
    }
    if (query.includes('SELECT DISTINCT ?person ?last ?first ?uri')) {
      const next = {
        person: uri(nextHistorical),
        first: literal('luigi'),
        last: literal('verzegnassi'),
        uri: literal(nextHistorical),
      };
      if (query.includes(`?uri > "${historical}"`)) return [next];
      return [
        {
          person: uri(historical),
          first: literal('francesco'),
          last: literal('verzegnassi'),
          uri: literal(historical),
        },
        next,
      ];
    }
    const selected = query.includes(`<${historical}>`) ? historical : nextHistorical;
    expect(query).toContain(`<${selected}>`);
    const person = uri(selected);
    if (query.includes('SELECT DISTINCT ?person ?given')) {
      return [
        {
          person,
          given: literal(selected === historical ? 'Francesco' : 'Luigi'),
          surname: literal('Verzegnassi'),
        },
      ];
    }
    if (query.includes('SELECT DISTINCT ?person ?mandate')) {
      return [
        { person, term, mandate: uri(`${camera}mandatoCamera.rdf/mr${selected.slice(-4)}_13`) },
      ];
    }
    if (query.includes('SELECT DISTINCT ?person ?org')) return [];
    throw Error(`Unexpected Camera member request: ${query}`);
  });
  const args = {
    chamber: 'camera',
    legislature: 'k13',
    query: 'VERZEGNASSI',
    limit: 1,
  } as const;
  const searchResult = await runToolContract(searchMembersTool, args);
  const first = expectParity(searchResult);
  expect(first).toMatchObject({
    items: [{ member_id: 'camera:pr4189', name: 'Francesco Verzegnassi' }],
  });
  const next = await runToolContract(searchMembersTool, { ...args, cursor: continuation(first) });
  expect(expectParity(next)).toMatchObject({
    items: [{ member_id: 'camera:pr4190', name: 'Luigi Verzegnassi' }],
    next_cursor: null,
  });
  const [member] = searchMembersTool.output.parse(searchResult.structuredContent).items;
  assert(member);
  for (const member_id of [member.member_id, historical, `${camera}deputato.rdf/dr4189_13`]) {
    const profile = expectParity(await runToolContract(getMemberTool, { member_id }));
    expect(profile).toMatchObject({
      found: true,
      member_id: 'camera:pr4189',
      name: 'Francesco Verzegnassi',
    });
    expect(profile).not.toHaveProperty('alternate_member_id');
  }
  const requestCount = requests.length;
  const invalid = await runToolContract(getMemberTool, { member_id: '4189' });
  expect(invalid.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_selector' } },
  });
  expect(resultText(invalid)).toContain('identifiers reference topic');
  expect(requests).toHaveLength(requestCount);
});
