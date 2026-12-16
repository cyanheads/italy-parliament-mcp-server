/**
 * @fileoverview Senate bill collection hydration in itparl_get_bill: gateway-safe root filters,
 * OFFSET paging with a total order, the 10,000-row sorted window, URL-budgeted batches, and one
 * hydration deadline; Senate-index rapporteurs on Camera phases; partial Camera vote coverage;
 * and the deadline across a whole bill read. A fake Senate endpoint applies the gateway refusals
 * and Virtuoso ordering observed live.
 */
import { Buffer } from 'node:buffer';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBillTool } from '@/mcp-server/tools/definitions/get-bill.tool.js';
import { encodeCursor, noticeSchema } from '@/services/parliament/pagination.js';
import { hydrateSenateBills, type SenatePhase } from '@/services/parliament/senate-bills.js';
import { senateGetUrlLength, senateGetUrlMaxBytes } from '@/services/parliament/sparql-client.js';
import { findBillVotes } from '@/services/parliament/votes.js';
import {
  camera,
  continuation,
  dc,
  expectParity,
  literal,
  resultText,
  senate,
  uri,
} from './parliament-contract-fixture.js';

type Term = ReturnType<typeof uri>;
type Row = Record<string, Term>;
type Chamber = 'camera' | 'senato';

const osr = `${senate}osr/`;
const ddl = (id: number) => `${senate}ddl/${id}`;
const hydrationBudgetMs = 30_000;
/** One deadline across an itparl_get_bill call, inside the 60 s MCP client timeout. */
const billReadBudgetMs = 50_000;

/**
 * Stalled requests still parked when a test ends. A failed test never aborts its stalls, which
 * would hold the shared pacer's slots for every later test; a terminal 404 frees them without a
 * retry that could reach the real fetch.
 */
const parked = new Set<(response: Response) => void>();

/** Hydration rows by the predicate that selects their collection. */
interface Collections {
  assignments?: Row[];
  rapporteurs?: Row[];
  signatures?: Row[];
  texts?: Row[];
}

interface Bill {
  iter: string;
  phases: { key: string; uri: string }[];
  term: number;
}

interface Upstream {
  /** Rows for a request the fixture data does not cover (votes, Camera collections). */
  answer?: (query: string, chamber: Chamber) => Row[] | undefined;
  /** A Camera act answering the Camera fallback lookup. */
  cameraAct?: string;
  /** Hold a request's answer until the returned promise settles. */
  delay?: (query: string, chamber: Chamber) => Promise<void> | undefined;
  /** Requests the endpoint answers with this response instead of the fixture data. */
  fail?: (query: string, chamber: Chamber) => Response | undefined;
  /** Requests that never answer until their transport signal aborts. */
  stall?: (query: string, chamber: Chamber) => boolean;
  /** Row offset a faulty endpoint reads for a requested continuation OFFSET. */
  window?: (offset: number) => number;
}

interface UpstreamRequest {
  /** A stalled request whose transport signal aborted. */
  aborted: boolean;
  chamber: Chamber;
  query: string;
}

function gatewayRefusal(status: number) {
  return new Response('<!DOCTYPE html><title>Errore</title>', {
    status,
    headers: { 'content-type': 'text/html', 'x-cache': 'Error from cloudfront' },
  });
}

function collectionRows(query: string, collections: Collections) {
  if (query.includes('osr:iniziativa')) return collections.signatures ?? [];
  if (query.includes('osr:relatore')) return collections.rapporteurs ?? [];
  if (query.includes('osr:assegnazione')) return collections.assignments ?? [];
  if (query.includes('osr:testoPresentato')) return collections.texts ?? [];
  throw new Error(`Unexpected collection query ${query}`);
}

const termRank = (term: Term | undefined) => (term ? (term.type === 'uri' ? 1 : 2) : 0);

/**
 * Answer one collection page the way the Senate endpoint does: the gateway refuses an IRI root
 * filter beside the CONCAT projection, Virtuoso refuses a filter on a subquery's ?sort alias and
 * pages past its 10,000-row sorted window, and rows equal on every ORDER BY key come back in an
 * order that differs between the first page and later ones.
 */
function collectionPage(query: string, rows: readonly Row[], upstream: Upstream): Row[] | Response {
  if (senateGetUrlLength(query) > 2_048) return gatewayRefusal(403);
  if (/FILTER\(\?root (?:IN|=)/u.test(query)) return gatewayRefusal(403);
  if (query.includes('FILTER(?sort>'))
    return new Response('Virtuoso 37000 Error SP031: ssg_tmpl_X_of_Y(): bad mode needed', {
      status: 400,
      headers: { 'content-type': 'text/plain' },
    });
  const fields = /SELECT DISTINCT ((?:\?\w+ )+)\(CONCAT\(/u
    .exec(query)?.[1]
    ?.trim()
    .split(' ')
    .map((field) => field.slice(1));
  const roots = /FILTER\(STR\(\?root\) IN \(([^)]*)\)\)/u.exec(query)?.[1];
  const order = /ORDER BY ((?:\?\w+ ?)+?) LIMIT/u
    .exec(query)?.[1]
    ?.split(' ')
    .map((field) => field.slice(1));
  const limit = Number(/ LIMIT (\d+)/u.exec(query)?.[1]);
  const offset = Number(/ OFFSET (\d+)/u.exec(query)?.[1] ?? 0);
  if (!fields || roots === undefined || !order || !limit)
    throw new Error(`Unexpected collection query ${query}`);
  if (offset + limit > 10_000) return gatewayRefusal(500);
  const selected = new Set<string>(JSON.parse(`[${roots}]`));
  const ordered = rows
    .filter((row) => selected.has(row.root?.value ?? ''))
    .map((row, index) => {
      const sorted: Row = {
        ...row,
        sort: literal(fields.map((field) => row[field]?.value ?? '').join('|')),
      };
      return { index, row: sorted };
    })
    .sort((a, b) => {
      for (const field of order) {
        const [x, y] = [a.row[field], b.row[field]];
        if (termRank(x) !== termRank(y)) return termRank(x) - termRank(y);
        if (x && y && x.value !== y.value) return x.value < y.value ? -1 : 1;
      }
      return offset === 0 ? a.index - b.index : b.index - a.index;
    });
  const start = offset && upstream.window ? upstream.window(offset) : offset;
  return ordered.slice(start, start + limit).map(({ row }) => row);
}

/**
 * Serve a Senate bill's lookups and hydration collections; Camera answers nothing but the
 * fallback act unless the test answers a request itself.
 */
function installSenateFake(bill: Bill, collections: Collections, upstream: Upstream = {}) {
  const requests: UpstreamRequest[] = [];
  const fixtureRows = (query: string, chamber: Chamber): Row[] | Response => {
    if (chamber === 'senato') {
      if (query.includes(' AS ?sort)'))
        return collectionPage(query, collectionRows(query, collections), upstream);
      if (query.includes('SELECT DISTINCT ?root ?term'))
        return [{ root: uri(bill.iter), term: literal(String(bill.term)) }];
      if (query.includes('?orderRead ?key ?title'))
        return bill.phases.map((phase, index) => ({
          root: uri(bill.iter),
          phase: uri(phase.uri),
          orderRead: literal(String(index + 1)),
          key: literal(phase.key),
          title: literal('Disegno di legge'),
        }));
      return [];
    }
    if (upstream.cameraAct && query.includes('SELECT DISTINCT ?root ?title'))
      return [{ root: uri(upstream.cameraAct), title: literal('Proposta di legge') }];
    return [];
  };
  vi.stubGlobal('fetch', (input: URL, init: RequestInit) => {
    const endpoint = new URL(input);
    const chamber: Chamber = endpoint.hostname === 'dati.camera.it' ? 'camera' : 'senato';
    const query =
      (chamber === 'camera' && init.body instanceof URLSearchParams
        ? init.body
        : endpoint.searchParams
      ).get('query') ?? '';
    const request: UpstreamRequest = { query, chamber, aborted: false };
    requests.push(request);
    if (upstream.stall?.(query, chamber)) {
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => {
            request.aborted = true;
            reject(init.signal?.reason);
          },
          { once: true },
        );
        parked.add(resolve);
      });
    }
    const respond = () => {
      const failure = upstream.fail?.(query, chamber);
      if (failure) return failure;
      const reply = upstream.answer?.(query, chamber) ?? fixtureRows(query, chamber);
      if (reply instanceof Response) return reply;
      const vars = [...new Set(reply.flatMap((row) => Object.keys(row)))];
      return Response.json({ head: { vars }, results: { bindings: reply } });
    };
    const held = upstream.delay?.(query, chamber);
    return held ? held.then(respond) : Promise.resolve(respond());
  });
  return requests;
}

/** Published presenter signatures, named so their ?sort order follows the given index. */
function presenters(root: string, count: number, prefix = 'On. Firmatario') {
  return Array.from({ length: count }, (_, i) => ({
    root: uri(root),
    n: literal(`${prefix} ${String(i).padStart(5, '0')}`),
    p: literal(i === 0 ? '1' : '0'),
  }));
}

const collectionRequests = (requests: { query: string; chamber: Chamber }[], predicate: string) =>
  requests.filter(
    ({ query, chamber }) =>
      chamber === 'senato' && query.includes(' AS ?sort)') && query.includes(predicate),
  );

/** Capture every transport deadline so a test can expire the hydration deadline alone. */
function captureDeadlines() {
  const deadlines: { ms: number; controller: AbortController }[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    deadlines.push({ ms, controller });
    return controller.signal;
  });
  return deadlines;
}

/** Expire the one captured deadline of the given budget. */
const expireDeadline = (deadlines: ReturnType<typeof captureDeadlines>, budgetMs: number) => {
  const matching = deadlines.filter(({ ms }) => ms === budgetMs);
  expect(matching).toHaveLength(1);
  matching[0]?.controller.abort(new DOMException('Deadline expired', 'TimeoutError'));
};
const expireHydration = (deadlines: ReturnType<typeof captureDeadlines>) =>
  expireDeadline(deadlines, hydrationBudgetMs);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Work a released stall resumes must not reach the network.
  vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 404 })));
  for (const release of parked) release(new Response(null, { status: 404 }));
  parked.clear();
});

describe('Senate collection hydration (#49)', () => {
  it('hydrates texts, signatories, rapporteurs and referrals through string-literal root filters', async () => {
    const root = ddl(59945);
    const requests = installSenateFake(
      { iter: `${senate}iterDdl/55208`, term: 19, phases: [{ key: 'S.1822', uri: root }] },
      {
        texts: [
          {
            root: uri(root),
            kind: uri(`${osr}testoPresentato`),
            text: uri('urn:senato:ddl:19:1822'),
          },
        ],
        signatures: [
          {
            root: uri(root),
            m: uri(`${senate}senatore/32600`),
            g: literal('Maria Elisabetta'),
            f: literal('Alberti Casellati'),
            p: literal('1'),
          },
        ],
        rapporteurs: [
          {
            root: uri(root),
            member: uri(`${senate}senatore/29110`),
            given: literal('Anna'),
            family: literal('Bianchi'),
            role: literal('relatore'),
            date: literal('2026-03-04'),
          },
        ],
        assignments: [
          {
            root: uri(root),
            committee: uri(`${senate}commissione/1`),
            label: literal('1ª Commissione permanente'),
            sede: literal('referente'),
            date: literal('2026-02-10'),
          },
        ],
      },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: '19:S.1822' }));
    expect(result).toMatchObject({
      found: true,
      phases: [
        {
          key: '19:S.1822',
          texts: [{ kind: 'testoPresentato', urn: 'urn:senato:ddl:19:1822' }],
          signatories: [
            {
              name: 'Maria Elisabetta Alberti Casellati',
              member_id: 'senato:32600',
              first_signatory: true,
            },
          ],
          rapporteurs: [{ name: 'Anna Bianchi', member_id: 'senato:29110' }],
          referrals: [
            {
              committee_id: `${senate}commissione/1`,
              committee_name: '1ª Commissione permanente',
              sede: 'referente',
              date: '2026-02-10',
            },
          ],
        },
      ],
    });
    const pages = requests.filter(
      ({ query, chamber }) => chamber === 'senato' && query.includes(' AS ?sort)'),
    );
    expect(pages).toHaveLength(4);
    for (const { query } of pages) {
      expect(query).toContain(`FILTER(STR(?root) IN ("${root}"))`);
      expect(query).not.toContain('ddl:');
      expect(senateGetUrlLength(query)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
    }
  });

  it('reads all 654 signatures of a two-phase bill over two OFFSET pages, each once (17:S.2998)', async () => {
    const [house, upper] = [ddl(46906), ddl(48533)];
    const requests = installSenateFake(
      {
        iter: `${senate}iterDdl/43243`,
        term: 17,
        phases: [
          { key: 'C.3831', uri: house },
          { key: 'S.2998', uri: upper },
        ],
      },
      { signatures: [...presenters(house, 327), ...presenters(upper, 327)] },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: '17:S.2998' }));
    const phases = result.phases as { key: string; signatories?: { name: string }[] }[];
    expect(phases.map(({ key }) => key)).toEqual(['17:C.3831', '17:S.2998']);
    for (const { signatories } of phases) {
      const names = (signatories ?? []).map(({ name }) => name);
      expect(names).toHaveLength(327);
      expect(new Set(names).size).toBe(327);
    }
    const pages = collectionRequests(requests, 'osr:iniziativa').map(({ query }) => query);
    expect(pages).toHaveLength(2);
    expect(pages[0]).not.toContain('OFFSET');
    expect(pages[1]).toBe(`${pages[0]} OFFSET 500`);
    expect(pages.every((query) => senateGetUrlLength(query) <= senateGetUrlMaxBytes)).toBe(true);
  });

  it('never joins a refetched first page to a cached page that continued an earlier first page', async () => {
    const root = ddl(67000);
    const hour = 3_600_000;
    const now = Date.now.bind(Date);
    let offsetMs = 0;
    let priming = true;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + offsetMs);
    const signatures = presenters(root, 520);
    const requests = installSenateFake(
      { iter: `${senate}iterDdl/67000`, term: 19, phases: [{ key: 'S.7000', uri: root }] },
      { signatures },
      {
        answer: (query, chamber) => {
          // Page 2 is cached an hour after page 1, as when page 1 alone was evicted.
          if (
            priming &&
            chamber === 'senato' &&
            query.includes('osr:iniziativa') &&
            query.endsWith(' OFFSET 500')
          )
            offsetMs += hour;
          return;
        },
      },
    );
    const signatories = (result: Record<string, unknown>) =>
      ((result.phases as { signatories?: { name: string }[] }[])[0]?.signatories ?? []).map(
        ({ name }) => name,
      );
    const first = expectParity(await runToolContract(getBillTool, { key: '19:S.7000' }));
    expect(signatories(first)).toHaveLength(520);

    // The first signature is withdrawn upstream, so page 1 now ends one row later.
    priming = false;
    signatures.shift();
    // Page 1's entry has expired; page 2's has not.
    offsetMs = 6.5 * hour;
    const before = collectionRequests(requests, 'osr:iniziativa').length;
    const second = expectParity(await runToolContract(getBillTool, { key: '19:S.7000' }));
    const names = signatories(second);
    expect(names).toHaveLength(519);
    expect(new Set(names).size).toBe(519);
    expect(names).not.toContain('On. Firmatario 00000');
    // Both pages were read again, each once.
    expect(collectionRequests(requests, 'osr:iniziativa').length - before).toBe(2);
  });

  it('keeps rows with tied ?sort values across a page boundary in one total order', async () => {
    const root = ddl(61001);
    /**
     * The two rows concatenate to the same ?sort ("On. Rossi|Mario|Ada"): one name carries the
     * separator. The endpoint returns tied rows in opposite orders on page 1 and page 2.
     */
    const tied = [
      { root: uri(root), n: literal('On. Rossi|Mario'), g: literal('Ada') },
      { root: uri(root), n: literal('On. Rossi'), g: literal('Mario|Ada') },
    ];
    installSenateFake(
      { iter: `${senate}iterDdl/61001`, term: 19, phases: [{ key: 'S.3001', uri: root }] },
      { signatures: [...presenters(root, 499), ...tied] },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: '19:S.3001' }));
    const names = (
      (result.phases as { signatories?: { name: string }[] }[])[0]?.signatories ?? []
    ).map(({ name }) => name);
    expect(names).toHaveLength(501);
    expect(names.filter((name) => name === 'On. Rossi|Mario')).toHaveLength(1);
    expect(names.filter((name) => name === 'On. Rossi')).toHaveLength(1);
  });

  it('ends the walk on an empty page after exactly 500 rows', async () => {
    const root = ddl(61002);
    const requests = installSenateFake(
      { iter: `${senate}iterDdl/61002`, term: 19, phases: [{ key: 'S.3002', uri: root }] },
      { signatures: presenters(root, 500) },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: '19:S.3002' }));
    expect((result.phases as { signatories?: unknown[] }[])[0]?.signatories).toHaveLength(500);
    expect(
      collectionRequests(requests, 'osr:iniziativa').map(
        ({ query }) => / OFFSET (\d+)$/u.exec(query)?.[1],
      ),
    ).toEqual([undefined, '500']);
  });

  it.each([
    ['restarts at the first row', 3003, () => 0],
    ['repeats the last row of the previous page', 3004, (offset: number) => offset - 1],
  ])('fails with upstream_invalid_response when page 2 %s', async (_case, id, window) => {
    const root = ddl(61000 + id);
    installSenateFake(
      { iter: `${senate}iterDdl/${61000 + id}`, term: 19, phases: [{ key: `S.${id}`, uri: root }] },
      { signatures: presenters(root, 600) },
      { window },
    );
    const failed = await runToolContract(getBillTool, { key: `19:S.${id}` });
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_invalid_response', chamber: 'senato' },
        },
      },
    });
    expect(resultText(failed)).toContain('invalid bill record');
  });

  it('fails when a collection fills the last page of the 10,000-row sorted window', async () => {
    const root = ddl(61005);
    const requests = installSenateFake(
      { iter: `${senate}iterDdl/61005`, term: 19, phases: [{ key: 'S.3005', uri: root }] },
      { signatures: presenters(root, 10_000) },
    );
    const failed = await runToolContract(getBillTool, { key: '19:S.3005' });
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: {
        error: { data: { reason: 'upstream_response_too_large', chamber: 'senato' } },
      },
    });
    expect(resultText(failed)).toContain('10,000');
    const offsets = collectionRequests(requests, 'osr:iniziativa').map(({ query }) =>
      Number(/ OFFSET (\d+)$/u.exec(query)?.[1] ?? 0),
    );
    expect(offsets).toEqual(Array.from({ length: 20 }, (_, page) => page * 500));
  });
});

describe('Senate hydration batches and deadline (#49)', () => {
  const phase = (id: number, order: number): SenatePhase => ({
    key: `19:S.${id}`,
    uri: ddl(id),
    title: 'Disegno di legge',
    chamber: 'senato',
    number: String(id),
    order,
  });

  it('reads a collection through its last sorted-window page (OFFSET 9500) within the URL budget', async () => {
    const phases = Array.from({ length: 30 }, (_, i) => phase(700_000 + i, i + 1));
    const first = phases[0]!.uri;
    const requests = installSenateFake(
      { iter: `${senate}iterDdl/700000`, term: 19, phases: [] },
      { signatures: presenters(first, 9_999) },
    );
    const hydrated = await hydrateSenateBills(phases, new AbortController().signal);
    expect(hydrated.get(first)?.signatories).toHaveLength(9_999);
    const senateRequests = requests.filter(({ chamber }) => chamber === 'senato');
    expect(
      senateRequests.every(({ query }) => senateGetUrlLength(query) <= senateGetUrlMaxBytes),
    ).toBe(true);
    const deepest = collectionRequests(requests, 'osr:iniziativa').find(({ query }) =>
      query.endsWith(' OFFSET 9500'),
    )?.query;
    expect(deepest).toBeDefined();
    // The first batch is full: one more root pushes its deepest page past the budget.
    const inList = /FILTER\(STR\(\?root\) IN \(([^)]*)\)\)/u.exec(deepest ?? '')?.[1] ?? '';
    const batchSize = inList.split(',').length;
    expect(batchSize).toBeLessThan(phases.length);
    const next = phases[batchSize]!.uri;
    expect(
      senateGetUrlLength((deepest ?? '').replace(inList, `${inList},"${next}"`)),
    ).toBeGreaterThan(senateGetUrlMaxBytes);
    // Every collection page of every batch fits the budget at the deepest offset it could reach.
    for (const { query } of senateRequests.filter(({ query }) => !query.includes(' OFFSET '))) {
      if (!query.includes(' AS ?sort)')) continue;
      expect(senateGetUrlLength(`${query} OFFSET 9500`)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
    }
  });

  it('times out the whole hydration chain under one deadline across batches and pages', async () => {
    const phases = Array.from({ length: 15 }, (_, i) => ({
      key: `S.${4100 + i}`,
      uri: ddl(62000 + i),
    }));
    const last = phases.at(-1)!.uri;
    const deadlines = captureDeadlines();
    const stalled = Promise.withResolvers<void>();
    const requests = installSenateFake(
      { iter: `${senate}iterDdl/62000`, term: 19, phases },
      { signatures: phases.map(({ uri: root }) => presenters(root, 1)[0]!) },
      {
        stall: (query, chamber) => {
          const stall =
            chamber === 'senato' && query.includes(' AS ?sort)') && query.includes(`"${last}"`);
          if (stall) stalled.resolve();
          return stall;
        },
      },
    );
    const pending = runToolContract(getBillTool, { key: '19:S.4100' });
    await stalled.promise;
    const firstBatch = collectionRequests(requests, 'osr:iniziativa').filter(
      ({ query }) => !query.includes(`"${last}"`),
    );
    expect(firstBatch.length).toBeGreaterThan(0);
    expireHydration(deadlines);
    const failed = await pending;
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: {
        error: {
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'upstream_timeout', chamber: 'senato' },
        },
      },
    });
    expect(resultText(failed)).not.toContain('cancelled');
    // The bill has no Camera phase to request instead.
    expect(failed.structuredContent).toMatchObject({
      error: { data: { recovery: { hint: 'Retry the bill later.' } } },
    });
  });

  it('points a timed-out Senate key at its Camera phase when the bill has one', async () => {
    const { bill, key, cameraAct } = billWithCameraPhase(7100, 7101);
    const deadlines = captureDeadlines();
    const stalled = Promise.withResolvers<void>();
    installSenateFake(
      bill,
      {},
      {
        cameraAct,
        stall: (query, chamber) => {
          const stall = chamber === 'senato' && query.includes(' AS ?sort)');
          if (stall) stalled.resolve();
          return stall;
        },
      },
    );
    const pending = runToolContract(getBillTool, { key });
    await stalled.promise;
    expireHydration(deadlines);
    expect((await pending).structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'upstream_timeout',
          chamber: 'senato',
          recovery: {
            hint: 'Retry the bill later. A Camera phase key returns the Camera record while the Senate is slow.',
          },
        },
      },
    });
  });

  it('bounds a retry wait inside hydration by the same deadline', async () => {
    const root = ddl(62100);
    const deadlines = captureDeadlines();
    const served = Promise.withResolvers<void>();
    const requests = installSenateFake(
      { iter: `${senate}iterDdl/62100`, term: 19, phases: [{ key: 'S.4200', uri: root }] },
      {},
      {
        fail: (query, chamber) => {
          if (chamber !== 'senato' || !query.includes(' AS ?sort)')) return;
          if (!query.includes('osr:testoPresentato')) return;
          served.resolve();
          return new Response(null, { status: 503, headers: { 'retry-after': '20' } });
        },
      },
    );
    const pending = runToolContract(getBillTool, { key: '19:S.4200' });
    await served.promise;
    expireHydration(deadlines);
    expect(await pending).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'upstream_timeout', chamber: 'senato' } } },
    });
    expect(collectionRequests(requests, 'osr:testoPresentato')).toHaveLength(1);
  });

  it('falls back to the Camera phase when the hydration deadline expires on a Camera key', async () => {
    const root = ddl(62200);
    const act = `${camera}attocamera.rdf/ac19_4300`;
    const deadlines = captureDeadlines();
    const stalled = Promise.withResolvers<void>();
    installSenateFake(
      { iter: `${senate}iterDdl/62200`, term: 19, phases: [{ key: 'C.4300', uri: root }] },
      {},
      {
        cameraAct: act,
        stall: (query, chamber) => {
          const stall = chamber === 'senato' && query.includes(' AS ?sort)');
          if (stall) stalled.resolve();
          return stall;
        },
      },
    );
    const pending = runToolContract(getBillTool, { key: '19:C.4300' });
    await stalled.promise;
    expireHydration(deadlines);
    expect(expectParity(await pending)).toMatchObject({
      found: true,
      phases: [{ key: '19:C.4300', uri: act }],
      sources: [{ chamber: 'camera' }],
      notices: [
        expect.objectContaining({
          code: 'partial_source_coverage',
          chamber: 'senato',
          reason: 'upstream_timeout',
        }),
      ],
    });
  });

  it('propagates caller cancellation during hydration without a Camera fallback', async () => {
    const root = ddl(62300);
    const controller = new AbortController();
    const stalled = Promise.withResolvers<void>();
    const requests = installSenateFake(
      { iter: `${senate}iterDdl/62300`, term: 19, phases: [{ key: 'C.4400', uri: root }] },
      {},
      {
        cameraAct: `${camera}attocamera.rdf/ac19_4400`,
        stall: (query, chamber) => {
          const stall = chamber === 'senato' && query.includes(' AS ?sort)');
          if (stall) stalled.resolve();
          return stall;
        },
      },
    );
    const pending = runToolContract(
      getBillTool,
      { key: '19:C.4400' },
      { context: { signal: controller.signal } },
    );
    await stalled.promise;
    const before = requests.length;
    controller.abort();
    const failed = await pending;
    expect(failed).toMatchObject({ isError: true, structuredContent: { error: {} } });
    expect(resultText(failed)).toContain('cancelled');
    expect(requests).toHaveLength(before);
  });
});

/** Appointments the Senate index records on a Camera phase by label only, as on 19:C.1917. */
function labelOnlyAppointments(root: string) {
  return ['On. Simona Bordonali', 'On. Nazario Pagano', 'On. Francesco Michelotti'].flatMap(
    (name) =>
      ['2024-07-11', '2024-12-03'].map((date) => ({
        root: uri(root),
        n: literal(name),
        role: literal('relatore'),
        date: literal(date),
      })),
  );
}

const labelOnlyRapporteurs = ['Simona Bordonali', 'Nazario Pagano', 'Francesco Michelotti'].flatMap(
  (name) =>
    ['2024-07-11', '2024-12-03'].map((date) => ({ name: `On. ${name}`, role: 'relatore', date })),
);

type HydratedPhase = { key: string; rapporteurs?: unknown[] };

describe('Senate-index rapporteurs on Camera phases (#45)', () => {
  it('names label-only appointments as published, without member_id, beside unchanged senator appointments (19:C.1917)', async () => {
    const [house, upper] = [ddl(58318), ddl(58319)];
    const requests = installSenateFake(
      {
        iter: `${senate}iterDdl/58318`,
        term: 19,
        phases: [
          { key: 'C.1917', uri: house },
          { key: 'S.1250', uri: upper },
        ],
      },
      {
        rapporteurs: [
          ...labelOnlyAppointments(house),
          {
            root: uri(upper),
            member: uri(`${senate}senatore/36393`),
            given: literal('Andrea'),
            family: literal('De Priamo'),
            n: literal('Sen. Andrea De Priamo'),
            role: literal('relatore'),
            date: literal('2026-07-21'),
          },
        ],
      },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: '19:C.1917' }));
    const [shown, senatePhase] = result.phases as HydratedPhase[];
    expect(shown?.key).toBe('19:C.1917');
    expect(shown?.rapporteurs).toHaveLength(6);
    expect(shown?.rapporteurs).toEqual(expect.arrayContaining(labelOnlyRapporteurs));
    expect(senatePhase?.rapporteurs).toEqual([
      { name: 'Andrea De Priamo', member_id: 'senato:36393', role: 'relatore', date: '2026-07-21' },
    ]);
    expect(result.notices).toContainEqual(
      expect.objectContaining({ code: 'camera_phase_unpublished' }),
    );
    const pages = collectionRequests(requests, 'osr:relatore').map(({ query }) => query);
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatch(/OPTIONAL ?\{ ?\?a osr:senatore \?member/u);
    expect(senateGetUrlLength(`${pages[0]} OFFSET 9500`)).toBeLessThanOrEqual(senateGetUrlMaxBytes);
  });

  it("takes a Camera phase's rapporteurs from the Camera record when it lists any", async () => {
    const house = ddl(58400);
    const act = `${camera}attocamera.rdf/ac19_1918`;
    const cameraRapporteur = {
      name: 'Simona Bordonali',
      member_id: 'camera:308900',
      role: 'relatore',
      committee_id: `${camera}organo.rdf/os19_1`,
      date: '2024-07-11',
    };
    installSenateFake(
      { iter: `${senate}iterDdl/58400`, term: 19, phases: [{ key: 'C.1918', uri: house }] },
      { rapporteurs: labelOnlyAppointments(house) },
      {
        cameraAct: act,
        answer: (query, chamber) =>
          chamber === 'camera' && query.includes('ocd:rif_relatore')
            ? [
                {
                  root: uri(act),
                  member: uri(`${camera}persona.rdf/p308900`),
                  given: literal('Simona'),
                  family: literal('Bordonali'),
                  role: literal('relatore'),
                  committee: uri(cameraRapporteur.committee_id),
                  date: literal('20240711'),
                },
              ]
            : undefined,
      },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: '19:C.1918' }));
    expect((result.phases as HydratedPhase[])[0]).toMatchObject({ key: '19:C.1918', uri: act });
    expect((result.phases as HydratedPhase[])[0]?.rapporteurs).toEqual([cameraRapporteur]);
  });

  it('takes the Senate-index rapporteurs when the Camera record lists none', async () => {
    const house = ddl(58401);
    const act = `${camera}attocamera.rdf/ac19_1919`;
    installSenateFake(
      { iter: `${senate}iterDdl/58401`, term: 19, phases: [{ key: 'C.1919', uri: house }] },
      { rapporteurs: labelOnlyAppointments(house) },
      { cameraAct: act },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: '19:C.1919' }));
    const [shown] = result.phases as HydratedPhase[];
    expect(shown).toMatchObject({ key: '19:C.1919', uri: act });
    expect(shown?.rapporteurs).toHaveLength(6);
    expect(shown?.rapporteurs).toEqual(expect.arrayContaining(labelOnlyRapporteurs));
    expect(result.notices).not.toContainEqual(
      expect.objectContaining({ code: 'camera_phase_unpublished' }),
    );
  });
});

describe('signatories of a Camera phase both chambers publish (#52)', () => {
  /** A Senate-index signature: a printed label, or a linked senator's own names. */
  const labeled = (name: string, fields: Row = {}): Row => ({ n: literal(name), ...fields });
  const senator = (id: string, given: string, family: string, fields: Row = {}): Row => ({
    m: uri(`${senate}senatore/${id}`),
    g: literal(given),
    f: literal(family),
    ...fields,
  });
  const first = { p: literal('1') };
  /** A Camera signature linked to a person, and one printed only in dc:creator. */
  const person = (id: string, given: string, family: string, fields: Row = {}): Row => ({
    role: uri(`${camera}altro_firmatario`),
    member: uri(`${camera}persona.rdf/p${id}`),
    given: literal(given),
    family: literal(family),
    ...fields,
  });
  const lead = { role: uri(`${camera}primo_firmatario`) };
  const printed = (name: string): Row => ({ role: uri(`${dc}creator`), name: literal(name) });

  async function signatories(
    number: number,
    rows: { signatures: Row[]; persons?: Row[]; printed?: Row[] },
  ) {
    const house = ddl(60_000 + number);
    const act = `${camera}attocamera.rdf/ac19_${number}`;
    const rooted = (root: string, list: Row[] = []) =>
      list.map((row) => ({ root: uri(root), ...row }));
    installSenateFake(
      {
        iter: `${senate}iterDdl/${60_000 + number}`,
        term: 19,
        phases: [{ key: `C.${number}`, uri: house }],
      },
      { signatures: rooted(house, rows.signatures) },
      {
        cameraAct: act,
        answer: (query, chamber) => {
          if (chamber !== 'camera') return;
          if (query.includes('?root ?role ?signer')) return rooted(act, rows.persons);
          if (query.includes('dc:creator, dc:contributor')) return rooted(act, rows.printed);
          return;
        },
      },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: `19:C.${number}` }));
    const [phase] = result.phases as { uri: string; signatories: { name: string }[] }[];
    expect(phase?.uri).toBe(act);
    return phase?.signatories.toSorted((a, b) => a.name.localeCompare(b.name, 'en'));
  }

  it('lists each minister of a government bill once, with the office and the Camera ID (19:C.3189)', async () => {
    const ministers = [
      {
        label: "Ministro dell'istruzione e merito Giuseppe Valditara (Gov. Meloni-I)",
        camera: ['300613', 'GIUSEPPE', 'VALDITARA', 'VALDITARA Giuseppe'],
        flag: first,
      },
      {
        label: "Ministro dell'università e ricerca Anna Maria Bernini (Gov. Meloni-I)",
        camera: ['302841', 'ANNA MARIA', 'BERNINI', 'BERNINI Anna Maria'],
        flag: first,
      },
      {
        label:
          'Ministro senza portafoglio per gli aff. europei, PNRR e politiche di coesione Tommaso Foti (Gov. Meloni-I)',
        camera: ['50204', 'TOMMASO', 'FOTI', 'FOTI Tommaso'],
      },
      {
        label:
          'Ministro senza portafoglio per la pubblica amministrazione Paolo Zangrillo (Gov. Meloni-I)',
        camera: ['307492', 'PAOLO', 'ZANGRILLO', 'ZANGRILLO Paolo'],
      },
      {
        label: 'Pres. Consiglio  Giorgia Meloni (Gov. Meloni-I)',
        camera: ['302103', 'GIORGIA', 'MELONI', 'MELONI Giorgia'],
        flag: first,
      },
    ] as const;
    const listed = await signatories(5201, {
      signatures: ministers.map(({ label, ...rest }) =>
        labeled(label, 'flag' in rest ? rest.flag : {}),
      ),
      persons: ministers.map(({ camera: [id, given, family] }) => person(id, given, family, lead)),
      printed: ministers.map(({ camera: [, , , name] }) => printed(name)),
    });
    expect(listed).toEqual(
      ministers
        .map(({ label, camera: [id] }) => ({
          name: label,
          member_id: `camera:${id}`,
          first_signatory: true,
        }))
        .toSorted((a, b) => a.name.localeCompare(b.name, 'en')),
    );
  });

  it('lists a deputy once with the Camera record, keeping dates only the Senate index has', async () => {
    const listed = await signatories(5202, {
      signatures: [
        labeled('On. Francesca La Marca', first),
        labeled('On. Nicola Ciracì'),
        labeled("On. Carlo Dell'Aringa"),
        labeled('On. Lorenzo Guerini'),
        labeled('On. Giuseppe Guerini'),
        labeled('On. Antonello Soro', {
          a: literal('2011-03-10 00:00:00.0'),
          w: literal('2011-04-01 00:00:00.0'),
        }),
        labeled('On. Maria Iacono', { a: literal('2011-03-10 00:00:00.0') }),
      ],
      persons: [
        person('1', 'FRANCESCA', 'LA MARCA', lead),
        person('2', 'NICOLA', "CIRACI'"),
        person('3', 'CARLO', 'DELL’ARINGA'),
        person('4', 'LORENZO', 'GUERINI'),
        person('5', 'GIUSEPPE', 'GUERINI'),
        person('6', 'ANTONELLO', 'SORO'),
        person('7', 'MARIA', 'IACONO', { added: literal('20110311') }),
      ],
    });
    expect(listed).toEqual([
      {
        name: 'ANTONELLO SORO',
        member_id: 'camera:6',
        first_signatory: false,
        added_on: '2011-03-10',
        withdrawn_on: '2011-04-01',
      },
      { name: 'CARLO DELL’ARINGA', member_id: 'camera:3', first_signatory: false },
      { name: 'FRANCESCA LA MARCA', member_id: 'camera:1', first_signatory: true },
      { name: 'GIUSEPPE GUERINI', member_id: 'camera:5', first_signatory: false },
      { name: 'LORENZO GUERINI', member_id: 'camera:4', first_signatory: false },
      {
        name: 'MARIA IACONO',
        member_id: 'camera:7',
        first_signatory: false,
        added_on: '2011-03-11',
      },
      { name: "NICOLA CIRACI'", member_id: 'camera:2', first_signatory: false },
    ]);
  });

  it('lists a linked deputy once when Camera prints the name with another accent or apostrophe', async () => {
    const listed = await signatories(5209, {
      signatures: [],
      persons: [person('2', 'NICOLA', "CIRACI'"), person('3', 'CARLO', "DELL'ARINGA")],
      printed: ['CIRACÌ Nicola', 'DELL’ARINGA Carlo', 'SORO Antonello'].map((name) => ({
        ...printed(name),
        role: uri(`${dc}contributor`),
      })),
    });
    expect(listed).toEqual([
      { name: "CARLO DELL'ARINGA", member_id: 'camera:3', first_signatory: false },
      { name: "NICOLA CIRACI'", member_id: 'camera:2', first_signatory: false },
      { name: 'SORO Antonello', first_signatory: false },
    ]);
  });

  it('keeps the senator record on a transmitted phase and every senator only Camera prints', async () => {
    const listed = await signatories(5203, {
      signatures: [
        senator('32645', 'Antonio', 'Iannone', first),
        senator('29132', 'Bruno', 'Marton'),
      ],
      printed: ['IANNONE Antonio', 'MARTON Bruno', 'ALOISIO Vincenza'].map(printed),
    });
    expect(listed).toEqual([
      { name: 'ALOISIO Vincenza', first_signatory: true },
      { name: 'Antonio Iannone', member_id: 'senato:32645', first_signatory: true },
      { name: 'Bruno Marton', member_id: 'senato:29132' },
    ]);
  });

  it.each([
    {
      case: 'the given names differ',
      number: 5204,
      signatures: [senator('1', 'Vincenza', 'Rando'), labeled('On. Elly Schlein')],
      persons: [person('308930', 'ELENA ETHEL', 'SCHLEIN')],
      printed: ['RANDO Enza'],
      names: ['ELENA ETHEL SCHLEIN', 'On. Elly Schlein', 'RANDO Enza', 'Vincenza Rando'],
    },
    {
      case: 'two Camera signatories share the name',
      number: 5205,
      signatures: [labeled('On. Mario Rossi')],
      persons: [person('1', 'MARIO', 'ROSSI', lead), person('2', 'MARIO', 'ROSSI')],
      names: ['MARIO ROSSI', 'MARIO ROSSI', 'On. Mario Rossi'],
    },
    {
      case: 'two Senate signatories share the name',
      number: 5206,
      signatures: [
        labeled('On. Mario Rossi'),
        labeled('On. Mario Rossi', { a: literal('2011-03-10 00:00:00.0') }),
      ],
      persons: [person('1', 'MARIO', 'ROSSI')],
      names: ['MARIO ROSSI', 'On. Mario Rossi', 'On. Mario Rossi'],
    },
    {
      case: 'each chamber links its own member ID',
      number: 5207,
      signatures: [senator('32645', 'Antonio', 'Iannone')],
      persons: [person('307820', 'ANTONIO', 'IANNONE')],
      names: ['Antonio Iannone', 'ANTONIO IANNONE'],
    },
    {
      case: 'a deputy label only ends with the Camera name',
      number: 5208,
      signatures: [labeled('On. Anna Maria Rossi')],
      persons: [person('1', 'MARIA', 'ROSSI')],
      names: ['MARIA ROSSI', 'On. Anna Maria Rossi'],
    },
  ])('keeps every record when $case', async ({ number, names, printed: creators, ...rows }) => {
    const listed = await signatories(number, {
      ...rows,
      ...(creators && { printed: creators.map(printed) }),
    });
    expect(listed?.map(({ name }) => name)).toEqual(names);
  });
});

/** Two Senate final votes on one phase, newest first: keyset roots, labels, and bill links. */
function senateFinalVotes(root: string, phase: string, id: number, term = 19) {
  const votes = [
    { uri: `${senate}votazione/${term}-${id}-2`, date: '2025-03-05' },
    { uri: `${senate}votazione/${term}-${id}-1`, date: '2025-03-04' },
  ];
  return (query: string, chamber: Chamber): Row[] | undefined => {
    if (chamber !== 'senato') return undefined;
    if (query.includes('AS ?orderDate')) {
      const after = votes.findIndex((vote) => query.includes(`STR(?v) < "${vote.uri}"`));
      return votes
        .slice(after + 1)
        .map((vote) => ({ v: uri(vote.uri), orderDate: literal(vote.date) }));
    }
    const listed = votes.filter((vote) => query.includes(vote.uri));
    if (query.includes('SELECT DISTINCT ?v ?label'))
      return listed.map((vote) => ({
        v: uri(vote.uri),
        label: literal('Votazione finale.'),
        esito: literal('approvato'),
      }));
    if (query.includes('SELECT DISTINCT ?v ?linked'))
      return listed.map((vote) => ({
        v: uri(vote.uri),
        linked: uri(root),
        phase: literal(phase),
        phaseTerm: literal(String(term)),
      }));
    return undefined;
  };
}

/** Camera's maintenance answer: every query its gateway passes gets 503 text/plain. */
const cameraMaintenance = (_query: string, chamber: Chamber) =>
  chamber === 'camera'
    ? new Response('Servizio temporaneamente non disponibile per manutenzione', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    : undefined;

/** Camera vote queries select the ocd:votazione class; the bill's Camera records still read. */
const isCameraVoteQuery = (query: string, chamber: Chamber) =>
  chamber === 'camera' && query.includes('ocd:votazione');

/**
 * A Senate iter whose second phase is a Camera phase with a published act. The act's URI puts the
 * phase in Camera's vote query, so that query is the test's own in the shared SPARQL cache.
 */
function billWithCameraPhase(senateNumber: number, cameraNumber: number) {
  const root = ddl(60_000 + senateNumber);
  return {
    bill: {
      iter: `${senate}iterDdl/${60_000 + senateNumber}`,
      term: 19,
      phases: [
        { key: `S.${senateNumber}`, uri: root },
        { key: `C.${cameraNumber}`, uri: ddl(60_000 + cameraNumber) },
      ],
    },
    root,
    key: `19:S.${senateNumber}`,
    cameraAct: `${camera}attocamera.rdf/ac19_${cameraNumber}`,
  };
}

/** Camera requests split into the bill's records and its votes. */
const cameraRequestKinds = (requests: readonly UpstreamRequest[]) => {
  const sent = requests.filter(({ chamber }) => chamber === 'camera');
  const votes = sent.filter(({ query }) => isCameraVoteQuery(query, 'camera')).length;
  return { details: sent.length - votes, votes };
};

const sourceChambers = (result: Record<string, unknown>) =>
  (result.sources as { chamber: string }[]).map(({ chamber }) => chamber);

const partialSourceNotices = (result: Record<string, unknown>) =>
  noticeSchema
    .array()
    .parse(result.notices)
    .filter(({ code }) => code === 'partial_source_coverage');

const cameraOmitted = expect.objectContaining({
  code: 'partial_source_coverage',
  chamber: 'camera',
  reason: 'upstream_unavailable',
});

describe('itparl_get_bill votes when Camera vote reads fail', () => {
  it('reads the votes of a bill with no Camera phase from the Senate alone, on every page', async () => {
    const root = ddl(63000);
    const requests = installSenateFake(
      { iter: `${senate}iterDdl/63000`, term: 18, phases: [{ key: 'S.5100', uri: root }] },
      {},
      { fail: cameraMaintenance, answer: senateFinalVotes(root, 'S.5100', 810, 18) },
    );
    const args = { key: '18:S.5100', include: ['all_votes' as const], limit: 1 };
    const first = expectParity(await runToolContract(getBillTool, args));
    expect(first).toMatchObject({
      found: true,
      phases: [{ key: '18:S.5100' }],
      key_votes: [{ key: 'senato:18-810-2' }, { key: 'senato:18-810-1' }],
      all_votes: { items: [{ key: 'senato:18-810-2' }], next_cursor: expect.any(String) },
    });
    const second = expectParity(
      await runToolContract(getBillTool, { ...args, cursor: continuation(first) }),
    );
    expect(second).toMatchObject({
      all_votes: { items: [{ key: 'senato:18-810-1' }], next_cursor: null },
    });
    for (const result of [first, second]) {
      expect(result.notices).not.toContainEqual(
        expect.objectContaining({ code: 'partial_source_coverage' }),
      );
      expect(sourceChambers(result)).toEqual(['senato']);
    }
    // Camera publishes no vote this bill's phases can match, so it is never asked.
    expect(requests.some(({ query, chamber }) => isCameraVoteQuery(query, chamber))).toBe(false);
  });

  it('pins the Camera omission in all_votes continuations until a cursor-free restart', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(5200, 5201);
    let cameraDown = true;
    const requests = installSenateFake(
      bill,
      {},
      {
        cameraAct,
        fail: (query, chamber) =>
          cameraDown && isCameraVoteQuery(query, chamber)
            ? cameraMaintenance(query, chamber)
            : undefined,
        answer: senateFinalVotes(root, 'S.5200', 820),
      },
    );
    const args = { key, include: ['all_votes' as const], limit: 1 };
    const first = expectParity(await runToolContract(getBillTool, args));
    expect(first).toMatchObject({
      phases: [{ key: '19:S.5200' }, { key: '19:C.5201', uri: cameraAct }],
      key_votes: [{ key: 'senato:19-820-2' }, { key: 'senato:19-820-1' }],
      all_votes: { items: [{ key: 'senato:19-820-2' }], next_cursor: expect.any(String) },
    });
    const omitted = (first.notices as { code: string }[]).find(
      ({ code }) => code === 'partial_source_coverage',
    );
    expect(omitted).toEqual(cameraOmitted);
    // Camera still contributed the C.5201 phase record.
    expect(sourceChambers(first)).toEqual(['camera', 'senato']);
    cameraDown = false;
    const cameraVoteReads = () =>
      requests.filter(({ query, chamber }) => isCameraVoteQuery(query, chamber)).length;
    const before = cameraVoteReads();
    const second = expectParity(
      await runToolContract(getBillTool, { ...args, cursor: continuation(first) }),
    );
    expect(second).toMatchObject({
      next_cursor: null,
      key_votes: [{ key: 'senato:19-820-2' }, { key: 'senato:19-820-1' }],
      all_votes: { items: [{ key: 'senato:19-820-1' }], next_cursor: null },
    });
    expect(second.notices).toContainEqual(omitted);
    expect(cameraVoteReads()).toBe(before);

    const envelope = JSON.parse(Buffer.from(continuation(first), 'base64url').toString('utf8'));
    envelope.after.key = 'camera:vs19_820_1';
    const tampered = await runToolContract(getBillTool, {
      ...args,
      cursor: Buffer.from(JSON.stringify(envelope)).toString('base64url'),
    });
    expect(tampered).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
    });

    const restarted = expectParity(await runToolContract(getBillTool, args));
    expect(restarted.notices).not.toContainEqual(cameraOmitted);
    expect(sourceChambers(restarted)).toEqual(['camera', 'senato']);
  });

  it('reports the Camera omission on an empty vote result', async () => {
    const { bill, key, cameraAct } = billWithCameraPhase(5700, 5701);
    installSenateFake(
      bill,
      {},
      {
        cameraAct,
        fail: (query, chamber) =>
          isCameraVoteQuery(query, chamber) ? cameraMaintenance(query, chamber) : undefined,
      },
    );
    const result = expectParity(
      await runToolContract(getBillTool, { key, include: ['all_votes'], limit: 5 }),
    );
    expect(result).toMatchObject({
      key_votes: [],
      all_votes: { items: [], limit_applied: 5, next_cursor: null },
      next_cursor: null,
    });
    expect(result.notices).toContainEqual(cameraOmitted);
  });

  it('fails a continuation whose Camera read fails instead of narrowing its coverage', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(5300, 5301);
    let cameraDown = false;
    installSenateFake(
      bill,
      {},
      {
        cameraAct,
        fail: (query, chamber) =>
          cameraDown && isCameraVoteQuery(query, chamber)
            ? cameraMaintenance(query, chamber)
            : undefined,
        answer: senateFinalVotes(root, 'S.5300', 830),
      },
    );
    const args = { key, include: ['all_votes' as const], limit: 1 };
    const first = expectParity(await runToolContract(getBillTool, args));
    expect(first.notices).not.toContainEqual(cameraOmitted);
    cameraDown = true;
    const failed = await runToolContract(getBillTool, { ...args, cursor: continuation(first) });
    expect(failed).toMatchObject({
      isError: true,
      structuredContent: {
        error: { data: { reason: 'upstream_unavailable', chamber: 'camera' } },
      },
    });
  });

  it('still fails a Senate key whose Senate vote read fails', async () => {
    const root = ddl(63300);
    installSenateFake(
      { iter: `${senate}iterDdl/63300`, term: 19, phases: [{ key: 'S.5400', uri: root }] },
      {},
      {
        fail: (query, chamber) =>
          chamber === 'senato' && query.includes('AS ?orderDate')
            ? new Response(null, { status: 502 })
            : undefined,
      },
    );
    expect(await runToolContract(getBillTool, { key: '19:S.5400' })).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'upstream_timeout', chamber: 'senato' } } },
    });
  });

  it('fails rather than degrading on a Camera error outside the upstream reasons', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(5500, 5501);
    installSenateFake(
      bill,
      {},
      {
        cameraAct,
        fail: (query, chamber) =>
          isCameraVoteQuery(query, chamber)
            ? new Response('Virtuoso 37000 Error SP030: SPARQL compiler, line 1: syntax error', {
                status: 400,
                headers: { 'content-type': 'text/plain' },
              })
            : undefined,
        answer: senateFinalVotes(root, 'S.5500', 840),
      },
    );
    expect(await runToolContract(getBillTool, { key })).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'template_error', chamber: 'camera' } } },
    });
  });

  it('rethrows caller cancellation during a Camera vote read', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(5600, 5601);
    const controller = new AbortController();
    const stalled = Promise.withResolvers<void>();
    installSenateFake(
      bill,
      {},
      {
        cameraAct,
        answer: senateFinalVotes(root, 'S.5600', 850),
        stall: (query, chamber) => {
          const stall = isCameraVoteQuery(query, chamber);
          if (stall) stalled.resolve();
          return stall;
        },
      },
    );
    const pending = runToolContract(
      getBillTool,
      { key },
      { context: { signal: controller.signal } },
    );
    await stalled.promise;
    controller.abort();
    const failed = await pending;
    expect(failed).toMatchObject({ isError: true });
    expect(resultText(failed)).toContain('cancelled');
    expect(resultText(failed)).not.toContain('partial_source_coverage');
  });

  it('reads key votes and all_votes from the same chambers when only the Camera all_votes read fails', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(5800, 5801);
    const cameraVote = `${camera}votazione.rdf/vs19_880_001`;
    const senateVotes = senateFinalVotes(root, 'S.5800', 880);
    // Camera's key-vote read (final-vote flag) answers one vote; its all_votes read fails.
    const keyVoteRead = (query: string) => query.includes('ocd:votazioneFinale');
    installSenateFake(
      bill,
      {},
      {
        cameraAct,
        fail: (query, chamber) =>
          isCameraVoteQuery(query, chamber) &&
          query.includes('AS ?orderDate') &&
          !keyVoteRead(query)
            ? cameraMaintenance(query, chamber)
            : undefined,
        answer: (query, chamber) => {
          if (chamber === 'camera' && query.includes('AS ?orderDate') && keyVoteRead(query))
            return [{ v: uri(cameraVote), orderDate: literal('20990101') }];
          if (chamber === 'camera' && query.includes('?property') && query.includes(cameraVote))
            return [{ v: uri(cameraVote), property: uri(`${dc}date`), value: literal('20990101') }];
          return senateVotes(query, chamber);
        },
      },
    );
    const args = { key, include: ['all_votes' as const], limit: 1 };
    const first = expectParity(await runToolContract(getBillTool, args));
    expect(first.notices).toContainEqual(cameraOmitted);
    // The notice says these votes come from the Senate only, so key_votes lists no Camera vote.
    expect(first).toMatchObject({
      key_votes: [{ key: 'senato:19-880-2' }, { key: 'senato:19-880-1' }],
      all_votes: { items: [{ key: 'senato:19-880-2' }], next_cursor: expect.any(String) },
    });
    expect(first.key_votes).toHaveLength(2);
    const second = expectParity(
      await runToolContract(getBillTool, { ...args, cursor: continuation(first) }),
    );
    expect(second.key_votes).toEqual(first.key_votes);
    expect(second.notices).toContainEqual(cameraOmitted);
  });

  it('lists Camera as a source only when it contributed to a bill with an unidentifiable Camera phase', async () => {
    const root = ddl(65900);
    installSenateFake(
      {
        iter: `${senate}iterDdl/65900`,
        term: 19,
        phases: [
          { key: 'S.5900', uri: root },
          // Camera act URIs cannot express a /part number, so no Camera record is read for it.
          { key: 'C.5901-BIS/I', uri: ddl(65901) },
        ],
      },
      {},
      {
        fail: (query, chamber) =>
          isCameraVoteQuery(query, chamber) ? cameraMaintenance(query, chamber) : undefined,
        answer: senateFinalVotes(root, 'S.5900', 890),
      },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: '19:S.5900' }));
    expect(result.notices).toContainEqual(cameraOmitted);
    expect(result.notices).toContainEqual(
      expect.objectContaining({ code: 'camera_phase_not_looked_up' }),
    );
    expect(sourceChambers(result)).toEqual(['senato']);
  });
});

describe('itparl_get_bill read deadline', () => {
  const timedOut = (data: Record<string, unknown>) => ({
    isError: true,
    structuredContent: {
      error: { code: JsonRpcErrorCode.Timeout, data: { reason: 'upstream_timeout', ...data } },
    },
  });

  it('times out a stalled Senate lookup, naming the Senate', async () => {
    const deadlines = captureDeadlines();
    const stalled = Promise.withResolvers<void>();
    installSenateFake(
      { iter: `${senate}iterDdl/64000`, term: 19, phases: [{ key: 'S.6100', uri: ddl(64000) }] },
      {},
      {
        stall: (query, chamber) => {
          const stall = chamber === 'senato' && query.includes('SELECT DISTINCT ?root ?term');
          if (stall) stalled.resolve();
          return stall;
        },
      },
    );
    const pending = runToolContract(getBillTool, { key: '19:S.6100' });
    await stalled.promise;
    expireDeadline(deadlines, billReadBudgetMs);
    const failed = await pending;
    expect(failed).toMatchObject(
      timedOut({
        chamber: 'senato',
        recovery: { hint: expect.stringContaining('Completed source reads are cached') },
      }),
    );
    expect(resultText(failed)).toContain('did not finish loading within 50 s');
    expect(resultText(failed)).toContain('Completed source reads are cached');
    expect(resultText(failed)).not.toContain('cancelled');
  });

  it('bounds the Camera-key fallback by the same deadline, naming Camera', async () => {
    const deadlines = captureDeadlines();
    const hydrating = Promise.withResolvers<void>();
    const fallingBack = Promise.withResolvers<void>();
    let cameraLookups = 0;
    installSenateFake(
      { iter: `${senate}iterDdl/64100`, term: 19, phases: [{ key: 'C.6200', uri: ddl(64100) }] },
      {},
      {
        cameraAct: `${camera}attocamera.rdf/ac19_6200`,
        stall: (query, chamber) => {
          if (chamber === 'senato' && query.includes(' AS ?sort)')) {
            hydrating.resolve();
            return true;
          }
          if (chamber !== 'camera' || !query.includes('SELECT DISTINCT ?root ?title')) return false;
          cameraLookups += 1;
          if (cameraLookups === 2) fallingBack.resolve();
          return true;
        },
      },
    );
    const pending = runToolContract(getBillTool, { key: '19:C.6200' });
    await hydrating.promise;
    expireHydration(deadlines);
    await fallingBack.promise;
    expireDeadline(deadlines, billReadBudgetMs);
    const failed = await pending;
    expect(failed).toMatchObject(timedOut({ chamber: 'camera' }));
    expect(resultText(failed)).not.toContain('cancelled');
  });

  it('times out a vote page read across both chambers without naming a single chamber', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(6300, 6301);
    let stallPages = false;
    const stalled = {
      senato: Promise.withResolvers<void>(),
      camera: Promise.withResolvers<void>(),
    };
    installSenateFake(
      bill,
      {},
      {
        cameraAct,
        answer: senateFinalVotes(root, 'S.6300', 870),
        stall: (query, chamber) => {
          const page =
            chamber === 'senato'
              ? query.includes('AS ?orderDate')
              : isCameraVoteQuery(query, chamber);
          if (stallPages && page) stalled[chamber].resolve();
          return stallPages && page;
        },
      },
    );
    const args = { key, include: ['all_votes' as const], limit: 1 };
    const first = expectParity(await runToolContract(getBillTool, args));
    // The continuation reads its lookup, hydration and key votes from the cache: only its vote page is read.
    stallPages = true;
    const deadlines = captureDeadlines();
    const pending = runToolContract(getBillTool, { ...args, cursor: continuation(first) });
    // Both chambers' pages are in flight when the deadline expires.
    await Promise.all([stalled.senato.promise, stalled.camera.promise]);
    expireDeadline(deadlines, billReadBudgetMs);
    const failed = await pending;
    expect(failed).toMatchObject(timedOut({}));
    // The federated read reports only that it was cancelled, not which chamber it waited on.
    expect(failed.structuredContent).not.toHaveProperty('error.data.chamber');
    expect(resultText(failed)).not.toContain('cancelled');
  });

  it('rethrows caller cancellation during the vote walk unchanged', async () => {
    const deadlines = captureDeadlines();
    const controller = new AbortController();
    const stalled = Promise.withResolvers<void>();
    installSenateFake(
      { iter: `${senate}iterDdl/64300`, term: 19, phases: [{ key: 'S.6400', uri: ddl(64300) }] },
      {},
      {
        stall: (query, chamber) => {
          const stall = chamber === 'senato' && query.includes('AS ?orderDate');
          if (stall) stalled.resolve();
          return stall;
        },
      },
    );
    const pending = runToolContract(
      getBillTool,
      { key: '19:S.6400' },
      { context: { signal: controller.signal } },
    );
    await stalled.promise;
    controller.abort();
    const failed = await pending;
    expect(failed).toMatchObject({ isError: true });
    expect(resultText(failed)).toContain('cancelled');
    expect(resultText(failed)).not.toContain('upstream_timeout');
    expect(deadlines.some(({ controller: deadline }) => deadline.signal.aborted)).toBe(false);
  });
});

describe('itparl_get_bill during a full Camera outage (#53)', () => {
  const cameraFailures = [
    {
      label: 'HTTP 503 with Retry-After',
      reason: 'upstream_unavailable',
      response: () =>
        new Response('Servizio temporaneamente non disponibile', {
          status: 503,
          headers: { 'content-type': 'text/plain', 'retry-after': '3600' },
        }),
    },
    {
      label: 'HTTP 429',
      reason: 'upstream_rate_limited',
      response: () =>
        new Response('Too Many Requests', {
          status: 429,
          headers: { 'content-type': 'text/plain', 'retry-after': '60' },
        }),
    },
    {
      label: 'HTTP 502',
      reason: 'upstream_timeout',
      response: () => new Response(null, { status: 502 }),
    },
    {
      label: 'HTTP 504',
      reason: 'upstream_timeout',
      response: () => new Response(null, { status: 504 }),
    },
    {
      label: 'invalid JSON',
      reason: 'upstream_invalid_response',
      response: () =>
        new Response('{not-json', {
          status: 200,
          headers: { 'content-type': 'application/sparql-results+json' },
        }),
    },
    {
      label: 'gateway Request Rejected',
      reason: 'upstream_unavailable',
      response: () =>
        new Response(
          '<html><head><title>Request Rejected</title></head><body>Blocked</body></html>',
          {
            status: 200,
            headers: { 'content-type': 'text/html' },
          },
        ),
    },
  ] as const;

  it.each(
    cameraFailures.flatMap((failure, index) => [
      {
        ...failure,
        via: 'senate key',
        senateNum: 7500 + index * 10,
        cameraNum: 7501 + index * 10,
        askCamera: false,
      },
      {
        ...failure,
        via: 'camera key',
        senateNum: 7502 + index * 10,
        cameraNum: 7503 + index * 10,
        askCamera: true,
      },
    ]),
  )(
    'degrades cleanly to Senate-only phases and votes on $label via $via',
    async ({ response, reason, senateNum, cameraNum, askCamera }) => {
      const { bill, root } = billWithCameraPhase(senateNum, cameraNum);
      const requests = installSenateFake(
        bill,
        {},
        {
          fail: (_query, chamber) => (chamber === 'camera' ? response() : undefined),
          answer: senateFinalVotes(root, `S.${senateNum}`, 900 + (senateNum - 7500)),
        },
      );
      const queryKey = askCamera ? `19:C.${cameraNum}` : `19:S.${senateNum}`;
      const result = expectParity(
        await runToolContract(getBillTool, { key: queryKey, include: ['all_votes'], limit: 1 }),
      );
      const cameraPhaseUri = ddl(60_000 + cameraNum);
      expect(result).toMatchObject({
        found: true,
        iter_id: bill.iter,
        phases: [
          { key: `19:S.${senateNum}`, uri: root },
          { key: `19:C.${cameraNum}`, uri: cameraPhaseUri },
        ],
        key_votes: [
          { key: `senato:19-${900 + (senateNum - 7500)}-2` },
          { key: `senato:19-${900 + (senateNum - 7500)}-1` },
        ],
        all_votes: {
          items: [{ key: `senato:19-${900 + (senateNum - 7500)}-2` }],
          limit_applied: 1,
          next_cursor: expect.any(String),
        },
      });
      expect(sourceChambers(result)).toEqual(['senato']);
      const partialNotices = partialSourceNotices(result);
      expect(partialNotices).toHaveLength(1);
      expect(partialNotices[0]).toMatchObject({
        code: 'partial_source_coverage',
        chamber: 'camera',
        reason,
      });
      expect(result.notices).not.toContainEqual(
        expect.objectContaining({ code: 'camera_phase_unpublished' }),
      );
      // One Camera detail lookup and the vote request started beside it.
      expect(cameraRequestKinds(requests)).toEqual({ details: 1, votes: 1 });
    },
  );

  it('preserves camera_phase_not_looked_up beside degraded Camera phases without emitting camera_phase_unpublished', async () => {
    const root = ddl(67200);
    const requests = installSenateFake(
      {
        iter: `${senate}iterDdl/67200`,
        term: 19,
        phases: [
          { key: 'S.7200', uri: root },
          { key: 'C.7201', uri: ddl(67201) },
          { key: 'C.7202-BIS/I', uri: ddl(67202) },
        ],
      },
      {},
      {
        fail: (_query, chamber) =>
          chamber === 'camera'
            ? new Response('Unavailable', { status: 503, headers: { 'retry-after': '3600' } })
            : undefined,
        answer: senateFinalVotes(root, 'S.7200', 960),
      },
    );
    const result = expectParity(await runToolContract(getBillTool, { key: '19:S.7200' }));
    expect(sourceChambers(result)).toEqual(['senato']);
    expect(result.notices).toContainEqual(
      expect.objectContaining({
        code: 'camera_phase_not_looked_up',
        message: expect.stringContaining('19:C.7202-bis/i'),
      }),
    );
    expect(result.notices).not.toContainEqual(
      expect.objectContaining({ code: 'camera_phase_unpublished' }),
    );
    const partial = partialSourceNotices(result);
    expect(partial).toHaveLength(1);
    expect(cameraRequestKinds(requests)).toEqual({ details: 1, votes: 1 });
  });

  it('pins full Camera omission in all_votes continuations with zero Camera requests while down and after recovery', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(7250, 7251);
    let cameraDown = true;
    const requests = installSenateFake(
      bill,
      {},
      {
        cameraAct,
        fail: (_query, chamber) =>
          cameraDown && chamber === 'camera'
            ? new Response('Unavailable', { status: 503, headers: { 'retry-after': '3600' } })
            : undefined,
        answer: senateFinalVotes(root, 'S.7250', 965),
      },
    );
    const args = { key, include: ['all_votes' as const], limit: 1 };
    const first = expectParity(await runToolContract(getBillTool, args));
    expect(sourceChambers(first)).toEqual(['senato']);
    const firstPartial = partialSourceNotices(first);
    expect(firstPartial).toHaveLength(1);
    expect(first.notices).not.toContainEqual(
      expect.objectContaining({ code: 'camera_phase_unpublished' }),
    );
    const cameraCountAfterPage1 = requests.filter(({ chamber }) => chamber === 'camera').length;
    expect(cameraRequestKinds(requests)).toEqual({ details: 1, votes: 1 });

    // Page 2 while Camera is STILL down: zero Camera requests.
    const secondWhileDown = expectParity(
      await runToolContract(getBillTool, { ...args, cursor: continuation(first) }),
    );
    expect(secondWhileDown).toMatchObject({
      next_cursor: null,
      phases: [{ key: '19:S.7250' }, { key: '19:C.7251', uri: ddl(67251) }],
      key_votes: [{ key: 'senato:19-965-2' }, { key: 'senato:19-965-1' }],
      all_votes: { items: [{ key: 'senato:19-965-1' }], next_cursor: null },
    });
    expect(sourceChambers(secondWhileDown)).toEqual(['senato']);
    expect(secondWhileDown.notices).toContainEqual(firstPartial[0]);
    expect(secondWhileDown.notices).not.toContainEqual(
      expect.objectContaining({ code: 'camera_phase_unpublished' }),
    );
    expect(requests.filter(({ chamber }) => chamber === 'camera')).toHaveLength(
      cameraCountAfterPage1,
    );

    // Page 2 AFTER Camera recovers: STILL zero Camera requests and Senate-only coverage.
    cameraDown = false;
    const secondAfterRecovery = expectParity(
      await runToolContract(getBillTool, { ...args, cursor: continuation(first) }),
    );
    expect(sourceChambers(secondAfterRecovery)).toEqual(['senato']);
    expect(secondAfterRecovery.notices).toContainEqual(firstPartial[0]);
    expect(secondAfterRecovery.notices).not.toContainEqual(
      expect.objectContaining({ code: 'camera_phase_unpublished' }),
    );
    expect(requests.filter(({ chamber }) => chamber === 'camera')).toHaveLength(
      cameraCountAfterPage1,
    );

    // Tampered cursor: cameraDetailsOmitted without coverage must be rejected with zero requests.
    const rawEnvelope = JSON.parse(Buffer.from(continuation(first), 'base64url').toString('utf8'));
    delete rawEnvelope.after.coverage;
    const tamperedRequestsBefore = requests.length;
    const tampered = await runToolContract(getBillTool, {
      ...args,
      cursor: Buffer.from(JSON.stringify(rawEnvelope)).toString('base64url'),
    });
    expect(tampered).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
    });
    const senateOnlyForged = await runToolContract(getBillTool, {
      key: '19:S.7250',
      include: ['all_votes'],
      cursor: encodeCursor(
        'itparl_get_bill',
        { term: 19, phases: ['19:S.7250'], include: 'all_votes' },
        {
          key: 'senato:19-965-2',
          date: '2025-03-05',
          coverage: {
            code: 'partial_source_coverage',
            chamber: 'camera',
            reason: 'upstream_unavailable',
          },
          cameraDetailsOmitted: true,
        },
      ),
    });
    expect(senateOnlyForged).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'invalid_cursor' } } },
    });
    expect(requests).toHaveLength(tamperedRequestsBefore);

    // Cursor-free restart after recovery restores full Camera + Senate coverage.
    const restarted = expectParity(await runToolContract(getBillTool, args));
    expect(sourceChambers(restarted)).toEqual(['camera', 'senato']);
    expect(restarted).toMatchObject({
      phases: [{ key: '19:S.7250' }, { key: '19:C.7251', uri: cameraAct }],
    });
    expect(restarted.notices).not.toContainEqual(
      expect.objectContaining({ code: 'partial_source_coverage' }),
    );
  });

  it('keeps votes Senate-only when Camera details fail even if Camera votes are already cached', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(7300, 7301);
    const cameraVote = `${camera}votazione.rdf/vs19_930_001`;
    const senateVotes = senateFinalVotes(root, 'S.7300', 970);
    // Warm the Camera vote cache first while Camera answers votes.
    installSenateFake(
      bill,
      {},
      {
        cameraAct,
        answer: (query, chamber) => {
          if (chamber === 'camera' && query.includes('AS ?orderDate'))
            return [{ v: uri(cameraVote), orderDate: literal('20250306') }];
          if (chamber === 'camera' && query.includes('?property') && query.includes(cameraVote))
            return [
              { v: uri(cameraVote), property: uri(`${dc}date`), value: literal('20250306') },
              {
                v: uri(cameraVote),
                property: uri(`${camera}votazioneFinale`),
                value: literal('1'),
              },
            ];
          return senateVotes(query, chamber);
        },
      },
    );
    const warmed = await findBillVotes(
      { legislature: 19, phases: [{ key: '19:S.7300' }, { key: '19:C.7301' }] },
      { all_votes: true, limit: 5 },
      new AbortController().signal,
    );
    expect(warmed.key_votes.some(({ key: voteKey }) => voteKey === 'camera:vs19_930_001')).toBe(
      true,
    );

    // Now Camera fails all requests (details fail), while its votes remain in the shared cache.
    const requests = installSenateFake(
      bill,
      {},
      {
        fail: (_query, chamber) =>
          chamber === 'camera'
            ? new Response('Unavailable', { status: 503, headers: { 'retry-after': '3600' } })
            : undefined,
        answer: senateVotes,
      },
    );
    const result = expectParity(
      await runToolContract(getBillTool, { key, include: ['all_votes'], limit: 5 }),
    );
    expect(sourceChambers(result)).toEqual(['senato']);
    expect(result).toMatchObject({
      key_votes: [{ key: 'senato:19-970-2' }, { key: 'senato:19-970-1' }],
      all_votes: {
        items: [{ key: 'senato:19-970-2' }, { key: 'senato:19-970-1' }],
        next_cursor: null,
      },
    });
    expect(result.key_votes).toHaveLength(2);
    expect(requests.filter(({ chamber }) => chamber === 'camera')).toHaveLength(1);
  });

  it('aborts sibling Camera hydration queries and degrades cleanly when hydrateCameraBills fails mid-hydration', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(7350, 7351);
    let abortedSiblings = 0;
    const requests = installSenateFake(
      bill,
      {},
      {
        cameraAct,
        fail: (query, chamber) =>
          chamber === 'camera' && query.includes('SELECT DISTINCT ?root ?link')
            ? new Response('Rate limited', { status: 429, headers: { 'retry-after': '30' } })
            : undefined,
        stall: (query, chamber) => {
          if (chamber === 'camera' && query.includes('SELECT DISTINCT ?root ?role ?member')) {
            abortedSiblings += 1;
            return true;
          }
          return false;
        },
        answer: senateFinalVotes(root, 'S.7350', 975),
      },
    );
    const result = expectParity(await runToolContract(getBillTool, { key }));
    expect(sourceChambers(result)).toEqual(['senato']);
    expect(result.notices).toContainEqual(
      expect.objectContaining({
        code: 'partial_source_coverage',
        chamber: 'camera',
        reason: 'upstream_rate_limited',
      }),
    );
    expect(result.notices).not.toContainEqual(
      expect.objectContaining({ code: 'camera_phase_unpublished' }),
    );
    const degraded = requests.findIndex(({ query }) =>
      query.includes('SELECT DISTINCT ?root ?link'),
    );
    expect(
      requests.slice(degraded).some(({ query, chamber }) => isCameraVoteQuery(query, chamber)),
    ).toBe(false);
    expect(abortedSiblings).toBeGreaterThanOrEqual(1);
  });

  it('fails full-coverage and vote-only continuations if Camera details fail on page 2', async () => {
    const { bill: billFull, root: rootFull, key: keyFull } = billWithCameraPhase(7370, 7371);
    installSenateFake(
      billFull,
      {},
      {
        fail: (_query, chamber) =>
          chamber === 'camera'
            ? new Response('Unavailable', { status: 503, headers: { 'retry-after': '3600' } })
            : undefined,
        answer: senateFinalVotes(rootFull, 'S.7370', 977),
      },
    );
    const fullCoverageCursor = encodeCursor(
      'itparl_get_bill',
      { term: 19, phases: ['19:S.7370', '19:C.7371'], include: 'all_votes' },
      { key: 'senato:19-977-2', date: '2025-03-05' },
    );
    const failedFull = await runToolContract(getBillTool, {
      key: keyFull,
      include: ['all_votes'],
      limit: 1,
      cursor: fullCoverageCursor,
    });
    expect(failedFull).toMatchObject({
      isError: true,
      structuredContent: {
        error: { data: { reason: 'upstream_unavailable', chamber: 'camera' } },
      },
    });

    const {
      bill: billVoteOnly,
      root: rootVoteOnly,
      key: keyVoteOnly,
    } = billWithCameraPhase(7372, 7373);
    installSenateFake(
      billVoteOnly,
      {},
      {
        fail: (_query, chamber) =>
          chamber === 'camera'
            ? new Response('Unavailable', { status: 503, headers: { 'retry-after': '3600' } })
            : undefined,
        answer: senateFinalVotes(rootVoteOnly, 'S.7372', 978),
      },
    );
    const voteOnlyCursor = encodeCursor(
      'itparl_get_bill',
      { term: 19, phases: ['19:S.7372', '19:C.7373'], include: 'all_votes' },
      {
        key: 'senato:19-978-2',
        date: '2025-03-05',
        coverage: {
          code: 'partial_source_coverage',
          chamber: 'camera',
          reason: 'upstream_unavailable',
        },
      },
    );
    const failedVoteOnly = await runToolContract(getBillTool, {
      key: keyVoteOnly,
      include: ['all_votes'],
      limit: 1,
      cursor: voteOnlyCursor,
    });
    expect(failedVoteOnly).toMatchObject({
      isError: true,
      structuredContent: {
        error: { data: { reason: 'upstream_unavailable', chamber: 'camera' } },
      },
    });
  });

  it('still fails pre-13 Camera keys, Camera-only bills, caller cancellation, and Camera template_error', async () => {
    // Pre-13 Camera key.
    installSenateFake(
      { iter: `${senate}iterDdl/67400`, term: 19, phases: [] },
      {},
      {
        fail: (_query, chamber) =>
          chamber === 'camera'
            ? new Response('Unavailable', { status: 503, headers: { 'retry-after': '3600' } })
            : undefined,
      },
    );
    expect(await runToolContract(getBillTool, { key: '12:C.7400' })).toMatchObject({
      isError: true,
      structuredContent: {
        error: { data: { reason: 'upstream_unavailable', chamber: 'camera' } },
      },
    });

    // Camera-only modern bill (!iter_id) whose hydration fails on Camera.
    installSenateFake(
      { iter: `${senate}iterDdl/67401`, term: 19, phases: [] },
      {},
      {
        cameraAct: `${camera}attocamera.rdf/ac19_7401`,
        answer: (query, chamber) =>
          chamber === 'senato' && query.includes('SELECT DISTINCT ?root ?term') ? [] : undefined,
        fail: (query, chamber) =>
          chamber === 'camera' && !query.includes('SELECT DISTINCT ?root ?title')
            ? new Response('Unavailable', { status: 503, headers: { 'retry-after': '3600' } })
            : undefined,
      },
    );
    expect(await runToolContract(getBillTool, { key: '19:C.7401' })).toMatchObject({
      isError: true,
      structuredContent: {
        error: { data: { reason: 'upstream_unavailable', chamber: 'camera' } },
      },
    });

    // Camera template_error on readCameraBills for a Senate-indexed bill.
    const { bill: tplBill, root: tplRoot, key: tplKey } = billWithCameraPhase(7402, 7403);
    installSenateFake(
      tplBill,
      {},
      {
        fail: (_query, chamber) =>
          chamber === 'camera'
            ? new Response('Virtuoso 37000 Error SP030: SPARQL compiler, line 1: syntax error', {
                status: 400,
                headers: { 'content-type': 'text/plain' },
              })
            : undefined,
        answer: senateFinalVotes(tplRoot, 'S.7402', 980),
      },
    );
    expect(await runToolContract(getBillTool, { key: tplKey })).toMatchObject({
      isError: true,
      structuredContent: { error: { data: { reason: 'template_error', chamber: 'camera' } } },
    });

    // Caller cancellation during readCameraBills on a Senate-indexed bill.
    const { bill: cancelBill, root: cancelRoot, key: cancelKey } = billWithCameraPhase(7404, 7405);
    const controller = new AbortController();
    const stalled = Promise.withResolvers<void>();
    installSenateFake(
      cancelBill,
      {},
      {
        answer: senateFinalVotes(cancelRoot, 'S.7404', 981),
        stall: (query, chamber) => {
          const isDetail = chamber === 'camera' && query.includes('SELECT DISTINCT ?root ?title');
          if (isDetail) stalled.resolve();
          return isDetail;
        },
      },
    );
    const pending = runToolContract(
      getBillTool,
      { key: cancelKey },
      { context: { signal: controller.signal } },
    );
    await stalled.promise;
    controller.abort();
    const cancelled = await pending;
    expect(cancelled).toMatchObject({ isError: true });
    expect(resultText(cancelled)).toContain('cancelled');
    expect(resultText(cancelled)).not.toContain('partial_source_coverage');
  });
});

describe('itparl_get_bill reads details and votes together (#61)', () => {
  const unavailable = () =>
    new Response('Unavailable', { status: 503, headers: { 'retry-after': '3600' } });
  const templateError = () =>
    new Response('Virtuoso 37000 Error SP030: SPARQL compiler, line 1: syntax error', {
      status: 400,
      headers: { 'content-type': 'text/plain' },
    });
  const isVoteRoots = (query: string) => query.includes('AS ?orderDate');
  const isCameraTexts = (query: string) => query.includes('SELECT DISTINCT ?root ?link');

  it('starts the votes of a bill with a Camera phase before its details finish', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(7700, 7701);
    const requests = installSenateFake(
      bill,
      {},
      { cameraAct, answer: senateFinalVotes(root, 'S.7700', 1100) },
    );
    const result = expectParity(await runToolContract(getBillTool, { key }));
    expect(sourceChambers(result)).toEqual(['camera', 'senato']);
    expect(result).toMatchObject({
      key_votes: [{ key: 'senato:19-1100-2' }, { key: 'senato:19-1100-1' }],
    });
    const firstVote = requests.findIndex(({ query, chamber }) => isCameraVoteQuery(query, chamber));
    const cameraTexts = requests.findIndex(({ query }) => isCameraTexts(query));
    expect(firstVote).toBeGreaterThanOrEqual(0);
    expect(cameraTexts).toBeGreaterThan(firstVote);
  });

  it.each([
    { when: 'at the act lookup', senateNum: 7710, fails: () => true, details: 1 },
    { when: 'mid-hydration', senateNum: 7712, fails: isCameraTexts, details: undefined },
  ])(
    'drops a Camera vote request that never answers once Camera details fail $when',
    async ({ senateNum, fails, details }) => {
      // Deadlines never expire here, so only an abort can release the stalled request.
      captureDeadlines();
      const { bill, root, key, cameraAct } = billWithCameraPhase(senateNum, senateNum + 1);
      const requests = installSenateFake(
        bill,
        {},
        {
          cameraAct,
          stall: isCameraVoteQuery,
          fail: (query, chamber) =>
            chamber === 'camera' && fails(query) ? unavailable() : undefined,
          answer: senateFinalVotes(root, `S.${senateNum}`, senateNum),
        },
      );
      const args = { key, include: ['all_votes' as const], limit: 1 };
      const first = expectParity(await runToolContract(getBillTool, args));
      expect(first).toMatchObject({
        phases: [{ key }, { key: `19:C.${senateNum + 1}`, uri: ddl(60_000 + senateNum + 1) }],
        key_votes: [{ key: `senato:19-${senateNum}-2` }, { key: `senato:19-${senateNum}-1` }],
        all_votes: { items: [{ key: `senato:19-${senateNum}-2` }] },
      });
      expect(sourceChambers(first)).toEqual(['senato']);
      expect(partialSourceNotices(first)).toEqual([cameraOmitted]);
      const votes = requests.filter(({ query, chamber }) => isCameraVoteQuery(query, chamber));
      expect(votes).toMatchObject([{ aborted: true }]);
      if (details) expect(cameraRequestKinds(requests).details).toBe(details);

      const sent = cameraRequestKinds(requests);
      const second = expectParity(
        await runToolContract(getBillTool, { ...args, cursor: continuation(first) }),
      );
      expect(second).toMatchObject({
        all_votes: { items: [{ key: `senato:19-${senateNum}-1` }], next_cursor: null },
      });
      expect(partialSourceNotices(second)).toEqual([cameraOmitted]);
      expect(cameraRequestKinds(requests)).toEqual(sent);
    },
  );

  /** One Camera final vote, published on the act: its root, then its records. */
  const cameraFinalVote = (id: number) => {
    const vote = `${camera}votazione.rdf/vs19_${id}_001`;
    return (query: string, chamber: Chamber): Row[] | undefined => {
      if (chamber !== 'camera') return;
      if (isVoteRoots(query)) return [{ v: uri(vote), orderDate: literal('20250401') }];
      if (!query.includes(vote)) return;
      return query.includes('?property')
        ? [{ v: uri(vote), property: uri(`${dc}date`), value: literal('20250401') }]
        : [];
    };
  };
  const isCameraVoteRecords = (query: string, chamber: Chamber) =>
    chamber === 'camera' && query.includes(`${camera}votazione.rdf/`);

  it('asks Camera for no more votes once its details fail, while the Senate details still load', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(7714, 7715);
    // Enough phases that the Senate details take several batches.
    const phases = Array.from({ length: 30 }, (_, i) => ({
      key: `S.${i + 200}`,
      uri: ddl(77_200 + i),
    }));
    const senateVotes = senateFinalVotes(root, 'S.7714', 7714);
    const cameraVotes = cameraFinalVote(7714);
    const requests = installSenateFake(
      { ...bill, phases: [...bill.phases, ...phases] },
      {},
      {
        cameraAct,
        fail: (query, chamber) =>
          chamber === 'camera' && query.includes('SELECT DISTINCT ?root ?title')
            ? unavailable()
            : undefined,
        answer: (query, chamber) => senateVotes(query, chamber) ?? cameraVotes(query, chamber),
      },
    );
    const result = expectParity(await runToolContract(getBillTool, { key }));
    expect(collectionRequests(requests, 'osr:iniziativa').length).toBeGreaterThan(1);
    expect(sourceChambers(result)).toEqual(['senato']);
    expect(requests.filter(({ chamber }) => chamber === 'camera')).toHaveLength(2);
    expect(cameraRequestKinds(requests)).toEqual({ details: 1, votes: 1 });
    expect(partialSourceNotices(result)).toMatchObject([
      { message: expect.stringContaining('Only Senate index records and votes are covered') },
    ]);
  });

  it('queues the Senate votes of a bill with a Camera phase behind its Senate details', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(7718, 7719);
    // Enough phases that the Senate details take several batches, under one 30 s deadline.
    const phases = Array.from({ length: 30 }, (_, i) => ({
      key: `S.${i + 240}`,
      uri: ddl(77_240 + i),
    }));
    const requests = installSenateFake(
      { ...bill, phases: [...bill.phases, ...phases] },
      {},
      { cameraAct, answer: senateFinalVotes(root, 'S.7718', 7718) },
    );
    const result = expectParity(await runToolContract(getBillTool, { key }));
    expect(result).toMatchObject({
      key_votes: [{ key: 'senato:19-7718-2' }, { key: 'senato:19-7718-1' }],
    });
    const senateReads = requests.filter(({ chamber }) => chamber === 'senato');
    const firstVote = senateReads.findIndex(({ query }) => isVoteRoots(query));
    const lastDetail = senateReads.findLastIndex(({ query }) => query.includes(' AS ?sort)'));
    expect(collectionRequests(requests, 'osr:iniziativa').length).toBeGreaterThan(1);
    expect(firstVote).toBeGreaterThan(lastDetail);
  });

  it('keeps the Camera details when Camera vote records never answer', async () => {
    const deadlines = captureDeadlines();
    const { bill, root, key, cameraAct } = billWithCameraPhase(7716, 7717);
    const senateVotes = senateFinalVotes(root, 'S.7716', 7716);
    const cameraVotes = cameraFinalVote(7716);
    /** Resolves once no further request can go out without an answer or a deadline. */
    const quiet = async () => {
      for (let sent = -1; sent !== requests.length; ) {
        sent = requests.length;
        for (let turn = 0; turn < 20; turn += 1)
          await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    const requests = installSenateFake(
      bill,
      {},
      {
        cameraAct,
        // The act lookup answers last, so every vote read that can start has started.
        delay: (query, chamber) =>
          chamber === 'camera' && query.includes('SELECT DISTINCT ?root ?title')
            ? quiet()
            : undefined,
        stall: isCameraVoteRecords,
        answer: (query, chamber) => senateVotes(query, chamber) ?? cameraVotes(query, chamber),
      },
    );
    const read = runToolContract(getBillTool, { key });
    await quiet();
    await quiet();
    for (const { ms, controller } of deadlines)
      if (ms === 25_000) controller.abort(new DOMException('Deadline expired', 'TimeoutError'));
    const result = expectParity(await read);
    expect(requests.some(({ query, chamber }) => isCameraVoteRecords(query, chamber))).toBe(true);
    expect(result).toMatchObject({ phases: [{ key }, { key: '19:C.7717', uri: cameraAct }] });
    expect(sourceChambers(result)).toEqual(['camera', 'senato']);
    expect(partialSourceNotices(result)).toMatchObject([
      {
        chamber: 'camera',
        reason: 'upstream_timeout',
        message: expect.stringContaining('Camera votes could not be read'),
      },
    ]);
  });

  it('keeps the Camera details and reads the Senate votes once when only Camera votes fail', async () => {
    const { bill, root, key, cameraAct } = billWithCameraPhase(7720, 7721);
    const requests = installSenateFake(
      bill,
      {},
      {
        cameraAct,
        fail: (query, chamber) => (isCameraVoteQuery(query, chamber) ? unavailable() : undefined),
        answer: senateFinalVotes(root, 'S.7720', 1120),
      },
    );
    const result = expectParity(
      await runToolContract(getBillTool, { key, include: ['all_votes'], limit: 1 }),
    );
    expect(result).toMatchObject({ phases: [{ key }, { key: '19:C.7721', uri: cameraAct }] });
    expect(sourceChambers(result)).toEqual(['camera', 'senato']);
    expect(partialSourceNotices(result)).toEqual([cameraOmitted]);
    const cursor = JSON.parse(Buffer.from(continuation(result), 'base64url').toString('utf8'));
    expect(cursor.after).toHaveProperty('coverage');
    expect(cursor.after).not.toHaveProperty('cameraDetailsOmitted');
    const senateVoteReads = requests
      .filter(({ query, chamber }) => chamber === 'senato' && isVoteRoots(query))
      .map(({ query }) => query);
    expect(new Set(senateVoteReads).size).toBe(senateVoteReads.length);
  });

  it.each([
    {
      read: 'Senate votes',
      other: 'Camera details',
      senateNum: 7730,
      fail: (query: string, chamber: Chamber) =>
        chamber === 'senato' && isVoteRoots(query) ? unavailable() : undefined,
      stall: (query: string, chamber: Chamber) => chamber === 'camera' && isCameraTexts(query),
      error: { reason: 'upstream_unavailable', chamber: 'senato' },
    },
    {
      read: 'Camera details',
      other: 'Camera votes',
      senateNum: 7740,
      fail: (query: string, chamber: Chamber) =>
        chamber === 'camera' && isCameraTexts(query) ? templateError() : undefined,
      stall: isCameraVoteQuery,
      error: { reason: 'template_error', chamber: 'camera' },
    },
  ])(
    'fails with the $read error and stops the $other read still running',
    async ({ senateNum, fail, stall, error }) => {
      captureDeadlines();
      const { bill, root, key, cameraAct } = billWithCameraPhase(senateNum, senateNum + 1);
      const requests = installSenateFake(
        bill,
        {},
        {
          cameraAct,
          fail,
          stall,
          answer: senateFinalVotes(root, `S.${senateNum}`, senateNum),
        },
      );
      const result = await runToolContract(getBillTool, { key });
      expect(result).toMatchObject({
        isError: true,
        structuredContent: { error: { data: error } },
      });
      const sent = requests.length;
      await new Promise((resolve) => setImmediate(resolve));
      expect(requests).toHaveLength(sent);
      const stalled = requests.filter(({ query, chamber }) => stall(query, chamber));
      expect(stalled.length).toBeGreaterThan(0);
      expect(stalled.every(({ aborted }) => aborted)).toBe(true);
    },
  );
});
