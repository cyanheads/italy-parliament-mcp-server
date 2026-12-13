/** @fileoverview Bill phase keys and dates in every lexical form the publishers use. */

import { describe, expect, it } from 'vitest';
import {
  canonicalBillPhase,
  isoDate,
  matchBillKey,
  matchMemberId,
  matchVoteKey,
  parseBillKey,
  parseMemberId,
  parseVoteKey,
} from '@/services/parliament/identifiers.js';
import { billFromLabel } from '@/services/parliament/vote-queries.js';

/** Every Senate `osr:fase` key in legislatures 13–19 that falls outside the hyphen-only grammar. */
const censusKeys = [
  ['13', 'S.637-644-B/BIS', '13:S.637-644-B/BIS'],
  ['14', 'S.1296-B/BIS', '14:S.1296-B/BIS'],
  ['14', 'S.3600/BIS', '14:S.3600/BIS'],
  ['14', 'S.3723-B/BIS', '14:S.3723-B/BIS'],
  ['15', 'C.1746-QUATER DECIES', '15:C.1746-quater decies'],
  ['15', 'C.1746-QUINQUIES DECIES', '15:C.1746-quinquies decies'],
  ['15', 'C.1746-SEPTIES DECIES', '15:C.1746-septies decies'],
  ['15', 'C.1746-SEXIES DECIES', '15:C.1746-sexies decies'],
  ['15', 'C.1746-TER DECIES', '15:C.1746-ter decies'],
  ['16', 'C.3209-BIS-B/TER', '16:C.3209-bis-b/ter'],
  ['16', 'C.5534-QUATER DECIES', '16:C.5534-quater decies'],
  ['16', 'C.5534-QUINQUIES DECIES', '16:C.5534-quinquies decies'],
  ['16', 'C.5534-TER DECIES', '16:C.5534-ter decies'],
  ['16', 'S.1167-B/BIS', '16:S.1167-B/BIS'],
  ['17', 'C.4127-BIS/I', '17:C.4127-bis/i'],
  ['17', 'C.4768/II', '17:C.4768/ii'],
  ['17', 'S.2960/I', '17:S.2960/I'],
  ['17', 'S.57/bis', '17:S.57/bis'],
  ['18', 'C.1334/I', '18:C.1334/i'],
  ['18', 'C.2790-BIS/I', '18:C.2790-bis/i'],
  ['18', 'S.1586/I', '18:S.1586/I'],
  ['18', 'S.2448/I', '18:S.2448/I'],
  ['18', 'S.981/II', '18:S.981/II'],
  ['19', 'C.2112-bis/I', '19:C.2112-bis/i'],
  ['19', 'C.643-BIS/I', '19:C.643-bis/i'],
  ['19', 'S.1689/I', '19:S.1689/I'],
  ['19', 'S.926/I', '19:S.926/I'],
] as const;

describe('Senate phase keys with a / part or a spaced ordinal (#44)', () => {
  it('reads every published census key, keeping Senate casing and lowercasing Camera numbers', () => {
    for (const [term, published, canonical] of censusKeys) {
      expect(canonicalBillPhase.test(published), published).toBe(true);
      const parsed = parseBillKey(`${term}:${published}`);
      expect(parsed.key, published).toBe(canonical);
      // Camera act URIs carry hyphen suffixes only, so these Camera numbers have no Camera URI.
      expect(parsed, published).not.toHaveProperty('uri');
    }
    expect(parseBillKey('19:S.57/BIS')).toEqual({
      chamber: 'senato',
      legislature: 19,
      number: '57/BIS',
      key: '19:S.57/BIS',
    });
    expect(parseBillKey('19:C. 643-BIS/I')).toEqual({
      chamber: 'camera',
      legislature: 19,
      number: '643-bis/i',
      key: '19:C.643-bis/i',
    });
    expect(parseBillKey('15:A.C. 1746-TER DECIES')).toMatchObject({
      key: '15:C.1746-ter decies',
    });
  });

  it('keeps the Camera URI of every hyphen-only Camera key and the #33 casing decision', () => {
    expect(parseBillKey('12:C.1365-bis-B')).toEqual({
      chamber: 'camera',
      legislature: 12,
      number: '1365-bis-b',
      key: '12:C.1365-bis-b',
      uri: 'http://dati.camera.it/ocd/attocamera.rdf/ac12_1365-bis-b',
    });
    expect(parseBillKey('19:C.643-BIS').uri).toBe(
      'http://dati.camera.it/ocd/attocamera.rdf/ac19_643-bis',
    );
    expect(parseBillKey('12:C.21BIS').uri).toBe(
      'http://dati.camera.it/ocd/attocamera.rdf/ac12_21bis',
    );
    expect(parseBillKey('19:S.1184-bis-b').key).toBe('19:S.1184-bis-b');
  });

  it.each([
    '19:C.1/2',
    '19:C.643-BIS/I/II',
    '19:C.1234-bis Votazione',
    '19:C.1234 decies',
    '19:S.5/ I',
    '19:C.1746-ter  decies',
    '19:C.643-bis/',
    'http://dati.camera.it/ocd/attocamera.rdf/ac19_643-bis/i',
    'http://dati.camera.it/ocd/attocamera.rdf/ac15_1746-ter decies',
  ])('rejects %s as a selector and reads it as no bill key', (input) => {
    expect(() => parseBillKey(input)).toThrow(
      expect.objectContaining({
        data: expect.objectContaining({ field: 'key', reason: 'invalid_selector' }),
      }),
    );
    expect(matchBillKey(input)).toBeUndefined();
  });

  it('reads a published key without throwing and returns the same result as parseBillKey', () => {
    for (const input of [
      '19:S.1689/I',
      'http://dati.camera.it/ocd/attocamera.rdf/ac19_1917-B',
      'https://dati.senato.it/ddl/56371.html',
      'A.C. 3189',
    ])
      expect(matchBillKey(input)).toEqual(parseBillKey(input));
    expect(matchBillKey('unknown:S.1822')).toBeUndefined();
  });

  it('parses Senate vote labels that print a / part without swallowing the following word', () => {
    expect(billFromLabel('senato', 14, 'Disegno di legge n. 1296-B/BIS. Votazione finale')).toBe(
      '14:S.1296-B/BIS',
    );
    expect(billFromLabel('senato', 15, 'Disegno di legge n. 1746-TER DECIES')).toBe(
      '15:S.1746-TER DECIES',
    );
    expect(billFromLabel('senato', 19, 'Disegno di legge n. 1234-bis Conversione')).toBeUndefined();
  });
});

describe('non-throwing member and vote identifier matchers (#51)', () => {
  it('matches every valid member key and official URI identically to parseMemberId', () => {
    for (const input of [
      'camera:301558',
      'CAMERA:PR4189',
      'senato:32600',
      'http://dati.camera.it/ocd/persona.rdf/p301558',
      'https://dati.camera.it/ocd/persona.rdf/pr4189',
      'http://dati.camera.it/ocd/deputato.rdf/d301558_19',
      'http://dati.camera.it/ocd/deputato.rdf/dr4189_k13',
      'http://dati.camera.it/ocd/deputato.rdf/dr4189_013',
      'http://dati.camera.it/ocd/deputato.rdf/d301558_costituente',
      'http://dati.senato.it/senatore/32600',
      'https://dati.senato.it/senatore/32600.html',
    ]) {
      expect(matchMemberId(input), input).toEqual(parseMemberId(input));
    }
  });

  it.each([
    '',
    'http://dati.camera.it/ocd/organo.rdf/presidenza',
    'http://dati.senato.it/organo/presidenza',
    'http://dati.camera.it/ocd/deputato.rdf/d301558_0',
    'http://dati.camera.it/ocd/deputato.rdf/d301558_k31',
    'camera:abc',
    'senato:pr1',
    'https://example.org/senatore/32600',
  ])(
    'returns undefined from matchMemberId and throws invalid_selector from parseMemberId for %s',
    (input) => {
      expect(matchMemberId(input)).toBeUndefined();
      expect(() => parseMemberId(input)).toThrow(
        expect.objectContaining({
          data: expect.objectContaining({ field: 'member_id', reason: 'invalid_selector' }),
        }),
      );
    },
  );

  it('matches every valid vote key and official URI identically to parseVoteKey', () => {
    for (const input of [
      'camera:vs19_753_001',
      'CAMERA:VS19_753_001',
      'vs19_753_001',
      'http://dati.camera.it/ocd/votazione.rdf/vs19_753_001',
      'https://dati.camera.it/ocd/votazione.rdf/vs19_753_001',
      'senato:19-469-6',
      'SENATO:19-469-6',
      'http://dati.senato.it/votazione/19-469-6',
      'https://dati.senato.it/votazione/19-469-6.html',
    ]) {
      expect(matchVoteKey(input), input).toEqual(parseVoteKey(input));
    }
  });

  it.each([
    '',
    'http://dati.camera.it/ocd/votazione.rdf/bad_id',
    'http://dati.camera.it/ocd/votazione.rdf/vs0_1_1',
    'http://dati.senato.it/votazione/0-1-1',
    'http://dati.senato.it/votazione/19-469',
    'camera:19-469-6',
    'senato:vs19_753_001',
    'https://example.org/votazione/19-469-6',
  ])(
    'returns undefined from matchVoteKey and throws invalid_selector from parseVoteKey for %s',
    (input) => {
      expect(matchVoteKey(input)).toBeUndefined();
      expect(() => parseVoteKey(input)).toThrow(
        expect.objectContaining({
          data: expect.objectContaining({ field: 'key', reason: 'invalid_selector' }),
        }),
      );
    },
  );
});

describe('published date forms', () => {
  it.each([
    ['2011-03-10', '2011-03-10'],
    ['20110310', '2011-03-10'],
    // Senate signature dates (osr:dataAggiuntaFirma, osr:dataRitiroFirma) are typed xsd:date with a midnight time.
    ['2011-03-10 00:00:00.0', '2011-03-10'],
    ['2026-12-04 00:00:00.0', '2026-12-04'],
    // A published calendar date is kept as published, even when its year is implausible.
    ['0218-04-18 00:00:00.0', '0218-04-18'],
  ])('normalizes %s to %s', (published, expected) => {
    expect(isoDate(published)).toBe(expected);
  });

  it.each([
    undefined,
    '',
    '2011-03-10 13:45:00.0',
    '2011-03-10T00:00:00Z',
    '2011-03-10 00:00:00+01:00',
    '2011-02-30 00:00:00.0',
    '2011-02-30',
    '20110230',
    '2011-03-10 00:00',
    '0000-00-00 00:00:00.0',
  ])('leaves %s unknown', (published) => {
    expect(isoDate(published)).toBeUndefined();
  });
});

describe('bill key, label, and date parsing time', () => {
  // Rejected inputs throw from parseBillKey; they are timed the same as accepted ones.
  const parse = (input: string) => {
    try {
      return parseBillKey(input);
    } catch {
      return;
    }
  };
  const label = (input: string) => billFromLabel('senato', 19, input);
  const spaces = (size: number) => ' '.repeat(size);
  /** `maxSize` stays below Bun's slower regex mode, which some suffix shapes enter past ~80k characters. */
  const shapes: {
    name: string;
    build: (size: number) => string;
    run: (input: string) => unknown;
    maxSize: number;
  }[] = [
    { name: 'key digit run', build: (n) => `19:C.${'1'.repeat(n)}!`, run: parse, maxSize: 320_000 },
    { name: 'bare chamber, spaces', build: (n) => `C${spaces(n)}!`, run: parse, maxSize: 320_000 },
    { name: 'C. then spaces', build: (n) => `C.${spaces(n)}!`, run: parse, maxSize: 320_000 },
    { name: 'A.C prefix spaces', build: (n) => `A.${spaces(n)}!`, run: parse, maxSize: 320_000 },
    { name: 'AC then spaces', build: (n) => `AC${spaces(n)}!`, run: parse, maxSize: 320_000 },
    { name: 'DDL S spaces', build: (n) => `DDL S${spaces(n)}!`, run: parse, maxSize: 320_000 },
    { name: 'term without colon', build: (n) => 'x'.repeat(n), run: parse, maxSize: 320_000 },
    {
      name: 'suffixes, open slash',
      build: (n) => `19:C.1${'-a'.repeat(n / 2)}/`,
      run: parse,
      maxSize: 40_000,
    },
    {
      name: 'repeated ordinal',
      build: (n) => `19:C.1-TER${' DECIES'.repeat(Math.ceil(n / 7))}`,
      run: parse,
      maxSize: 320_000,
    },
    {
      name: 'section line break',
      build: (n) => `${'§1 x'.repeat(Math.ceil(n / 4))}\ny`,
      run: parse,
      maxSize: 320_000,
    },
    {
      name: 'breaks throughout',
      build: (n) => '  \r\n'.repeat(Math.ceil(n / 4)),
      run: parse,
      maxSize: 320_000,
    },
    {
      name: 'canonical phase, slash letters',
      build: (n) => `S.1/${'a'.repeat(n)}1`,
      run: (input) => canonicalBillPhase.test(input),
      maxSize: 320_000,
    },
    {
      name: 'midnight time, zero run',
      build: (n) => `2011-03-10 00:00:00.${'0'.repeat(n)}x`,
      run: isoDate,
      maxSize: 320_000,
    },
    {
      name: 'vote label, spaces after ordinal',
      build: (n) => `Disegno di legge n. 1-TER${spaces(n)}x`,
      run: label,
      maxSize: 320_000,
    },
    {
      name: 'vote label, open slash',
      build: (n) => `Disegno di legge n. 1${'-a'.repeat(n / 2)}/`,
      run: label,
      maxSize: 40_000,
    },
    {
      name: 'vote label, breaks throughout',
      build: (n) => `Disegno di legge n. 1${'  \r\n'.repeat(Math.ceil(n / 4))}`,
      run: label,
      maxSize: 320_000,
    },
  ];
  const baseSize = 5_000;
  // Per-call CPU bound at every size.
  const maxCallMicros = 100_000;

  /** Least per-call thread CPU time over several timed batches of calls. */
  function cpuMicros(run: (input: string) => unknown, input: string) {
    const calls = Math.max(3, Math.round(200_000 / input.length));
    let least = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 5; round += 1) {
      const start = process.threadCpuUsage();
      for (let call = 0; call < calls; call += 1) run(input);
      const spent = process.threadCpuUsage(start);
      least = Math.min(least, (spent.user + spent.system) / calls);
    }
    return least;
  }

  it('grows linearly with input size on adversarial shapes', { timeout: 0 }, () => {
    for (const { name, build, run, maxSize } of shapes) {
      const base = build(baseSize);
      run(base);
      let size = baseSize * 2;
      for (; size < maxSize; size *= 2)
        expect(cpuMicros(run, build(size)), `${name} at ${size}`).toBeLessThan(maxCallMicros);
      const large = build(maxSize);
      let growth = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair += 1) {
        const baseMicros = Math.max(cpuMicros(run, base), 1);
        const largeMicros = cpuMicros(run, large);
        expect(largeMicros, `${name} at ${maxSize}`).toBeLessThan(maxCallMicros);
        growth = Math.min(growth, largeMicros / baseMicros);
      }
      // Linear growth matches the size ratio; the bound allows four times it.
      expect(growth, `${name} growth over ${maxSize / baseSize}x`).toBeLessThan(
        (4 * maxSize) / baseSize,
      );
    }
  });
});
