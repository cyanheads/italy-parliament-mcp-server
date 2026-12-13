/** @fileoverview Continuation contracts for vote identity and current-term provenance. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { searchVotesTool } from '@/mcp-server/tools/definitions/search-votes.tool.js';
import { encodeCursor } from '@/services/parliament/pagination.js';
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

const senator = `${senate}senatore/4512`;
const deputy = `${camera}deputato.rdf/dr4189_19`;
const cameraVotes = [`${camera}votazione.rdf/vs19_756_002`, `${camera}votazione.rdf/vs19_756_001`];
const senateVote = `${senate}votazione/19-481-1`;

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  let initial = true;
  const requests = installSparqlFixture((query, chamber) => {
    const upper = chamber === 'senato';
    const published = upper ? uri(`${senate}osr/favorevole`) : literal('Favorevole');
    if (isCurrentTermDiscovery(query)) {
      if (upper && initial) return new Response(null, { status: 403 });
      return [{ term: upper ? literal('18') : uri(`${camera}legislatura.rdf/repubblica_19`) }];
    }
    if (query.includes('?person ?mandate ?target'))
      return [
        { person: uri(senator), mandate: uri(`${senate}mandato/C_19_4512_1`), target: uri(deputy) },
      ];
    if (query.includes('?deputy ?person'))
      return [{ deputy: uri(deputy), person: uri(`${camera}persona.rdf/pr4189`) }];
    if (query.includes(' AS ?orderDate')) {
      const votes = upper
        ? [senateVote]
        : query.includes('?voteKey <')
          ? cameraVotes.slice(1)
          : cameraVotes;
      return votes.map((v) => ({
        v: uri(v),
        orderDate: literal(upper ? '2026-10-01' : '20261002'),
      }));
    }
    if (query.includes(upper ? 'COUNT(DISTINCT ?v)' : '?position (SUM(1) AS ?count)'))
      return upper
        ? [{ published, count: literal('1') }]
        : [{ position: literal('for'), count: literal('2') }];
    if (query.includes('SELECT DISTINCT ?v ?linked')) return [];
    const identity = [...cameraVotes, senateVote].find((id) => query.includes(`<${id}>`));
    if (!identity) throw Error(`Unexpected vote query ${query}`);
    return [
      { v: uri(identity), ...(query.includes('SELECT DISTINCT ?v ?published') && { published }) },
    ];
  });
  return {
    requests,
    recover: () => {
      initial = false;
    },
  };
}

it('continues both vote sources with a verified Camera pr identity', async () => {
  const { requests } = fixture();
  const input = { legislature: 19, member_id: 'senato:4512', limit: 1 };
  const first = expectParity(await runToolContract(searchVotesTool, input));
  expect(first.items).toMatchObject([{ key: 'camera:vs19_756_002' }]);
  requests.length = 0;
  const next = expectParity(
    await runToolContract(searchVotesTool, { ...input, cursor: continuation(first) }),
  );
  expect(next.items).toMatchObject([{ key: 'camera:vs19_756_001' }]);
  expect(next.sources).toMatchObject([{ chamber: 'camera' }, { chamber: 'senato' }]);
  expect(requests.some(({ query }) => query.includes(`?member = <${deputy}>`))).toBe(true);
  expect(requests.some(({ query }) => query.includes('?person ?mandate ?target'))).toBe(false);
});

it('pins default-term qualification separately from vote contributors and rechecks fresh calls', async () => {
  const { recover, requests } = fixture();
  const input = { limit: 1 };
  const first = expectParity(await runToolContract(searchVotesTool, input));
  const notice = expect.objectContaining({
    code: 'partial_current_term_coverage',
    message: expect.stringMatching(/Current legislature 19.*Camera.*Senate/u),
  });
  expect(first.notices).toContainEqual(notice);
  expect(first.sources).toMatchObject([{ chamber: 'camera' }, { chamber: 'senato' }]);
  expect(first.legislature_applied).toBe(19);
  recover();
  requests.length = 0;
  const next = expectParity(
    await runToolContract(searchVotesTool, { ...input, cursor: continuation(first) }),
  );
  expect(next.items).toMatchObject([{ key: 'camera:vs19_756_001' }]);
  expect(next.notices).toEqual(first.notices);
  expect(next.sources).toEqual(first.sources);
  expect(next.legislature_applied).toBe(19);
  expect(requests.some(({ query }) => isCurrentTermDiscovery(query))).toBe(false);

  const fresh = await runToolContract(searchVotesTool, input);
  expect(fresh).toMatchObject({
    isError: true,
    structuredContent: { error: { data: { reason: 'invalid_selector', field: 'legislature' } } },
  });
  expect(resultText(fresh)).toContain('disagree about the current legislature');

  requests.length = 0;
  const explicit = expectParity(
    await runToolContract(searchVotesTool, { ...input, legislature: 19 }),
  );
  expect(explicit.notices).not.toContainEqual(notice);
  expect(explicit.sources).toEqual(first.sources);
  expect(requests.some(({ query }) => isCurrentTermDiscovery(query))).toBe(false);
});

it('rejects tampered vote cursors carrying termSourceMissing on explicit legislature or single-chamber scope (#55)', async () => {
  const requests = installSparqlFixture(() => {
    throw new Error('Tampered vote cursors must not reach upstream endpoints.');
  });
  const cases = [
    {
      input: { legislature: 19, limit: 1 },
      filters: { chamber: 'both', legislature: 19, kind: 'any' },
      after: {
        term: 19,
        root: { key: 'camera:vs19_756_002', date: '2026-10-02' },
        coverage: [],
        covered: ['camera', 'senato'],
        termSourceMissing: 'senato',
        memberNotices: [],
      },
    },
    {
      input: { chamber: 'camera' as const, limit: 1 },
      filters: { chamber: 'camera', kind: 'any' },
      after: {
        term: 19,
        root: { key: 'camera:vs19_756_002', date: '2026-10-02' },
        coverage: [],
        covered: ['camera'],
        termSourceMissing: 'senato',
        memberNotices: [],
      },
    },
  ];
  for (const { input, filters, after } of cases) {
    const cursor = encodeCursor('itparl_search_votes', filters, after);
    const rejected = await runToolContract(searchVotesTool, { ...input, cursor });
    expect(rejected).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
    });
  }
  expect(requests).toHaveLength(0);
});
