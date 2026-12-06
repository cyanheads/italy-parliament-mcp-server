/** @fileoverview Ensure the Senate index treats cross-references separately from ordered phases. */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { searchBillsTool } from '@/mcp-server/tools/definitions/search-bills.tool.js';
import {
  readSenateIters,
  resolveSenateIter,
  senateSignedBills,
} from '@/services/parliament/senate-bills.js';
import { senateGetUrlLength, senateGetUrlMaxBytes } from '@/services/parliament/sparql-client.js';
import {
  expectParity,
  installSparqlFixture,
  literal,
  senate,
  uri,
} from './parliament-contract-fixture.js';

const own = `${senate}iterDdl/55757`;
const referred = `${senate}iterDdl/55763`;
const bill = `${senate}ddl/60577`;
const relatedBill = `${senate}ddl/60584`;
const orderIsPositive = /FILTER\(\?order\w+ > 0\)/u;

afterEach(() => vi.unstubAllGlobals());

it('retains positive later phases in published order', async () => {
  const root = `${senate}iterDdl/55758`;
  installSparqlFixture(() => [
    {
      root: uri(root),
      phase: uri(`${senate}ddl/60579`),
      key: literal('S.1805'),
      orderRead: literal('2'),
      title: literal('Seconda fase'),
    },
    {
      root: uri(root),
      phase: uri(`${senate}ddl/60578`),
      key: literal('C.3175'),
      orderRead: literal('1'),
      title: literal('Prima fase'),
    },
  ]);
  const result = await readSenateIters([root], 19, AbortSignal.timeout(1000));
  expect(result.get(root)?.map(({ key, order }) => [key, order])).toEqual([
    ['19:C.3175', 1],
    ['19:S.1805', 2],
  ]);
});

it('uses only ordered phases for title matching and phase hydration', async () => {
  const phaseRow = (root: string, phase: string, key: string, order: string, title: string) => ({
    root: uri(root),
    phase: uri(phase),
    key: literal(key),
    orderRead: literal(order),
    title: literal(title),
  });
  installSparqlFixture((query) => {
    if (query.includes('SELECT DISTINCT ?root ?title')) {
      return [
        { root: uri(own), title: literal('Bilancio') },
        { root: uri(referred), title: literal('Ratifica') },
        ...(!orderIsPositive.test(query)
          ? [{ root: uri(referred), title: literal('Bilancio') }]
          : []),
      ];
    }
    if (query.includes('AS ?date')) {
      return [referred, own].map((root) => ({ root: uri(root), date: literal('2026-11-18') }));
    }
    if (query.includes('?orderRead ?key ?title')) {
      const positive = [
        phaseRow(own, bill, 'C.3174', '1', 'Bilancio'),
        ...(query.includes('iter:55763')
          ? [phaseRow(referred, relatedBill, 'C.3174-quater', '1', 'Ratifica')]
          : []),
      ];
      if (!orderIsPositive.test(query) && query.includes('iter:55763'))
        positive.push(phaseRow(referred, bill, 'C.3174', '-9', 'Bilancio'));
      return positive;
    }
    throw Error(`Unexpected Senate query ${query}`);
  });
  const result = expectParity(
    await runToolContract(searchBillsTool, {
      legislature: 19,
      origin: 'camera',
      query: 'bilancio',
      limit: 2,
    }),
  );
  expect(result.items).toMatchObject([{ iter_id: own, phase_keys: ['19:C.3174'] }]);
  const phases = await readSenateIters([own, referred], 19, AbortSignal.timeout(1000));
  expect(phases.get(referred)?.map(({ key, order }) => [key, order])).toEqual([
    ['19:C.3174-quater', 1],
  ]);
});

it('resolves the owning iter by phase key or URI and attributes signatures to it once', async () => {
  installSparqlFixture((query) => {
    const roots = orderIsPositive.test(query) ? [own] : [referred, own];
    return query.includes('SELECT DISTINCT ?root ?term')
      ? roots.map((root) => ({ root: uri(root), term: literal('19') }))
      : roots.map((root) => ({ root: uri(root), key: literal('C.3174') }));
  });
  const signal = AbortSignal.timeout(1000);
  await expect(resolveSenateIter({ term: 19, phase: 'C.3174' }, signal)).resolves.toEqual({
    uri: own,
    term: 19,
  });
  await expect(resolveSenateIter({ uri: bill }, signal)).resolves.toEqual({ uri: own, term: 19 });
  await expect(senateSignedBills(19, { cameraPhases: ['C.3174'] }, signal)).resolves.toEqual([
    { root: own, phase: 'C.3174' },
  ]);
});

it('selects the numerically lowest iter when a phase is shared by multiple Senate iters and rejects conflicting terms', async () => {
  const shared = [
    `${senate}iterDdl/53107`,
    `${senate}iterDdl/52019`,
    `${senate}iterDdl/9999`,
    `${senate}iterDdl/52731`,
  ];
  const requests = installSparqlFixture((query) => {
    if (query.includes('s.427-731-888-891-b')) {
      return shared.map((root) => ({ root: uri(root), term: literal('19') }));
    }
    if (query.includes('s.9999')) {
      return [
        { root: uri(`${senate}iterDdl/52019`), term: literal('19') },
        { root: uri(`${senate}iterDdl/52731`), term: literal('18') },
      ];
    }
    return [];
  });
  const signal = AbortSignal.timeout(1000);
  await expect(
    resolveSenateIter({ term: 19, phase: 'S.427-731-888-891-B' }, signal),
  ).resolves.toEqual({
    uri: `${senate}iterDdl/9999`,
    term: 19,
    otherIters: [`${senate}iterDdl/52019`, `${senate}iterDdl/52731`, `${senate}iterDdl/53107`],
  });
  expect(requests.some(({ query }) => query.includes('LIMIT 2'))).toBe(false);
  expect(requests.every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes)).toBe(
    true,
  );
  await expect(resolveSenateIter({ term: 19, phase: 'S.9999' }, signal)).rejects.toMatchObject({
    data: { reason: 'upstream_invalid_response', chamber: 'senato' },
  });
});

it('batches large cameraPhases lists in senateSignedBills within the Senate GET URL budget', async () => {
  const cameraPhases = Array.from({ length: 90 }, (_, i) => `C.${1900 + i}-bis-b`);
  const requests = installSparqlFixture((query) => {
    const matched = cameraPhases.filter((phase) => query.includes(`"${phase.toLowerCase()}"`));
    return matched.map((phase, index) => ({
      root: uri(`${senate}iterDdl/${55000 + index}`),
      key: literal(phase.replace('-bis-b', '-BIS-B')),
    }));
  });
  const signal = AbortSignal.timeout(1000);
  const rows = await senateSignedBills(19, { cameraPhases }, signal);
  expect(rows).toHaveLength(90);
  expect(requests.length).toBeGreaterThan(1);
  expect(requests.every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes)).toBe(
    true,
  );
});
