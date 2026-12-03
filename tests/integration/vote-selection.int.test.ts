/** @fileoverview Vote selection, secret-ballot coverage, and Camera bill associations. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { getVoteTool } from '@/mcp-server/tools/definitions/get-vote.tool.js';
import { listReferenceTool } from '@/mcp-server/tools/definitions/list-reference.tool.js';
import { formatResult } from '@/services/parliament/result-format.js';
import { billFromLabel } from '@/services/parliament/vote-queries.js';
import {
  camera,
  dc,
  expectParity,
  installSparqlFixture,
  literal,
  resultText,
  uri,
} from './parliament-contract-fixture.js';

const vote = `${camera}votazione.rdf/vs19_723_001`;
const first = `${camera}deputato.rdf/d301558_19`;
const second = `${camera}deputato.rdf/d302021_19`;
const group = `${camera}gruppoParlamentare.rdf/gr01`;

afterEach(() => vi.unstubAllGlobals());

function installVote(secret = false, present = 2, selected = vote) {
  return installSparqlFixture((query) => {
    if (query.includes('SELECT DISTINCT ?v ?linked')) return [];
    if (query.includes('SELECT DISTINCT ?v ?property')) {
      if (!query.includes(`<${selected}>`)) return [];
      const fields = {
        [`${dc}description`]: 'Votazione fiducia A.C. 3189',
        [`${dc}date`]: '20261022',
        [`${camera}presenti`]: String(present),
        [`${camera}votanti`]: '2',
        [`${camera}favorevoli`]: '1',
        [`${camera}contrari`]: '1',
        [`${camera}votazioneSegreta`]: secret ? '1' : '0',
      };
      return Object.entries(fields).map(([property, value]) => ({
        v: uri(selected),
        property: uri(property),
        value: literal(value),
      }));
    }
    if (query.includes('SELECT DISTINCT ?member ?published'))
      return [
        { member: uri(first), published: literal(secret ? 'Ha votato' : 'Favorevole') },
        { member: uri(second), published: literal(secret ? 'Ha votato' : 'Contrario') },
      ];
    if (query.includes('SELECT DISTINCT ?member ?group'))
      return [first, second].map((member) => ({
        member: uri(member),
        group: uri(group),
        groupName: literal('Gruppo'),
      }));
    throw Error(`Unexpected query ${query}`);
  });
}

it('keeps dated names when group counts are disabled', async () => {
  installVote();
  const result = expectParity(
    await runToolContract(getVoteTool, { key: vote, group_breakdown: false }),
  );
  expect(result).toHaveProperty('positions.0.group_name', 'Gruppo');
  expect(result).not.toHaveProperty('group_breakdown');
  expect(result).toHaveProperty('notices', []);
});

it('associates explicit confidence and ODG descriptions with canonical Camera phases', async () => {
  installVote();
  const result = expectParity(await runToolContract(getVoteTool, { key: vote }));
  expect(result).toHaveProperty('bill', { key: '19:C.3189', basis: 'parsed' });
  expect(billFromLabel('camera', 19, 'Votazione Fiducia A.C. 2754-A')).toBe('19:C.2754-a');
  expect(billFromLabel('camera', 19, 'ODG 9/3189/30')).toBe('19:C.3189');
  expect(billFromLabel('camera', 19, 'Votazione Fiducia dl 2750')).toBe('19:C.2750');
  expect(billFromLabel('camera', 19, 'Ddl n. 2886 Votazione questione di fiducia')).toBe(
    '19:C.2886',
  );
  expect(billFromLabel('camera', 19, 'Votazione fiducia A.C. 3189 e A.C. 4230')).toBeUndefined();
  expect(billFromLabel('camera', 19, 'ODG 8/3189/30')).toBeUndefined();
  expect(billFromLabel('camera', 19, 'ODG 9/3189/30; DDL n. 4230')).toBeUndefined();
});

it('counts withheld secret-ballot participation and retains real attendance discrepancies', async () => {
  const secretBallot = `${camera}votazione.rdf/vs19_723_002`;
  installVote(true, 2, secretBallot);
  const result = expectParity(await runToolContract(getVoteTool, { key: secretBallot }));
  expect(result).toHaveProperty(
    'positions.0',
    expect.objectContaining({
      published_position: 'Ha votato',
      position: 'voted_direction_withheld',
    }),
  );
  expect(result).toHaveProperty(
    'position_counts',
    expect.arrayContaining([
      { position: 'voted_direction_withheld', count: 2 },
      { position: 'other', count: 0 },
    ]),
  );
  expect(result).toHaveProperty(
    'group_breakdown.0.counts',
    expect.arrayContaining([{ position: 'voted_direction_withheld', count: 2 }]),
  );
  expect(result).toHaveProperty('notices', [
    expect.objectContaining({ code: 'vote_direction_withheld' }),
  ]);
  const filtered = expectParity(
    await runToolContract(getVoteTool, { key: secretBallot, roster: { position: 'for' } }),
  );
  expect(filtered).toHaveProperty('positions', []);
  expect(filtered).toHaveProperty('notices', [
    expect.objectContaining({ code: 'vote_direction_withheld' }),
  ]);

  const incomplete = `${camera}votazione.rdf/vs19_723_003`;
  installVote(true, 3, incomplete);
  const mismatch = expectParity(await runToolContract(getVoteTool, { key: incomplete }));
  expect(mismatch.notices).toContainEqual(
    expect.objectContaining({
      code: 'vote_tally_discrepancy',
      message: expect.stringContaining('(present: 3 published, 2 roster)'),
    }),
  );
  const reference = expectParity(
    await runToolContract(listReferenceTool, { topic: 'vote_positions' }),
  );
  expect(reference.items).toContainEqual({
    chamber: 'camera',
    published_position: 'Ha votato',
    position: 'voted_direction_withheld',
  });
});

it('skips roster queries for metadata-only requests and preserves the missing envelope', async () => {
  const key = `${camera}votazione.rdf/vs19_723_004`;
  const requests = installVote(false, 2, key);
  const result = expectParity(await runToolContract(getVoteTool, { key, roster: 'none' }));
  expect(result).toMatchObject({
    found: true,
    tally: { present: 2, voting: 2, for: 1, against: 1 },
  });
  expect(result).not.toHaveProperty('positions');
  expect(result).not.toHaveProperty('position_counts');
  expect(result).not.toHaveProperty('group_breakdown');
  expect(
    requests.some(({ query }) => query.includes('?member') || query.includes('?attendance')),
  ).toBe(false);
  const missing = expectParity(
    await runToolContract(getVoteTool, { key: 'camera:vs19_723_005', roster: 'none' }),
  );
  expect(missing).toMatchObject({ found: false, key: 'camera:vs19_723_005' });
  expect(missing).not.toHaveProperty('positions');
});

it('counts only matched roster positions and retains vote-wide totals and dated names', async () => {
  const key = `${camera}votazione.rdf/vs19_723_006`;
  installVote(false, 2, key);
  const byMember = expectParity(
    await runToolContract(getVoteTool, {
      key,
      roster: { member_id: 'camera:301558' },
      group_breakdown: false,
    }),
  );
  expect(byMember.positions).toEqual([
    {
      member_id: 'camera:301558',
      position: 'for',
      published_position: 'Favorevole',
      group_id: 'camera:gr01',
      group_name: 'Gruppo',
    },
  ]);
  expect(byMember).toHaveProperty('tally', { present: 2, voting: 2, for: 1, against: 1 });
  expect(byMember).toHaveProperty('notices', []);
  expect(byMember).not.toHaveProperty('group_breakdown');
  const byPosition = expectParity(
    await runToolContract(getVoteTool, { key, roster: { position: 'against' } }),
  );
  expect(byPosition).toHaveProperty('positions', [
    expect.objectContaining({ member_id: 'camera:302021' }),
  ]);
  expect(byPosition).toHaveProperty(
    'group_breakdown.0.counts',
    expect.arrayContaining([
      { position: 'against', count: 1 },
      { position: 'for', count: 0 },
    ]),
  );
  const empty = expectParity(
    await runToolContract(getVoteTool, { key, roster: { position: 'abstained' } }),
  );
  expect(empty).toHaveProperty('positions', []);
  expect(empty).toHaveProperty('group_breakdown', []);
  expect(empty.position_counts).toEqual(
    expect.arrayContaining([
      { position: 'against', count: 0 },
      { position: 'for', count: 0 },
    ]),
  );
});

it('returns selector recovery for malformed roster member keys before reaching Camera', async () => {
  const requests = installSparqlFixture(() => {
    throw Error('An invalid selector should not reach the publisher.');
  });
  const result = await runToolContract(getVoteTool, {
    key: vote,
    roster: { member_id: 'invalid' },
  });
  expect(result).toMatchObject({
    isError: true,
    structuredContent: {
      error: {
        data: {
          reason: 'invalid_selector',
          field: 'member_id',
          recovery: { hint: expect.stringContaining('identifiers reference topic') },
        },
      },
    },
  });
  expect(resultText(result)).toContain('identifiers reference topic');
  expect(requests).toHaveLength(0);
});

it('provides one short clickable label per distinct URL while preserving JSON values', () => {
  const source = 'https://example.org/reports/full?category=debates#speaker';
  const sitting = 'https://example.org/reports/full?category=debates';
  const payload = { source, sitting, copy: source };
  const text = formatResult(payload)[0]?.text ?? '';
  expect(text).toContain(JSON.stringify(payload, null, 2));
  expect(text).toContain(
    `[source 1 · example.org](<${source}>)\n- [sitting 2 · example.org](<${sitting}>)`,
  );
});
