/** @fileoverview Bill keys, bill links, and signature dates in the lexical forms the publishers use, on both MCP surfaces. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBillTool } from '@/mcp-server/tools/definitions/get-bill.tool.js';
import { getVoteTool } from '@/mcp-server/tools/definitions/get-vote.tool.js';
import { searchBillsTool } from '@/mcp-server/tools/definitions/search-bills.tool.js';
import { searchDebatesTool } from '@/mcp-server/tools/definitions/search-debates.tool.js';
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

afterEach(() => vi.unstubAllGlobals());

const noticeCodes = (data: Record<string, unknown>) =>
  (data.notices as { code: string }[]).map(({ code }) => code);

function unexpected(query: string): never {
  throw Error(`Unexpected query ${query}`);
}

function unreadable(value: string, records: string) {
  return {
    code: 'unreadable_bill_link',
    message: `Published bill link "${value}" on ${records} is not a readable bill key and is not listed.`,
    reference_topic: 'identifiers',
  };
}

describe('Senate phase keys with a / part or a spaced ordinal (#44)', () => {
  it.each([
    {
      input: '19:C.643-BIS/I',
      term: '19',
      iterId: '52048',
      ddlId: '56371',
      published: 'C.643-BIS/I',
      key: '19:C.643-bis/i',
    },
    {
      input: 'http://dati.senato.it/ddl/56371',
      term: '19',
      iterId: '52048',
      ddlId: '56371',
      published: 'C.643-BIS/I',
      key: '19:C.643-bis/i',
    },
    {
      input: '15:C.1746-TER DECIES',
      term: '15',
      iterId: '26991',
      ddlId: '26991',
      published: 'C.1746-TER DECIES',
      key: '15:C.1746-ter decies',
    },
  ])('shows $input from the Senate index without a Camera act lookup', async (c) => {
    const iter = `${senate}iterDdl/${c.iterId}`;
    const ddl = `${senate}ddl/${c.ddlId}`;
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') return [];
      if (query.includes('?stepMatched')) {
        expect(query).toContain(
          c.input.startsWith('http') ? `"${ddl}"` : `"${c.published.toLowerCase()}"`,
        );
        return [{ root: uri(iter), term: literal(c.term) }];
      }
      if (query.includes('?orderRead'))
        return [
          {
            root: uri(iter),
            phase: uri(ddl),
            orderRead: literal('1'),
            key: literal(c.published),
            title: literal('Nota di variazioni al bilancio'),
          },
        ];
      return [];
    });
    const result = await runToolContract(getBillTool, { key: c.input });
    const data = expectParity(result);
    expect(data).toMatchObject({
      found: true,
      iter_id: iter,
      legislature_applied: Number(c.term),
      phases: [{ key: c.key, chamber: 'camera', number: c.key.split('.')[1], uri: ddl }],
    });
    const message = `Camera's identifier for ${c.key} is unknown, so its Camera records were not looked up. The phase is shown as recorded in the Senate index.`;
    expect(data.notices).toContainEqual({ code: 'camera_phase_not_looked_up', message });
    expect(resultText(result)).toContain(message);
    expect(noticeCodes(data)).not.toContain('camera_phase_unpublished');
    expect(
      requests.some(
        ({ chamber, query }) =>
          chamber === 'camera' && query.includes(`attocamera.rdf/ac${c.term}_`),
      ),
    ).toBe(false);
  });

  it('reads a Senate phase whose published web links carry a raw space', async () => {
    // A key and ids unique to this case: the transport caches identical queries across cases in a file.
    const iter = `${senate}iterDdl/26993`;
    const ddl = `${senate}ddl/26993`;
    const page =
      'http://www.camera.it/_dati/leg15/lavori/schedela/trovaschedacamera_wai.asp?PDL=1746-QUATER DECIES';
    const text = 'https://www.senato.it/japp/bgt/showdoc/15/DDLPRES/0/1746-QUATER DECIES.pdf';
    installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') return [];
      if (query.includes('?stepMatched')) return [{ root: uri(iter), term: literal('15') }];
      if (query.includes('?orderRead'))
        return [
          {
            root: uri(iter),
            phase: uri(ddl),
            orderRead: literal('1'),
            key: literal('C.1746-QUATER DECIES'),
            title: literal('Disposizioni per la formazione del bilancio'),
            page: uri(page),
          },
        ];
      if (query.includes('?kind ?text'))
        return [{ root: uri(ddl), kind: uri(`${senate}osr/URLTesto`), text: uri(text) }];
      return [];
    });
    const data = expectParity(
      await runToolContract(getBillTool, { key: '15:C.1746-QUATER DECIES' }),
    );
    expect(data).toMatchObject({
      found: true,
      phases: [
        {
          key: '15:C.1746-quater decies',
          uri: ddl,
          page_url:
            'http://www.camera.it/_dati/leg15/lavori/schedela/trovaschedacamera_wai.asp?PDL=1746-QUATER%20DECIES',
          texts: [
            {
              kind: 'URLTesto',
              url: 'https://www.senato.it/japp/bgt/showdoc/15/DDLPRES/0/1746-QUATER%20DECIES.pdf',
            },
          ],
        },
      ],
    });
  });

  it('keeps the published casing of a Senate slash phase and its Camera-numbered sibling', async () => {
    const iter = `${senate}iterDdl/55089`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') return [];
      if (query.includes('?stepMatched')) {
        expect(query).toContain('"s.1689/i"');
        return [{ root: uri(iter), term: literal('19') }];
      }
      if (query.includes('?orderRead'))
        return [
          {
            root: uri(iter),
            phase: uri(`${senate}ddl/59799`),
            orderRead: literal('1'),
            key: literal('S.1689/I'),
            title: literal('Nota di variazioni'),
          },
          {
            root: uri(iter),
            phase: uri(`${senate}ddl/59800`),
            orderRead: literal('2'),
            key: literal('C.2112-bis/I'),
            title: literal('Nota di variazioni'),
          },
        ];
      return [];
    });
    const data = expectParity(await runToolContract(getBillTool, { key: '19:s.1689/i' }));
    expect(data).toMatchObject({
      found: true,
      phases: [
        { key: '19:S.1689/I', chamber: 'senato', uri: `${senate}ddl/59799` },
        { key: '19:C.2112-bis/i', chamber: 'camera', uri: `${senate}ddl/59800` },
      ],
    });
    expect(noticeCodes(data).filter((code) => code === 'camera_phase_not_looked_up')).toHaveLength(
      1,
    );
  });

  it('returns every iter of a search page whose Senate batch holds a slash phase', async () => {
    const plain = `${senate}iterDdl/55208`;
    const slash = `${senate}iterDdl/52048`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') unexpected(query);
      if (query.includes('AS ?date'))
        return [
          { root: uri(plain), date: literal('2026-11-20') },
          { root: uri(slash), date: literal('2026-11-19') },
        ];
      if (query.includes('?orderRead'))
        return [
          {
            root: uri(plain),
            phase: uri(`${senate}ddl/59945`),
            orderRead: literal('1'),
            key: literal('S.1822'),
            title: literal('Bilancio di previsione'),
          },
          {
            root: uri(slash),
            phase: uri(`${senate}ddl/56371`),
            orderRead: literal('1'),
            key: literal('C.643-BIS/I'),
            title: literal('Nota di variazioni'),
          },
          {
            root: uri(slash),
            phase: uri(`${senate}ddl/57824`),
            orderRead: literal('2'),
            key: literal('S.926/I'),
            title: literal('Nota di variazioni'),
          },
        ];
      unexpected(query);
    });
    const data = expectParity(await runToolContract(searchBillsTool, { legislature: 19 }));
    expect(data).toMatchObject({
      items: [
        { iter_id: plain, phase_keys: ['19:S.1822'] },
        {
          iter_id: slash,
          phase_keys: ['19:C.643-bis/i', '19:S.926/I'],
          records: [
            { key: '19:C.643-bis/i', uri: `${senate}ddl/56371` },
            { key: '19:S.926/I', uri: `${senate}ddl/57824` },
          ],
        },
      ],
      sources: [{ chamber: 'senato' }],
      next_cursor: null,
    });
    expect(noticeCodes(data)).not.toContain('partial_source_coverage');
  });

  it('reports a Camera key Camera cannot identify as not looked up, without a publisher request', async () => {
    const requests = installSparqlFixture((query) => unexpected(query));
    const data = expectParity(await runToolContract(getBillTool, { key: '12:C.100/I' }));
    expect(data).toMatchObject({ found: false, key: '12:C.100/i', sources: [] });
    expect(noticeCodes(data)).toEqual([
      'legislature_coverage',
      'camera_phase_not_looked_up',
      'not_found',
    ]);
    expect(data.notices).toContainEqual({
      code: 'camera_phase_not_looked_up',
      message:
        "Camera's identifier for 12:C.100/i is unknown, so its Camera records were not looked up.",
    });
    expect(requests).toHaveLength(0);
  });

  it('surfaces the Senate failure when a Camera key Camera cannot identify has no Senate answer', async () => {
    const requests = installSparqlFixture((query, chamber) =>
      chamber === 'senato' ? new Response(null, { status: 504 }) : unexpected(query),
    );
    const result = await runToolContract(getBillTool, { key: '18:C.2790-BIS/I' });
    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'upstream_timeout', chamber: 'senato' } } },
    });
    expect(requests.every(({ chamber }) => chamber === 'senato')).toBe(true);
  });
});

describe('published bill links on votes and debates (#44)', () => {
  it('lists a slash phase on a Senate vote and names an unreadable published link', async () => {
    const vote = `${senate}votazione/14-824-106`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') unexpected(query);
      if (query.includes('?linked'))
        return [
          {
            v: uri(vote),
            linked: uri(`${senate}ddl/22344`),
            phase: literal('S.1296-B/BIS'),
            phaseTerm: literal('14'),
          },
          {
            v: uri(vote),
            linked: uri(`${senate}ddl/22345`),
            phase: literal('S.1296-B/BIS/TER'),
            phaseTerm: literal('14'),
          },
        ];
      if (query.includes('?label'))
        return [
          {
            v: uri(vote),
            label: literal('Disegno di legge n. 1296-B/BIS. Votazione finale'),
            esito: literal('approvato'),
          },
        ];
      return [];
    });
    const result = await runToolContract(getVoteTool, {
      key: 'senato:14-824-106',
      roster: 'none',
    });
    const data = expectParity(result);
    expect(data).toMatchObject({
      found: true,
      key: 'senato:14-824-106',
      bill: { key: '14:S.1296-B/BIS', basis: 'agenda_item' },
    });
    expect(data).not.toHaveProperty('bills');
    expect(data.notices).toContainEqual(unreadable('S.1296-B/BIS/TER', 'senato:14-824-106'));
    expect(resultText(result)).toContain('is not a readable bill key');
  });

  it('names an unreadable Camera act link on a Camera vote and keeps the readable one', async () => {
    const vote = `${camera}votazione.rdf/vs19_100_001`;
    const odd = `${camera}attocamera.rdf/ac19_643-bis/i`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') unexpected(query);
      if (query.includes('?linked'))
        return [
          { v: uri(vote), linked: uri(`${camera}attocamera.rdf/ac19_3189`) },
          { v: uri(vote), linked: uri(odd) },
        ];
      if (query.includes('?property'))
        return [
          { v: uri(vote), property: uri(`${dc}date`), value: literal('20250610') },
          { v: uri(vote), property: uri(`${camera}approvato`), value: literal('1') },
        ];
      return [];
    });
    const data = expectParity(
      await runToolContract(getVoteTool, { key: 'camera:vs19_100_001', roster: 'none' }),
    );
    expect(data).toMatchObject({ found: true, bill: { key: '19:C.3189', basis: 'linked' } });
    expect(data).not.toHaveProperty('bills');
    expect(data.notices).toContainEqual(unreadable(odd, 'camera:vs19_100_001'));
  });

  it('filters votes by a slash bill_key and names an unreadable link only on the page that carries it', async () => {
    const first = `${senate}votazione/19-300-2`;
    const second = `${senate}votazione/19-300-1`;
    const links: Record<string, string[]> = {
      [first]: ['S.1689/I', 'S.1689/I/II'],
      [second]: ['S.1689/I'],
    };
    installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') unexpected(query);
      const page = [first, second].filter((vote) => query.includes(`<${vote}>`));
      if (query.includes('AS ?orderDate')) {
        expect(query).toContain('LCASE(STR(?phase)) IN ("s.1689/i")');
        return query.includes(`STR(?v) < "${first}"`)
          ? [{ v: uri(second), orderDate: literal('2025-12-01') }]
          : [
              { v: uri(first), orderDate: literal('2025-12-02') },
              { v: uri(second), orderDate: literal('2025-12-01') },
            ];
      }
      if (query.includes('?linked'))
        return page.flatMap((vote) =>
          (links[vote] ?? []).map((phase) => ({
            v: uri(vote),
            linked: uri(`${senate}ddl/59799`),
            phase: literal(phase),
            phaseTerm: literal('19'),
          })),
        );
      if (query.includes('?label'))
        return page.map((vote) => ({ v: uri(vote), esito: literal('approvato') }));
      return [];
    });
    const input = { chamber: 'senato', bill_key: '19:S.1689/I', limit: 1 } as const;
    const firstPage = expectParity(await runToolContract(searchVotesTool, input));
    expect(firstPage).toMatchObject({
      items: [{ key: 'senato:19-300-2', bill: { key: '19:S.1689/I', basis: 'agenda_item' } }],
      next_cursor: expect.any(String),
    });
    expect(firstPage.notices).toContainEqual(unreadable('S.1689/I/II', 'senato:19-300-2'));
    const nextPage = expectParity(
      await runToolContract(searchVotesTool, { ...input, cursor: continuation(firstPage) }),
    );
    expect(nextPage).toMatchObject({
      items: [{ key: 'senato:19-300-1', bill: { key: '19:S.1689/I', basis: 'agenda_item' } }],
      next_cursor: null,
    });
    expect(noticeCodes(nextPage)).not.toContain('unreadable_bill_link');
  });

  it('filters Senate debates by a slash bill_key and names an unreadable published phase', async () => {
    const iter = `${senate}iterDdl/55089`;
    const speech = `${senate}intervento/int_prim-30000-1-1`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') unexpected(query);
      if (query.includes('?stepMatched')) {
        expect(query).toContain('"s.1689/i"');
        return [{ root: uri(iter), term: literal('19') }];
      }
      if (query.includes('?orderRead'))
        return [
          {
            root: uri(iter),
            phase: uri(`${senate}ddl/59799`),
            orderRead: literal('1'),
            key: literal('S.1689/I'),
            title: literal('Nota di variazioni'),
          },
        ];
      if (query.includes('?phaseTerm'))
        return ['S.1689/I', 'S.1689/I/II'].map((phase) => ({
          root: uri(speech),
          senator: uri(`${senate}senatore/32600`),
          name: literal('Ada Rossi'),
          agenda: uri(`${senate}oggettotrattazione/30000-1`),
          phase: literal(phase),
          phaseTerm: literal('19'),
        }));
      if (query.includes('osr:Intervento')) {
        expect(query).toContain('59799');
        return [
          {
            root: uri(speech),
            sitting: uri(`${senate}sedutaassemblea/30000`),
            term: literal('19'),
            day: literal('2025-12-10'),
          },
        ];
      }
      unexpected(query);
    });
    const data = expectParity(
      await runToolContract(searchDebatesTool, { chamber: 'senato', bill_key: '19:S.1689/I' }),
    );
    expect(data.items).toMatchObject([
      { key: 'senato:int_prim-30000-1-1', bill_key: '19:S.1689/I' },
    ]);
    expect(data.items).not.toHaveProperty('0.bill_keys');
    expect(data.notices).toContainEqual(unreadable('S.1689/I/II', 'senato:int_prim-30000-1-1'));
  });

  it('names a Camera debate act link outside the Camera URI grammar instead of dropping it', async () => {
    const discussion = `${camera}discussione.rdf/dis19_300`;
    const odd = `${camera}attocamera.rdf/ac19_643-bis/i`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'senato') unexpected(query);
      if (query.includes('?intervention')) return [];
      if (query.includes('?kind'))
        return [
          { root: uri(discussion), kind: literal('title'), value: literal('Nota di variazioni') },
          {
            root: uri(discussion),
            kind: literal('bill'),
            value: uri(`${camera}attocamera.rdf/ac19_3189`),
          },
          { root: uri(discussion), kind: literal('bill'), value: uri(odd) },
        ];
      if (query.includes('ocd:dibattito'))
        return [
          {
            root: uri(discussion),
            sitting: uri(`${camera}seduta.rdf/s19_300`),
            term: uri(`${camera}legislatura.rdf/repubblica_19`),
            day: literal('20251210'),
          },
        ];
      unexpected(query);
    });
    const data = expectParity(
      await runToolContract(searchDebatesTool, { chamber: 'camera', legislature: 19 }),
    );
    expect(data.items).toMatchObject([{ key: 'camera:dis19_300', bill_key: '19:C.3189' }]);
    expect(data.items).not.toHaveProperty('0.bill_keys');
    expect(data.notices).toContainEqual(unreadable(odd, 'camera:dis19_300'));
  });

  it('leaves Camera out of a debate search for a phase Camera cannot identify', async () => {
    const iter = `${senate}iterDdl/52048`;
    const requests = installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') unexpected(query);
      if (query.includes('?stepMatched')) return [{ root: uri(iter), term: literal('19') }];
      if (query.includes('?orderRead'))
        return [
          {
            root: uri(iter),
            phase: uri(`${senate}ddl/56371`),
            orderRead: literal('1'),
            key: literal('C.643-BIS/I'),
            title: literal('Nota di variazioni'),
          },
        ];
      unexpected(query);
    });
    const data = expectParity(
      await runToolContract(searchDebatesTool, { bill_key: '19:C.643-BIS/I' }),
    );
    expect(data).toMatchObject({ items: [], next_cursor: null, legislature_applied: 19 });
    expect(data.notices).toContainEqual({
      code: 'camera_phase_not_looked_up',
      message:
        "Camera's identifier for 19:C.643-bis/i is unknown, so its Camera records were not looked up.",
    });
    expect(noticeCodes(data)).toContain('debate_coverage');
    expect(requests.some(({ chamber }) => chamber === 'camera')).toBe(false);
  });
});

describe('Senate signature dates', () => {
  it('reports added_on and withdrawn_on from the published midnight form', async () => {
    const iter = `${senate}iterDdl/55208`;
    const ddl = `${senate}ddl/59945`;
    installSparqlFixture((query, chamber) => {
      if (chamber === 'camera') return [];
      if (query.includes('?stepMatched')) return [{ root: uri(iter), term: literal('19') }];
      if (query.includes('?orderRead'))
        return [
          {
            root: uri(iter),
            phase: uri(ddl),
            orderRead: literal('1'),
            key: literal('S.1822'),
            title: literal('Bilancio di previsione'),
          },
        ];
      if (query.includes('osr:dataAggiuntaFirma'))
        return [
          {
            root: uri(ddl),
            m: uri(`${senate}senatore/32600`),
            g: literal('Ada'),
            f: literal('Rossi'),
            p: literal('1'),
            a: literal('2011-03-10 00:00:00.0'),
          },
          {
            root: uri(ddl),
            m: uri(`${senate}senatore/32601`),
            g: literal('Bruno'),
            f: literal('Bianchi'),
            p: literal('0'),
            a: literal('2011-03-15 00:00:00.0'),
            w: literal('2011-04-01 00:00:00.0'),
          },
        ];
      return [];
    });
    const data = expectParity(await runToolContract(getBillTool, { key: '19:S.1822' }));
    expect(data).toMatchObject({
      found: true,
      phases: [
        {
          key: '19:S.1822',
          signatories: [
            {
              name: 'Ada Rossi',
              member_id: 'senato:32600',
              first_signatory: true,
              added_on: '2011-03-10',
            },
            {
              name: 'Bruno Bianchi',
              member_id: 'senato:32601',
              first_signatory: false,
              added_on: '2011-03-15',
              withdrawn_on: '2011-04-01',
            },
          ],
        },
      ],
    });
  });
});
